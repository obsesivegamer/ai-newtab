import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { basicAuthorization, cliChildEnv, readPasswordFile } from "./today/env";
import { claudeLockedArgs, extractCode, grokLockedArgs } from "./today/builder";
import { selectRecent } from "./today/gather";
import { checkHomepageSource } from "./today/verify";

const ROOT = join(import.meta.dir, "..");
const PASSWORD = "s3cret-password";
const AUTH = basicAuthorization("amber", PASSWORD);
const PAGE = [
  'import React from "react";',
  "export default function PersonalizedHomepage() {",
  "  return (",
  "    <main>",
  "      <h1>Today</h1>",
  '      <a href="https://www.ft.com/content/abc">Markets shift</a>',
  "    </main>",
  "  );",
  "}",
  "",
].join("\n");

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "today-cli-"));
  dirs.push(dir);
  return dir;
}

const BROKEN = 'import React from "react";\nexport default function PersonalizedHomepage() { return <div>; }\n';

function writeStub(dir: string, name: string): string {
  const path = join(dir, name);
  writeFileSync(
    path,
    `#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => {
  const prompt = Buffer.concat(chunks).toString("utf8");
  const who = path.basename(process.argv[1]);
  const report = {
    who,
    argv: process.argv.slice(2),
    anthropic: process.env.ANTHROPIC_API_KEY ?? null,
    openai: process.env.OPENAI_API_KEY ?? null,
    xai: process.env.XAI_API_KEY ?? null,
    oauth: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null,
    passwordFile: process.env.AMBER_PASSWORD_FILE ?? null,
    promptHasPassword: prompt.includes(${JSON.stringify(PASSWORD)}),
    promptHasInstructions: prompt.includes("personalized browser homepage"),
    promptHasStory: prompt.includes("Markets shift"),
    promptHasSkip: prompt.includes("The Guardian"),
  };
  if (process.env.STUB_DIR) fs.writeFileSync(path.join(process.env.STUB_DIR, who + ".json"), JSON.stringify(report));
  if (process.argv.includes("--bare")) process.exit(3);
  if (who === "claude" && process.env.CLAUDE_STUB === "limit") {
    console.error("You've hit your usage limit");
    process.exit(1);
  }
  if (who === "claude" && process.env.CLAUDE_STUB === "bad") {
    process.stdout.write(JSON.stringify({ type: "result", result: JSON.stringify({ code: ${JSON.stringify(BROKEN)} }) }));
    return;
  }
  process.stdout.write(JSON.stringify({ type: "result", result: JSON.stringify({ code: ${JSON.stringify(PAGE)} }) }));
});
`,
    { mode: 0o755 },
  );
  return path;
}

interface Amber {
  url: string;
  puts: number;
  unauth: number;
  stored: { code: string; timestamp: string } | null;
  close: () => Promise<void>;
}

