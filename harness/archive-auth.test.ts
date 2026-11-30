import { afterEach, expect, test } from "bun:test";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { AMBER_BASIC_USER, basicAuthorization } from "../apps/extension/lib/amber-auth";
import { createArchiveBridge } from "../apps/extension/lib/archive";
import { pushHomepage } from "../apps/extension/lib/phone-sync";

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

afterEach(() => {
  delete store.archivePassword;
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
