import { afterEach, expect, test } from "bun:test";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { AMBER_BASIC_USER, amberFetchInit, basicAuthorization } from "../apps/extension/lib/amber-auth";
import { createArchiveBridge } from "../apps/extension/lib/archive";
import { lookupArticle } from "../apps/extension/lib/archive-save";
import { publishSources, pushHomepage } from "../apps/extension/lib/phone-sync";

const store: Record<string, unknown> = {};

function installBrowser() {
  (globalThis as unknown as { browser: unknown }).browser = {
    storage: {
      local: {
        async get(key: string) {
          return { [key]: store[key] };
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

const realFetch = globalThis.fetch;
afterEach(() => {
  delete store.archivePassword;
  globalThis.fetch = realFetch;
});

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

test("homepage PUT and the library GET send Basic auth when a password is saved", async () => {
  installBrowser();
  store.archivePassword = "s3cret";
  const seen: Array<{ method: string; path: string; authorization?: string }> = [];
  const server = createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0];
    seen.push({ method: req.method ?? "GET", path, authorization: header(req, "authorization") });
    req.resume();
    if (path === "/api/snapshots") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ total_usable: 0, sources: [], snapshots: [] }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  try {
    await pushHomepage(base, {
      code: 'import React from "react"; export default function PersonalizedHomepage(){return null}',
      timestamp: "2026-11-30T00:00:00.000Z",
    });
    await createArchiveBridge(base).listArticles({ sinceDays: 30, limit: 1 });
    const expected = basicAuthorization(AMBER_BASIC_USER, "s3cret");
    expect(seen.map((hit) => `${hit.method} ${hit.path}`)).toEqual([
      "PUT /api/homepage",
      "GET /api/snapshots",
    ]);
    expect(seen.every((hit) => hit.authorization === expected)).toBe(true);
    console.log("AUTH homepage PUT and library GET sent Basic, not the raw password");

    delete store.archivePassword;
    seen.length = 0;
    await pushHomepage(base, { code: "x", timestamp: "t" });
    expect(seen[0].authorization).toBeUndefined();
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test("a keepalive sources push starts without waiting on storage", async () => {
  installBrowser();
  store.archivePassword = "s3cret";
  await amberFetchInit();
  let fetches = 0;
  globalThis.fetch = (async () => {
    fetches += 1;
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  (globalThis as unknown as { browser: { storage: { local: { get: () => Promise<unknown> } } } }).browser.storage.local.get =
    () => new Promise(() => {});
  const pending = publishSources(
    "http://127.0.0.1:9",
    [{ id: "ft", name: "FT", feedUrls: ["https://example.com/rss"], enabled: true }],
    { keepalive: true, ifUpdatedAt: "2020-01-01T00:00:00.000Z" },
  );
  expect(fetches).toBe(1);
  await pending;
});

test("lookup answers 401 as sign-in, not as Amber being down", async () => {
  installBrowser();
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(401, { "content-type": "text/plain" });
    res.end("Authentication required.");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  try {
    await lookupArticle(`http://127.0.0.1:${port}`, "https://www.ft.com/content/abc");
    throw new Error("expected 401");
  } catch (err) {
    expect(err).toMatchObject({ reason: "unauthorized" });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
});
