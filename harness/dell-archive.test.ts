import { afterEach, expect, test } from "bun:test";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { AMBER_BASIC_USER, amberFetchInit, basicAuthorization } from "../apps/extension/lib/amber-auth";
import { createArchiveBridge, DEFAULT_ARCHIVE_URL, migrateArchiveUrl } from "../apps/extension/lib/archive";
import { shouldAutoRebuild } from "../apps/extension/lib/auto-rebuild";
import { lookupArticle } from "../apps/extension/lib/archive-save";
import { fetchHomepage } from "../apps/extension/lib/phone-sync";
import { loadSettings } from "../apps/extension/lib/storage";

const store: Record<string, unknown> = {};

function installBrowser() {
  (globalThis as unknown as { browser: unknown }).browser = {
    storage: {
      local: {
        async get(key: string | string[]) {
          const keys = Array.isArray(key) ? key : [key];
          const out: Record<string, unknown> = {};
          for (const name of keys) if (name in store) out[name] = store[name];
          return out;
        },
        async set(values: Record<string, unknown>) {
          Object.assign(store, values);
        },
        async remove(key: string) {
          delete store[key];
        },
      },
    },
  };
}

afterEach(() => {
  for (const key of Object.keys(store)) delete store[key];
});

test("migrateArchiveUrl sends the retired Mac archive to Dell and leaves other addresses", () => {
  expect(migrateArchiveUrl(undefined)).toBe(DEFAULT_ARCHIVE_URL);
  expect(migrateArchiveUrl(null)).toBe(DEFAULT_ARCHIVE_URL);
  expect(migrateArchiveUrl("")).toBe("");
  expect(migrateArchiveUrl("   ")).toBe("");
  for (const retired of [
    "http://127.0.0.1:8080",
    "http://127.0.0.1:8080/",
    "http://localhost:8080",
    "http://localhost:8080/",
    "localhost:8080",
    "127.0.0.1:8080",
    "http://[::1]:8080",
  ]) {
    expect(migrateArchiveUrl(retired)).toBe(DEFAULT_ARCHIVE_URL);
  }
  expect(DEFAULT_ARCHIVE_URL).toBe("https://dell-plx-reader.tailf9612a.ts.net");
  expect(migrateArchiveUrl("https://dell-plx-reader.tailf9612a.ts.net")).toBe(
    "https://dell-plx-reader.tailf9612a.ts.net",
  );
  expect(migrateArchiveUrl("http://127.0.0.1:8084")).toBe("http://127.0.0.1:8084");
  expect(migrateArchiveUrl("http://192.168.1.9:8080")).toBe("http://192.168.1.9:8080");
  expect(migrateArchiveUrl("https://example.com/archive")).toBe("https://example.com/archive");
});

test("loadSettings rewrites a stored Mac archive and turns auto-rebuild off", async () => {
  installBrowser();
  store.archiveUrl = "http://127.0.0.1:8080";
  store.autoRebuild = true;
  store.apiKey = "sk-ant-not-used";
  const settings = await loadSettings();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(settings.archiveUrl).toBe(DEFAULT_ARCHIVE_URL);
  expect(settings.autoRebuild).toBe(false);
  expect(store.archiveUrl).toBe(DEFAULT_ARCHIVE_URL);
  expect(store.autoRebuild).toBe(false);
  expect(shouldAutoRebuild({
    enabled: true,
    hasApiKey: true,
    isRunning: false,
    lastBuildTimestamp: new Date(0).toISOString(),
    lastAutoAttemptTimestamp: null,
    intervalMs: 1,
    now: new Date(),
  })).toBe(false);
});

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

test("archive reads send Basic for the saved user and password, and omit it when the password is empty", async () => {
  installBrowser();
  store.archiveUsername = "reader";
  store.archivePassword = "s3cret";
  const expected = basicAuthorization("reader", "s3cret");
  expect(expected.startsWith("Basic ")).toBe(true);
  expect(expected).not.toContain("s3cret");

  const seen: Array<{ method: string; path: string; authorization?: string }> = [];
  const server = createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0];
    const authorization = header(req, "authorization");
    seen.push({ method: req.method ?? "GET", path, authorization });
    req.resume();
    const ok = authorization === expected;
    if (!ok) {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end("Authentication required.");
      return;
    }
    if (path === "/api/snapshots") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ total_usable: 1, sources: [], snapshots: [] }));
      return;
    }
    if (path === "/api/snapshots/story/text") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "story",
          url: "https://example.com/story",
          final_url: null,
          title: "Story",
          site: "example.com",
          author: null,
          published_at: null,
          created_at: "2026-11-30T00:00:00Z",
          word_count: 10,
          paywalled: false,
          text: "Hello",
        }),
      );
      return;
    }
    if (path === "/api/homepage") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: "export default function PersonalizedHomepage(){return null}", timestamp: "t" }));
      return;
    }
    if (path === "/api/lookup") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ found: false }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  try {
    await amberFetchInit();
    const listed = await createArchiveBridge(base).listArticles({ sinceDays: 90, limit: 1 });
    expect(listed.totalUsable).toBe(1);
    const article = await createArchiveBridge(base).getArticles({ ids: ["story"] });
    expect(article.articles[0]?.text).toBe("Hello");
    expect(article.failed).toEqual([]);
    const homepage = await fetchHomepage(base);
    expect(homepage.status).toBe("ok");
    const lookup = await lookupArticle(base, "https://example.com/story");
    expect(lookup).toEqual({ found: false });
    expect(seen.map((hit) => `${hit.method} ${hit.path}`)).toEqual([
      "GET /api/snapshots",
      "GET /api/snapshots/story/text",
      "GET /api/homepage",
      "GET /api/lookup",
    ]);
    expect(seen.every((hit) => hit.authorization === expected)).toBe(true);

    delete store.archivePassword;
    store.archiveUsername = AMBER_BASIC_USER;
    seen.length = 0;
    const denied = await fetchHomepage(base);
    expect(denied).toEqual({ status: "unauthorized" });
    expect(seen[0]?.authorization).toBeUndefined();
    await expect(createArchiveBridge(base).listArticles({ sinceDays: 1, limit: 1 })).rejects.toThrow(/401/);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});