function startAmber(): Promise<Amber> {
  const state: Amber = {
    url: "",
    puts: 0,
    unauth: 0,
    stored: { code: "old", timestamp: "2020-01-01T00:00:00.000Z" },
    close: async () => {},
  };
  const rss = `<?xml version="1.0"?><rss version="2.0"><channel><title>FT</title><item><title>Markets shift</title><link>https://www.ft.com/content/abc</link><pubDate>${new Date().toUTCString()}</pubDate><description>A short summary of the move.</description></item></channel></rss>`;
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? "").split("?")[0];
    const ok = req.headers.authorization === AUTH;
    const body = await new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk as Buffer));
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });
    if (path === "/feed/ok") {
      res.writeHead(200, { "content-type": "application/rss+xml" });
      res.end(rss);
      return;
    }
    if (path === "/feed/bad") {
      res.writeHead(403, { "content-type": "text/plain" });
      res.end("no");
      return;
    }
    if (!ok) {
      state.unauth++;
      res.writeHead(401, { "content-type": "text/plain", "www-authenticate": 'Basic realm="amber-reader"' });
      res.end("Authentication required.");
      return;
    }
    if (path === "/api/feedproxy") {
      res.writeHead(502, { "content-type": "text/plain" });
      res.end("proxy down");
      return;
    }
    if (path === "/api/snapshots" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          total_usable: 1,
          sources: [{ site: "Financial Times", count: 1, latest: "2026-11-29T00:00:00Z" }],
          snapshots: [
            {
              id: "abc",
              url: "https://www.ft.com/content/abc",
              final_url: null,
              title: "Markets shift",
              site: "Financial Times",
              author: null,
              published_at: "2026-11-29T12:00:00Z",
              created_at: "2026-11-29T12:00:00Z",
              word_count: 400,
              paywalled: false,
            },
          ],
        }),
      );
      return;
    }
    if (path === "/api/snapshots/abc/text") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "abc", text: "The markets moved." }));
      return;
    }
    if (path === "/api/homepage" && req.method === "GET") {
      if (!state.stored) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ detail: "No homepage yet" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...state.stored, bytes: Buffer.byteLength(state.stored.code) }));
      return;
    }
    if (path === "/api/homepage" && req.method === "PUT") {
      const parsed = JSON.parse(body) as { code: string; timestamp: string };
      state.stored = { code: parsed.code, timestamp: parsed.timestamp };
      state.puts++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ bytes: Buffer.byteLength(parsed.code), timestamp: parsed.timestamp }));
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("no");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no port");
      state.url = `http://127.0.0.1:${address.port}`;
      state.close = () =>
        new Promise((done, reject) => server.close((err) => (err ? reject(err) : done())));
      resolve(state);
    });
  });
}

async function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, "harness/run-today-cli.ts", ...args], {
    cwd: ROOT,
    env: { ...env, PATH: process.env.PATH },
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  return { code: await proc.exited, stdout, stderr };
}

function baseEnv(dir: string, amber: Amber, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const claude = writeStub(dir, "claude");
  const grok = writeStub(dir, "grok");
  return {
    ...extra,
    CLAUDE_BIN: claude,
    GROK_BIN: grok,
    CODEX_BIN: "/no/such/codex",
    AMBER_URL: amber.url,
    AMBER_USERNAME: "amber",
    AMBER_PASSWORD_FILE: join(dir, "reader.password"),
    SOURCES_FILE: join(dir, "sources.json"),
    STUB_DIR: dir,
    ANTHROPIC_API_KEY: "sk-ant-should-not-leak",
    OPENAI_API_KEY: "sk-openai-should-not-leak",
    XAI_API_KEY: "xai-should-not-leak",
    CLAUDE_CODE_OAUTH_TOKEN: "oauth-token",
    TODAY_CLI_TIMEOUT_MS: "8000",
  };
}

function writeInputs(dir: string, amber: Amber, password = PASSWORD, mode = 0o600) {
  writeFileSync(join(dir, "reader.password"), `${password}\n`, { mode: 0o600 });
  chmodSync(join(dir, "reader.password"), mode);
  writeFileSync(
    join(dir, "sources.json"),
    JSON.stringify([
      { name: "Financial Times", url: `${amber.url}/feed/ok` },
      { name: "The Guardian", url: `${amber.url}/feed/bad` },
    ]),
  );
}

test("claude is not asked for a JSON schema while every tool is denied", () => {
  const args = claudeLockedArgs();
  const deniesAll = args.some((arg, i) => arg === "--disallowedTools" && args[i + 1] === "*");
  expect(deniesAll).toBe(true);
  expect(args).not.toContain("--json-schema");
});

test("grok reads the prompt from a file and is not given a bare -p", () => {
  const file = "/tmp/today-grok/prompt.txt";
  const args = grokLockedArgs(file);
  const at = args.indexOf("--prompt-file");
  expect(at).toBeGreaterThanOrEqual(0);
  expect(args[at + 1]).toBe(file);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-p" || args[i] === "--single") {
      const next = args[i + 1];
      expect(typeof next).toBe("string");
      expect(next?.startsWith("-")).toBe(false);
    }
  }
  expect(args).not.toContain("-p");
  expect(args).not.toContain("--single");
});

test("the publish check does not run model code with the parent credentials", () => {
  const previous = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "sk-parent-secret";
  try {
    const throwsIfCalled = checkHomepageSource(
      [
        'import React from "react";',
        "export default function PersonalizedHomepage() {",
        '  throw new Error("executed");',
        "  return <main><h1>Today</h1></main>;",
        "}",
      ].join("\n"),
    );
    expect(throwsIfCalled.ok).toBe(true);
    const leaked = checkHomepageSource(
      [
        'import React from "react";',
        "export default function PersonalizedHomepage() {",
        "  const secret = process.env.ANTHROPIC_API_KEY;",
        "  return <main><h1>{secret}</h1></main>;",
        "}",
      ].join("\n"),
    );
    expect(leaked.ok).toBe(false);
    expect(JSON.stringify(leaked)).not.toContain("sk-parent-secret");
    const prose = extractCode("The component is named PersonalizedHomepage but this is not the source.");
    expect(prose).toBeNull();
  } finally {
    if (previous === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previous;
  }
});

test("prose that says from is not a non-React import", () => {
  const source = (head: string, body = "  return <main><h1>Today</h1></main>;") =>
    [head, "export default function PersonalizedHomepage() {", body, "}", ""].join("\n");

  const dec6 = source(
    'import React from "react";',
    [
      '  const newestIso = "2026-12-06T00:00:00.000Z";',
      "  const now = Date.now();",
      "  const stamp = (iso: string, at: number) => iso;",
      '  return <p>{newestIso ? "Feeds are behind: newest item is from " + stamp(newestIso, now) : "current"}</p>;',
    ].join("\n"),
  );
  const dec3 = source(
    'import React from "react";',
    ['  const fmtDate = (iso: string) => iso;', '  return <p>{"the newest item is from " + fmtDate("2026-12-03")}</p>;'].join("\n"),
  );
  const spoken = source(
    'import React from "react";',
    [
      "  const note = `",
      'import duties from "China" rose',
      "`;",
      "  return (",
      "    <section>",
      'export controls from "Washington" tighten',
      "    </section>",
      "  );",
    ].join("\n"),
  );
  expect(checkHomepageSource(dec6).ok).toBe(true);
  expect(checkHomepageSource(dec3).ok).toBe(true);
  expect(checkHomepageSource(spoken).ok).toBe(true);
  expect(checkHomepageSource(source("import React from 'react';")).ok).toBe(true);
  expect(checkHomepageSource(source('import React from "react";\nimport type { X } from "x";')).ok).toBe(true);
  expect(
    checkHomepageSource(
      source(
        'import React from "react";\nimport { useState } from "react";',
        "  const [n] = useState(0);\n  return <main>{n}</main>;",
      ),
    ).ok,
  ).toBe(true);
  expect(
    checkHomepageSource(
      source('import React, {\n  useState,\n} from "react";', "  const [n] = useState(0);\n  return <main>{n}</main>;"),
    ).ok,
  ).toBe(true);

  for (const head of [
    'import fs from "fs";\nimport React from "react";',
    "import x from 'lodash';\nimport React from 'react';",
    'import React from "react";\nexport { a } from "./b";',
    'import React from "react";\nimport "fs";',
    "import React from 'react';\nimport 'lodash';",
    'import React from "react";\nimport {\n  a,\n  b\n} from "fs";',
    'import React from "react";\nimport {\n  Card,\n  CardHeader,\n} from "@/components/ui/card";',
    'import React from "react";\nimport x,\n  { y } from "lodash";',
    'import React from "react";\nimport fs\n  from "fs";',
    'import React from "react";\nexport {\n  a\n} from "./b";',
    'import React from "react";\nexport *\n  from "./b";',
    'import React from "react";\n/* hi */ import fs from "fs";',
  ]) {
    const result = checkHomepageSource(source(head));
    expect({ head, result }).toEqual({ head, result: { ok: false, reason: "source uses a non-React import" } });
  }

  const dynamicImport = checkHomepageSource(
    source('import React from "react";', '  void import("fs");\n  return <main />;'),
  );
  expect(dynamicImport.ok).toBe(false);
  if (!dynamicImport.ok) expect(dynamicImport.reason).toBe("source uses dynamic import");
  const required = checkHomepageSource(source('import React from "react";', '  void require("fs");\n  return <main />;'));
  expect(required.ok).toBe(false);
  if (!required.ok) expect(required.reason).toBe("source uses require");
});

test("proxy feed items stay inside the same 36 hour window as a direct fetch", () => {
  const now = Date.parse("2026-11-30T12:00:00Z");
  const item = (id: string, publishedAt?: string) => ({
    id,
    title: id,
    link: `https://www.ft.com/content/${id}`,
    source: "Financial Times",
    publishedAt,
  });
  const picked = selectRecent(
    [
      item("old", new Date(now - 10 * 24 * 60 * 60 * 1000).toISOString()),
      item("new", new Date(now - 60 * 60 * 1000).toISOString()),
      item("undated"),
    ],
    now,
  );
  expect(picked.map((entry) => entry.id)).toEqual(["new", "undated"]);
});

test("grok's JSON text field is unescaped before the fence is read", () => {
  const source = [
    'import React from "react";',
    "export default function PersonalizedHomepage() {",
    "  return <main><h1>Today</h1></main>;",
    "}",
  ].join("\n");
  const grok = JSON.stringify({ text: "```tsx\n" + source + "\n```", stopReason: "end" });
  const code = extractCode(grok);
  expect(code).toBe(source);
  expect(code).not.toContain("\\n");
  expect(checkHomepageSource(code ?? "").ok).toBe(true);
  expect(extractCode(JSON.stringify({ type: "result", result: "```tsx\n" + source + "\n```" }))).toBe(source);
});

test("extractCode reads a schema result, and the child env drops paid API keys", () => {
  const code = extractCode(JSON.stringify({ type: "result", result: JSON.stringify({ code: PAGE }) }));
  expect(code).toContain("PersonalizedHomepage");
  const env = cliChildEnv({
    ANTHROPIC_API_KEY: "sk",
    OPENAI_API_KEY: "sk",
    XAI_API_KEY: "x",
    AMBER_PASSWORD_FILE: "/tmp/reader.password",
    CLAUDE_CODE_OAUTH_TOKEN: "oauth",
    PATH: "/usr/bin",
  });
  expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  expect(env.OPENAI_API_KEY).toBeUndefined();
  expect(env.XAI_API_KEY).toBeUndefined();
  expect(env.AMBER_PASSWORD_FILE).toBeUndefined();
  expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  expect(cliChildEnv({ CLAUDE_CODE_OAUTH_TOKEN: "oauth" }, { keepOAuth: true }).CLAUDE_CODE_OAUTH_TOKEN).toBe("oauth");
  const dir = scratch();
  writeFileSync(join(dir, "pw"), "secret\n", { mode: 0o600 });
  expect(readPasswordFile(join(dir, "pw"))).toBe("secret");
  chmodSync(join(dir, "pw"), 0o644);
  expect(() => readPasswordFile(join(dir, "pw"))).toThrow(/0600/);
});

test("fake Amber: 401 without auth, 200 with auth, dry-run and confirmed publish", async () => {
  const amber = await startAmber();
  const dir = scratch();
  try {
    const bare = await fetch(`${amber.url}/api/homepage`);
    expect(bare.status).toBe(401);
    const authed = await fetch(`${amber.url}/api/homepage`, { headers: { Authorization: AUTH } });
    expect(authed.status).toBe(200);
    const before = (await authed.json()) as { timestamp: string };
    expect(before.timestamp).toBe("2020-01-01T00:00:00.000Z");

    writeInputs(dir, amber);
    const env = baseEnv(dir, amber);
    const dry = await runCli(["--dry-run"], env);
    console.log("===== pnpm today:build --dry-run =====");
    console.log(dry.stdout);
    console.log(dry.stderr);
    expect(dry.code).toBe(0);
    const dryStatus = JSON.parse(dry.stdout.trim().split("\n").pop()!);
    expect(dryStatus).toMatchObject({ ok: true, dryRun: true, cli: "claude" });
    expect(dryStatus.feedsSkipped).toContain("The Guardian");
    expect(amber.puts).toBe(0);
    const report = JSON.parse(await Bun.file(join(dir, "claude.json")).text());
    expect(report.argv).toContain("--output-format");
    expect(report.argv).not.toContain("--json-schema");
    expect(report.argv).toContain("--tools");
    expect(report.argv).toContain("dontAsk");
    expect(report.argv).not.toContain("--bare");
    expect(report.anthropic).toBeNull();
    expect(report.passwordFile).toBeNull();
    expect(report.openai).toBeNull();
    expect(report.xai).toBeNull();
    expect(report.oauth).toBe("oauth-token");
    expect(report.promptHasPassword).toBe(false);
    expect(report.promptHasInstructions).toBe(true);
    expect(report.promptHasStory).toBe(true);
    expect(report.promptHasSkip).toBe(true);

    const published = await runCli([], env);
    console.log("===== pnpm today:build =====");
    console.log(published.stdout);
    console.log(published.stderr);
    expect(published.code).toBe(0);
    const status = JSON.parse(published.stdout.trim().split("\n").pop()!);
    expect(status.ok).toBe(true);
    expect(status.cli).toBe("claude");
    expect(status.dryRun).toBe(false);
    expect(status.previousTimestamp).toBe("2020-01-01T00:00:00.000Z");
    expect(status.timestamp).not.toBe(status.previousTimestamp);
    expect(amber.puts).toBe(1);
    expect(amber.stored?.code).toContain("PersonalizedHomepage");
    const readback = await fetch(`${amber.url}/api/homepage`, { headers: { Authorization: AUTH } });
    const body = (await readback.json()) as { code: string; timestamp: string };
    expect(body.timestamp).toBe(status.timestamp);
    expect(body.code).toBe(amber.stored?.code ?? "");
  } finally {
    await amber.close();
  }
});

test("claude usage limit falls back to grok, and a bad page is not published", async () => {
  const amber = await startAmber();
  const dir = scratch();
  try {
    writeInputs(dir, amber);
    const env = baseEnv(dir, amber);
    const fallback = await runCli([], { ...env, CLAUDE_STUB: "limit" });
    console.log("===== fallback grok =====");
    console.log(fallback.stdout);
    console.log(fallback.stderr);
    expect(fallback.code).toBe(0);
    const status = JSON.parse(fallback.stdout.trim().split("\n").pop()!);
    expect(status.cli).toBe("grok");
    expect(status.dryRun).toBe(false);
    const claudeReport = JSON.parse(await Bun.file(join(dir, "claude.json")).text());
    const grokReport = JSON.parse(await Bun.file(join(dir, "grok.json")).text());
    expect(claudeReport.anthropic).toBeNull();
    expect(claudeReport.argv).not.toContain("--bare");
    expect(claudeReport.oauth).toBe("oauth-token");
    expect(grokReport.oauth).toBeNull();
    const promptAt = grokReport.argv.indexOf("--prompt-file");
    expect(promptAt).toBeGreaterThanOrEqual(0);
    expect(typeof grokReport.argv[promptAt + 1]).toBe("string");
    expect(grokReport.argv).not.toContain("-p");
    expect(grokReport.argv).not.toContain("--single");
    expect(existsSync(grokReport.argv[promptAt + 1] as string)).toBe(false);
    expect(fallback.stderr).toContain("usage limit");

    const puts = amber.puts;
    const bad = await runCli(["--dry-run"], { ...env, CLAUDE_STUB: "bad" });
    console.log("===== invalid page =====");
    console.log(bad.stdout);
    console.log(bad.stderr);
    expect(bad.code).not.toBe(0);
    const badStatus = JSON.parse(bad.stdout.trim().split("\n").pop()!);
    expect(badStatus.ok).toBe(false);
    expect(badStatus.cli).toBe("claude");
    expect(amber.puts).toBe(puts);
  } finally {
    await amber.close();
  }
});

test("a world-readable password file is refused and nothing is published", async () => {
  const amber = await startAmber();
  const dir = scratch();
  try {
    writeInputs(dir, amber, PASSWORD, 0o644);
    const result = await runCli([], baseEnv(dir, amber));
    console.log("===== password mode =====");
    console.log(result.stdout);
    console.log(result.stderr);
    expect(result.code).not.toBe(0);
    const status = JSON.parse(result.stdout.trim().split("\n").pop()!);
    expect(status.ok).toBe(false);
    expect(status.error).toMatch(/0600/);
    expect(amber.puts).toBe(0);
  } finally {
    await amber.close();
  }
});
