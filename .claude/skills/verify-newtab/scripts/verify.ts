/**
 * Visual + DOM verification of the built new-tab extension against a real
 * (read-only) Amber instance.
 *
 *   npx -y bun .claude/skills/verify-newtab/scripts/verify.ts \
 *     [--out <dir>] [--amber-dir <path>] [--python <path>] [--data-from <dir>] \
 *     [--port <n>] [--build] [--chrome-port <n>] [--no-save] [--probe-paywall]
 *
 * What it does:
 *   1. checks the build exists (or builds it with --build) and warns if it is stale,
 *   2. COPIES Amber's data dir to a temp dir and starts Amber from --amber-dir on
 *      --port (default 8090) against the copy, so the Latest -> Reader save flow
 *      (POST /api/save, a real capture) never writes to the real data,
 *   3. loads the unpacked extension into headless Chrome over CDP's Extensions
 *      domain (Chrome 136+ ignores --load-extension), points archiveUrl at Amber,
 *   4. drives the real UI (mouse clicks, key events) and screenshots dark and light,
 *   5. prints cheap DOM assertions and kills everything it started.
 *
 * "Capture with my browser" (needs an Amber with POST /api/import; skipped with a warning
 * otherwise): three fixture stories live on example.org, which only this Chrome maps to the
 * fixture server. The server answers a subscription stub unless the request carries the cookie
 * `member=1` (set in the Chrome profile), so Amber's own anonymous capture would only ever get a
 * stub. The script seeds that stub through /api/import, as Amber's crawler result would land, and
 * then drives the Reader: stub notice -> click -> page opened in the browser -> HTML imported ->
 * text. Amber validates a story's address by resolving its host, which is why the fixture uses
 * a real public name; it never fetches it.
 *
 * Screenshots go to --out (default: a fresh temp dir), never into the repo.
 * It never touches port 8080 or Amber's launchd service.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

// ---------------------------------------------------------------------------
// Arguments and paths
// ---------------------------------------------------------------------------

const REPO = resolve(import.meta.dir, "../../../..");
const EXT = join(REPO, "apps/extension/.output/chrome-mv3");
const DOCS = join(homedir(), "Documents");
const DEFAULT_AMBER = join(DOCS, "amber-archive");
const CHROME =
  process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

if (flag("help") || flag("h")) {
  console.log(
    "usage: verify.ts [--out <dir>] [--amber-dir <path>] [--python <path>] [--data-from <dir>] [--port <n>] [--build] [--chrome-port <n>] [--no-save] [--probe-paywall]",
  );
  process.exit(0);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const OUT = resolve(arg("out") ?? mkdtempSync(join(tmpdir(), "verify-newtab-")));
mkdirSync(OUT, { recursive: true });
const AMBER_PORT = Number(arg("port") ?? 8090);
if (!Number.isInteger(AMBER_PORT) || AMBER_PORT < 1024 || AMBER_PORT > 65535 || AMBER_PORT === 8080) {
  console.error("--port must be an unprivileged port other than 8080 (that is the live Amber).");
  process.exit(2);
}
const AMBER = `http://127.0.0.1:${AMBER_PORT}`;
const FIXTURE_HOST = "verify-fixture.example";
/** A tailnet-style name (only this Chrome resolves it, to the fixture): the one kind of non-IP name that may be shared with. */
const SHARE_HOST = "verify-share.ts.net";
const CAPTURE_HOST = "example.org";

// ---------------------------------------------------------------------------
// Process bookkeeping: everything we spawn dies with us
// ---------------------------------------------------------------------------

let amberProc: ChildProcess | null = null;
let chromeProc: ChildProcess | null = null;
let fixtureServer: { stop(force?: boolean): void } | null = null;
let profileDir = "";
let dataCopyDir = "";

function killEverything() {
  try {
    fixtureServer?.stop(true);
  } catch {
    /* already gone */
  }
  for (const p of [amberProc, chromeProc]) {
    try {
      if (p?.pid && p.exitCode === null) p.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }
  if (chromeProc?.pid) {
    try {
      process.kill(-chromeProc.pid, "SIGKILL"); // Chrome's helper processes share its group
    } catch {
      /* already gone */
    }
  }
  if (profileDir) {
    // Anything still carrying our unique temp profile path in its command line is ours.
    spawnSync("pkill", ["-9", "-f", profileDir], { stdio: "ignore" });
    rmSync(profileDir, { recursive: true, force: true });
  }
  if (dataCopyDir) rmSync(dataCopyDir, { recursive: true, force: true });
}
process.on("exit", killEverything);
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(sig, () => {
    killEverything();
    process.exit(130);
  });
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

const shots: string[] = [];
const results: Array<{ ok: boolean; soft: boolean; label: string; detail?: string }> = [];
let phase = "start";

function check(label: string, ok: boolean, detail?: string, soft = false) {
  results.push({ ok, soft, label, detail });
  const mark = ok ? "PASS" : soft ? "WARN" : "FAIL";
  console.log(`  [${mark}] ${label}${detail ? ` - ${detail}` : ""}`);
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.once("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => res(port));
    });
  });
}

async function answers(url: string): Promise<number | null> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(3000) });
    return r.status;
  } catch {
    return null;
  }
}

function newestMtime(dir: string, skip = new Set(["node_modules", ".output", ".wxt", "dist", ".git"])): number {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const full = join(dir, entry.name);
    const t = entry.isDirectory() ? newestMtime(full, skip) : statSync(full).mtimeMs;
    if (t > newest) newest = t;
  }
  return newest;
}

function hasSnaps(dataDir: string): boolean {
  try {
    return readdirSync(join(dataDir, "snaps")).length > 0;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 1. Precheck: the build
// ---------------------------------------------------------------------------

console.log(`Output directory: ${OUT}\n`);

if (flag("build")) {
  console.log("Building the extension (npx -y pnpm@10.11.1 build)...");
  const b = spawnSync("npx", ["-y", "pnpm@10.11.1", "build"], { cwd: REPO, stdio: "inherit" });
  if (b.status !== 0) {
    console.error("Build failed.");
    process.exit(1);
  }
}
if (!existsSync(join(EXT, "manifest.json"))) {
  console.error(
    `No built extension at ${EXT}.\nRun: npx -y pnpm@10.11.1 build   (or re-run this script with --build)`,
  );
  process.exit(1);
}
if (!existsSync(CHROME)) {
  console.error(`Chrome not found at ${CHROME}. Set CHROME_PATH.`);
  process.exit(1);
}
{
  const built = statSync(join(EXT, "manifest.json")).mtimeMs;
  const src = Math.max(
    newestMtime(join(REPO, "apps/extension"), new Set(["node_modules", ".output", ".wxt", "dist", ".git"])),
    newestMtime(join(REPO, "packages/agent-core")),
  );
  if (src > built) {
    console.log(
      "WARNING: the build is older than the source. Screenshots may not show your change.\n" +
        "         Re-run with --build (or: npx -y pnpm@10.11.1 build).\n",
    );
  }
}

// ---------------------------------------------------------------------------
// 2. Amber, read-only, on its own port
// ---------------------------------------------------------------------------

const codeDir = resolve(arg("amber-dir") ?? DEFAULT_AMBER);
const python = resolve(arg("python") ?? join(codeDir, ".venv/bin/python"));
const dataSource = resolve(arg("data-from") ?? join(codeDir, "data"));

if (!existsSync(python)) {
  console.error(`No Python at ${python}. Pass --amber-dir <checkout> (with a .venv) or --python <interpreter with Amber's deps>.`);
  process.exit(1);
}
if (!existsSync(join(codeDir, "app/main.py"))) {
  console.error(`${codeDir} is not an Amber checkout (no app/main.py). Pass --amber-dir.`);
  process.exit(1);
}
if (!existsSync(dataSource)) {
  console.error(`No Amber data at ${dataSource}. Pass --data-from <data dir>.`);
  process.exit(1);
}
// Amber is started against a COPY: opening an article may POST /api/save, which writes.
dataCopyDir = mkdtempSync(join(tmpdir(), "verify-newtab-amber-data-"));
const dataDir = join(dataCopyDir, "data");
cpSync(dataSource, dataDir, { recursive: true });
if ((await answers(`${AMBER}/`)) !== null) {
  console.error(`Something already answers on ${AMBER}. Pick another --port; this script never reuses a server.`);
  process.exit(1);
}

console.log(`Amber code:  ${codeDir}`);
console.log(`Amber data:  ${dataDir}  (a copy of ${dataSource}; deleted on exit)`);
if (!hasSnaps(dataDir)) console.log("WARNING: that data dir has no snapshots, so the Library will be empty.");
console.log(`Amber check: ${AMBER}  (log in ${join(OUT, "amber.log")})\n`);

const amberLog = openSync(join(OUT, "amber.log"), "w");
amberProc = spawn(
  python,
  ["-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", String(AMBER_PORT)],
  { cwd: codeDir, env: { ...process.env, AMBER_DATA_DIR: dataDir }, stdio: ["ignore", amberLog, amberLog] },
);
closeSync(amberLog);

let noApi = false;

async function main() {
  // Wait for /api/snapshots to answer with anything.
  let status: number | null = null;
  for (let i = 0; i < 120; i++) {
    if (amberProc!.exitCode !== null) {
      throw new Error(`Amber exited early (code ${amberProc!.exitCode}). See ${join(OUT, "amber.log")}`);
    }
    status = await answers(`${AMBER}/api/snapshots?since_days=90&limit=1`);
    if (status !== null) break;
    await sleep(500);
  }
  if (status === null) throw new Error(`Amber never answered on ${AMBER}. See ${join(OUT, "amber.log")}`);
  if (status === 404) {
    noApi = true;
    console.log(
      "NOTE: this Amber has no /api/snapshots (404). Update it (git pull / use the json-api branch) and\n" +
        "      restart. Capturing the 'update and restart Amber' state; reader/search/chip shots are skipped.\n",
    );
  } else if (status !== 200) {
    throw new Error(`Amber answered /api/snapshots with HTTP ${status}.`);
  }
  const deadPort = await freePort();
  const DEAD = `http://127.0.0.1:${deadPort}`;

  // -------------------------------------------------------------------------
  // 3. Chrome with the extension
  // -------------------------------------------------------------------------
  const cdpPort = Number(arg("chrome-port") ?? (await freePort()));
  profileDir = mkdtempSync(join(tmpdir(), "verify-newtab-chrome-"));
  chromeProc = spawn(
    CHROME,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--enable-unsafe-extension-debugging",
      // Feed addresses on loopback are refused by design, so the fixture feeds are served under a
      // public-looking name that only this Chrome resolves (to the fixture server on 127.0.0.1).
      // example.org is where the "Capture with my browser" fixture stories live: Amber must see a public
      // name it can resolve (it validates the address of an import), while this Chrome loads it from here.
      `--host-resolver-rules=MAP ${FIXTURE_HOST} 127.0.0.1, MAP ${CAPTURE_HOST} 127.0.0.1, MAP ${SHARE_HOST} 127.0.0.1`,
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${profileDir}`,
      "about:blank",
    ],
    { stdio: "ignore", detached: true },
  );

  const getJson = async (path: string) =>
    (await fetch(`http://127.0.0.1:${cdpPort}${path}`)).json() as Promise<any>;

  type Cdp = Awaited<ReturnType<typeof cdp>>;
  async function cdp(wsUrl: string) {
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => {
      ws.onopen = res;
      ws.onerror = rej;
    });
    let id = 0;
    const waiters = new Map<number, (v: any) => void>();
    const listeners = new Map<string, Array<(p: any) => void>>();
    ws.onmessage = (e) => {
      const msg = JSON.parse(String(e.data));
      if (msg.id && waiters.has(msg.id)) {
        waiters.get(msg.id)!(msg);
        waiters.delete(msg.id);
      } else if (msg.method) {
        for (const cb of listeners.get(msg.method) ?? []) cb(msg.params);
      }
    };
    const send = (method: string, params: unknown = {}) =>
      new Promise<any>((res, rej) => {
        const n = ++id;
        const timer = setTimeout(() => rej(new Error(`CDP ${method} timed out`)), 30_000);
        waiters.set(n, (m) => {
          clearTimeout(timer);
          res(m);
        });
        ws.send(JSON.stringify({ id: n, method, params }));
      });
    return {
      send,
      on(method: string, cb: (p: any) => void) {
        listeners.set(method, [...(listeners.get(method) ?? []), cb]);
      },
      close: () => ws.close(),
      async evaluate<T = any>(expression: string): Promise<T> {
        const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
        const ex = r.result?.exceptionDetails;
        if (ex) throw new Error(ex.exception?.description ?? JSON.stringify(ex).slice(0, 400));
        return r.result?.result?.value as T;
      },
    };
  }

  let version: any;
  for (let i = 0; i < 80 && !version; i++) {
    try {
      version = await getJson("/json/version");
    } catch {
      await sleep(250);
    }
  }
  if (!version) throw new Error("Chrome devtools endpoint never came up");
  console.log(`Browser: ${version.Browser}`);

  const browser = await cdp(version.webSocketDebuggerUrl);
  const loaded = await browser.send("Extensions.loadUnpacked", { path: EXT });
  const extId: string | undefined = loaded.result?.id;
  if (!extId) throw new Error(`Extensions.loadUnpacked failed: ${JSON.stringify(loaded)}`);
  console.log(`Extension id: ${extId}\n`);

  const targets: any[] = await getJson("/json/list");
  const blank = targets.find((t) => t.type === "page");
  if (!blank) throw new Error("no page target to drive");
  const page: Cdp = await cdp(blank.webSocketDebuggerUrl);
  await page.send("Runtime.enable");
  await page.send("Page.enable");
  await page.send("Log.enable");
  // A fresh profile defaults archiveUrl to the Dell reader, and older profiles still
  // have the retired Mac archive. Block both before the first page load, until
  // archiveUrl points at the check instance.
  await page.send("Network.enable");
  await page.send("Network.setBlockedURLs", {
    urls: [
      "http://127.0.0.1:8080/*",
      "http://localhost:8080/*",
      "http://[::1]:8080/*",
      "https://dell-plx-reader.tailf9612a.ts.net/*",
    ],
  });
  await page.send("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 900,
    deviceScaleFactor: 2,
    mobile: false,
  });

  // Console errors from the extension page, tagged with the phase they happened in.
  const consoleErrors: Array<{ phase: string; text: string }> = [];
  page.on("Runtime.exceptionThrown", (p) =>
    consoleErrors.push({
      phase,
      text: p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? "exception",
    }),
  );
  page.on("Runtime.consoleAPICalled", (p) => {
    if (p.type === "error") {
      const text = (p.args ?? []).map((a: any) => a.value ?? a.description ?? "").join(" ");
      consoleErrors.push({ phase, text });
    }
  });
  page.on("Log.entryAdded", (p) => {
    if (p.entry?.level !== "error") return;
    // Settings reads Amber's shared sources list when it opens: a 404 means "none stored yet", a 409 is the
    // precondition refusing a stale write. The browser logs both as errors; they are the designed answers.
    if (/\/api\/sources$/.test(p.entry.url ?? "") && /status of (404|409)\b/.test(p.entry.text ?? "")) return;
    consoleErrors.push({ phase, text: p.entry.text });
  });

  // Requests the page makes to anything but Amber and itself (feeds, mostly), while `collect` is set.
  let collect: string[] | null = null;
  page.on("Network.requestWillBeSent", (p) => {
    const url: string = p.request?.url ?? "";
    if (!collect || url.startsWith("chrome-extension://") || url.startsWith("data:") || url.startsWith(AMBER)) return;
    collect.push(url);
  });

  // POSTs to Amber's save API: the only thing that can write to the archive.
  let savePosts = 0;
  page.on("Network.requestWillBeSent", (p) => {
    if (p.request?.method === "POST" && /\/api\/save/.test(p.request?.url ?? "")) savePosts++;
  });

  // POSTs to Amber's import API: what "Capture with my browser" sends. Bodies are kept to check what left the browser.
  let importPosts = 0;
  const importBodies: Array<{ url: string; html: string; title?: string; final_url?: string; contentType: string; raw: string }> = [];
  page.on("Network.requestWillBeSent", (p) => {
    if (p.request?.method !== "POST" || !/\/api\/import/.test(p.request?.url ?? "")) return;
    importPosts++;
    try {
      const body = JSON.parse(p.request.postData ?? "{}");
      const headers: Record<string, string> = p.request.headers ?? {};
      const ct = Object.entries(headers).find(([k]) => k.toLowerCase() === "content-type")?.[1] ?? "";
      importBodies.push({ url: body.url, html: String(body.html ?? ""), title: body.title, final_url: body.final_url, contentType: ct, raw: p.request.postData ?? "" });
    } catch {
      importBodies.push({ url: "", html: "", contentType: "unreadable", raw: "" });
    }
  });

  // While `capturingStub` is set, Amber's look-up for one story and the job it names are answered
  // from here: "found, still capturing". Everything else goes through untouched.
  let capturingStub = false;
  let futureLookupFragment = "";
  // While set, Amber's import is answered from here with this status: an Amber without the import
  // API (404) or one with too many imports running (429). The page was still opened and read first.
  let importStubStatus = 0;
  /** The JSON the stubbed import answers with (default: just a detail). */
  let importStubBody: object | null = null;
  // The same for the text read-back of a snapshot: Amber "saved the page but cannot show it".
  let textStubStatus = 0;
  page.on("Fetch.requestPaused", (p) => {
    const url: string = p.request?.url ?? "";
    if (textStubStatus && /\/api\/snapshots\/[^/?]+\/text/.test(url)) {
      void page.send("Fetch.fulfillRequest", {
        requestId: p.requestId,
        responseCode: textStubStatus,
        responseHeaders: [
          { name: "Content-Type", value: "application/json" },
          { name: "Access-Control-Allow-Origin", value: "*" },
        ],
        body: Buffer.from(JSON.stringify({ detail: "stubbed by verify-newtab" })).toString("base64"),
      });
      return;
    }
    if (importStubStatus && p.request?.method === "POST" && url.includes("/api/import")) {
      void page.send("Fetch.fulfillRequest", {
        requestId: p.requestId,
        responseCode: importStubStatus,
        responseHeaders: [
          { name: "Content-Type", value: "application/json" },
          { name: "Access-Control-Allow-Origin", value: "*" },
        ],
        body: Buffer.from(JSON.stringify(importStubBody ?? { detail: "stubbed by verify-newtab" })).toString("base64"),
      });
      return;
    }
    const headers = [
      { name: "Content-Type", value: "application/json" },
      { name: "Access-Control-Allow-Origin", value: "*" },
    ];
    let body: object | null = null;
    if (capturingStub && url.includes("/api/lookup") && url.includes(futureLookupFragment)) {
      body = { found: true, id: "verifycapture1", status: "capturing", usable: false, title: "In flight", site: "example.com" };
    } else if (capturingStub && url.includes("/api/jobs/verifycapture1")) {
      body = { id: "verifycapture1", status: "capturing" };
    }
    if (body) {
      void page.send("Fetch.fulfillRequest", {
        requestId: p.requestId,
        responseCode: 200,
        responseHeaders: headers,
        body: Buffer.from(JSON.stringify(body)).toString("base64"),
      });
    } else {
      void page.send("Fetch.continueRequest", { requestId: p.requestId });
    }
  });

  // ---- UI drivers: real mouse and key events ------------------------------
  const KEYS: Record<string, { code: string; vk: number }> = {
    Tab: { code: "Tab", vk: 9 },
    Enter: { code: "Enter", vk: 13 },
    Escape: { code: "Escape", vk: 27 },
    "/": { code: "Slash", vk: 191 },
    j: { code: "KeyJ", vk: 74 },
    k: { code: "KeyK", vk: 75 },
  };
  async function key(k: string) {
    const d = KEYS[k];
    for (const type of ["keyDown", "keyUp"]) {
      await page.send("Input.dispatchKeyEvent", {
        type,
        key: k,
        code: d.code,
        windowsVirtualKeyCode: d.vk,
        text: type === "keyDown" && k.length === 1 ? k : undefined,
      });
    }
  }
  /** Click the first element matching `selector` (and containing `text`) with a real mouse press. */
  async function click(selector: string, text?: string): Promise<boolean> {
    const pos = await page.evaluate<{ x: number; y: number } | null>(`(() => {
      const els = [...document.querySelectorAll(${JSON.stringify(selector)})];
      const el = ${text ? `els.find((e) => (e.textContent || "").includes(${JSON.stringify(text)}))` : "els[0]"};
      if (!el) return null;
      el.scrollIntoView({ block: "center", inline: "nearest" });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (!pos) return false;
    await sleep(60);
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
      await page.send("Input.dispatchMouseEvent", {
        type,
        x: pos.x,
        y: pos.y,
        button: type === "mouseMoved" ? "none" : "left",
        clickCount: type === "mouseMoved" ? 0 : 1,
      });
    }
    return true;
  }
  async function waitFor(expr: string, label: string, timeoutMs = 12_000): Promise<boolean> {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      try {
        if (await page.evaluate<boolean>(`Boolean(${expr})`)) return true;
      } catch {
        /* page navigating */
      }
      await sleep(120);
    }
    console.log(`  (timed out waiting for: ${label})`);
    return false;
  }
  async function shot(name: string) {
    await sleep(250);
    const r = await page.send("Page.captureScreenshot", { format: "png" });
    const file = join(OUT, `${name}.png`);
    writeFileSync(file, Buffer.from(r.result.data, "base64"));
    shots.push(file);
  }
  const newtabUrl = `chrome-extension://${extId}/newtab.html`;
  async function load() {
    const nav = await page.send("Page.navigate", { url: newtabUrl });
    if (nav.result?.errorText) throw new Error(`navigate failed: ${nav.result.errorText}`);
    await waitFor(`location.href.startsWith("chrome-extension://") && document.readyState === "complete"`, "page load");
    await waitFor(`document.querySelector(".shell")`, "app mount");
  }
  const setStorage = (o: object) => page.evaluate(`chrome.storage.local.set(${JSON.stringify(o)})`);
  const publishToday = async (code: string) => {
    const timestamp = new Date().toISOString();
    await setStorage({ homepageData: { code, timestamp } });
    try {
      await fetch(`${AMBER}/api/homepage`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, timestamp }),
      });
    } catch {
      /* Today also shows homepageData when the archive has no page. */
    }
  };
  const rowCount = () => page.evaluate<number>(`document.querySelectorAll(".view-library .row").length`);
  const libraryReady = (ms = 15_000) =>
    waitFor(
      `document.querySelector(".view-library .row") || document.querySelector(".view-library .notice")`,
      "library rows or notice",
      ms,
    );
  const snapshotCount = () => {
    try {
      return readdirSync(join(dataDir, "snaps")).length;
    } catch {
      return 0;
    }
  };
  const text = (selector: string) =>
    page.evaluate<string>(`document.querySelector(${JSON.stringify(selector)})?.textContent || ""`);

  // Fresh profile: first load, then point the archive at the check instance.
  await load();
  await setStorage({ archiveUrl: AMBER });

  // ---- Latest fixtures --------------------------------------------------------
  // A local feed whose first item is an article Amber already has (so the "In Amber"
  // marker and the no-save open path are deterministic) and whose second is not.
  let hasSaveApi = false;
  {
    const status = await answers(`${AMBER}/api/lookup?url=${encodeURIComponent("https://example.com/")}`);
    hasSaveApi = status === 200;
  }
  const archivedFixtures = await (async () => {
    try {
      // The newest captures are often tiny test pages ("Example Domain"); the reader checks need real text.
      const r = await fetch(`${AMBER}/api/snapshots?since_days=365&limit=30`);
      const j = (await r.json()) as any;
      return ((j.snapshots ?? []) as any[]).filter((snap) => Number(snap.word_count ?? 0) >= 300).slice(0, 2).map((snap) => ({
        title: String(snap.title),
        link: String(snap.final_url ?? snap.url),
        id: String(snap.id),
      }));
    } catch {
      return [];
    }
  })();
  const archivedFixture = archivedFixtures[0] ?? null;
  const archivedFixture2 = archivedFixtures[1] ?? null;
  const FIXTURE_NOT_SAVED = "https://example.com/verify-newtab-fixture-not-archived";
  const FIXTURE_FUTURE_TITLE = "Fixture story dated two days ahead";
  // Amber answers a save for this with 400 ("Could not resolve host"): a failed attempt, instantly.
  const FIXTURE_UNCAPTURABLE = "https://verify-newtab-unreachable.invalid/article";
  const FIXTURE_UNCAPTURABLE_TITLE = "Fixture story Amber cannot capture";
  const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  // "Capture with my browser" fixtures: two stories this browser can read as a member (one per theme
  // pass) and one that stays locked. The port is only known once the fixture server is up.
  const MEMBER_SENTENCE = "VERIFY-MEMBERS-ONLY-SENTENCE";
  const captureUrl = (path: string) => () => `http://${CAPTURE_HOST}:${fixtureServer!.port}${path}`;
  const CAPTURE_STORIES = [
    { path: "/members/story-1", title: "Fixture subscriber story one", blurb: "Readable only with the member cookie.", url: captureUrl("/members/story-1") },
    { path: "/members/story-2", title: "Fixture subscriber story two", blurb: "Readable only with the member cookie.", url: captureUrl("/members/story-2") },
    { path: "/members/locked", title: "Fixture subscriber story that stays locked", blurb: "Shows a subscription prompt even to a member.", url: captureUrl("/members/locked") },
    { path: "/members/sso", title: "Fixture subscriber story behind a sign-in redirect", blurb: "Sends the browser to another site's sign-in page.", url: captureUrl("/members/sso") },
    { path: "/members/story-3", title: "Fixture subscriber story three", blurb: "Readable with the member cookie; its text read-back is made to fail once.", url: captureUrl("/members/story-3") },
  ];
  const stubPage = (title: string) =>
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Subscribe to read | Verify Times</title><meta property="og:site_name" content="Verify Times"></head><body><header><a href="/">Verify Times</a></header><main><h1>Subscribe to unlock this article</h1><p>${esc(title)} is for Verify Times subscribers. Already a subscriber? Sign in to keep reading. Get unlimited access to every story for one low price, cancel anytime.</p><button>Subscribe</button></main></body></html>`;
  const articlePage = (title: string) => {
    const paragraphs = Array.from({ length: 8 }, (_, i) =>
      i === 0
        ? `${MEMBER_SENTENCE} The harbour authority confirmed on Tuesday that the new ferry timetable would take effect from the first of the month, after three years of consultation with island residents, freight operators and the council.`
        : `Paragraph ${i + 1} of the fixture article explains how the timetable was drawn up, who was consulted, what the operators asked for, and why the committee settled on fewer but longer crossings that connect with the mainland rail service.`,
    );
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)} - Verify Times</title><meta property="og:title" content="${esc(title)}"><meta property="og:site_name" content="Verify Times"><meta name="author" content="Ada Fixture"><script type="application/ld+json">{"@context":"https://schema.org","@type":"NewsArticle","headline":${JSON.stringify(title)},"author":{"@type":"Person","name":"Ada Fixture"}}</script></head><body><nav><a href="/">Verify Times</a></nav><article><h1>${esc(title)}</h1><p class="byline">By Ada Fixture</p>${paragraphs.map((p) => `<p>${p}</p>`).join("")}</article><script>window.__verifyArticle = true; document.querySelector("article").appendChild(Object.assign(document.createElement("p"), { textContent: "A lone surrogate \\uD800 sits in this paragraph, as emoji cut in half by a site's script do." }));</script></body></html>`;
  };
  /** How often each fixture story was requested by this browser (by the example.org host), with and without the cookie. */
  const memberHits = new Map<string, { withCookie: number; without: number }>();
  const loginPage = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Sign in | Verify SSO</title></head><body><main><h1>Sign in to continue</h1><p>Enter your email and password to sign in to Verify SSO. This sign-in page belongs to a different site than the story that sent you here.</p></main></body></html>`;
  const fixtureXml = () => {
    const at = new Date().toUTCString();
    const items = [
      archivedFixture && { title: archivedFixture.title, link: archivedFixture.link, d: "From the fixture feed: already in the archive." },
      archivedFixture2 && { title: archivedFixture2.title, link: archivedFixture2.link, d: "From the fixture feed: also already in the archive." },
      { title: "Fixture story that is not in the archive yet", link: FIXTURE_NOT_SAVED, d: "From the fixture feed: Amber has never seen this address." },
      { title: FIXTURE_UNCAPTURABLE_TITLE, link: FIXTURE_UNCAPTURABLE, d: "From the fixture feed: Amber cannot capture this address (its host does not resolve)." },
      { title: FIXTURE_FUTURE_TITLE, link: "https://example.com/verify-newtab-future", d: "Dated two days ahead: a feed bug.", at: new Date(Date.now() + 2 * 86_400_000).toUTCString() },
      ...CAPTURE_STORIES.map((c) => ({ title: c.title, link: c.url(), d: c.blurb })),
    ].filter(Boolean) as Array<{ title: string; link: string; d: string; at?: string }>;
    return `<?xml version="1.0"?><rss version="2.0"><channel><title>Verify fixture</title>${items
      .map((i) => `<item><title>${esc(i.title)}</title><link>${esc(i.link)}</link><pubDate>${i.at ?? at}</pubDate><description>${esc(i.d)}</description></item>`)
      .join("")}</channel></rss>`;
  };
  // A Google News sitemap, the only listing Reuters publishes: parsed as a feed. Two English stories
  // (one with a keyword, one whose section comes from its path), a /de/ story that declares German
  // (kept: a German publisher's own sitemap) and a /fr/ story declared "en" (left out).
  const SITEMAP_TITLE = "Fixture sitemap story from the world desk";
  const SITEMAP_TITLE_2 = "Fixture sitemap story with a keyword";
  const SITEMAP_TITLE_FR = "Histoire de fixture en francais";
  const SITEMAP_TITLE_DE = "Fixture-Geschichte aus dem deutschen Dienst";
  const sitemapXml = () => {
    const at = new Date().toISOString();
    const url = (loc: string, title: string, keywords = "", language = "en") =>
      `<url><loc>${loc}</loc><lastmod>${at}</lastmod><news:news><news:publication><news:name>Verify sitemap</news:name><news:language>${language}</news:language></news:publication><news:publication_date>${at}</news:publication_date><news:title>${esc(title)}</news:title>${keywords ? `<news:keywords>${keywords}</news:keywords>` : ""}</news:news><image:image><image:loc>https://example.com/pic.jpg</image:loc></image:image></url>`;
    return `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1" xmlns:news="http://www.google.com/schemas/sitemap-news/0.9">${[
      url("https://example.com/world/india/verify-newtab-sitemap-1/", SITEMAP_TITLE),
      url("https://example.com/business/verify-newtab-sitemap-2/", SITEMAP_TITLE_2, "Markets, Oil"),
      url("https://example.com/fr/monde/verify-newtab-sitemap-fr/", SITEMAP_TITLE_FR),
      url("https://example.com/de/politik/verify-newtab-sitemap-de/", SITEMAP_TITLE_DE, "", "de"),
    ].join("")}</urlset>`;
  };
  // How often each path was asked for, by the Host the request came in under.
  const hits = new Map<string, number>();
  const hitsTo = (host: string, path = "") =>
    [...hits].filter(([k]) => k.startsWith(`${host}${path}`)).reduce((n, [, v]) => n + v, 0);
  /** PUT requests only, by Host and path: what the extension tried to publish. */
  const putHits = new Map<string, number>();
  const putsTo = (host: string, path = "") =>
    [...putHits].filter(([k]) => k.startsWith(`${host}${path}`)).reduce((n, [, v]) => n + v, 0);
  /** The "flaky" feed answers 503 until this is set. */
  let flakyUp = false;
  const flakyXml = () => {
    const at = new Date().toUTCString();
    return `<?xml version="1.0"?><rss version="2.0"><channel><title>Verify flaky</title>${[1, 2]
      .map((n) => `<item><title>Flaky feed story ${n}</title><link>https://example.com/verify-newtab-flaky-${n}</link><pubDate>${at}</pubDate><description>Served once the feed came back.</description></item>`)
      .join("")}</channel></rss>`;
  };
  fixtureServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      const url = new URL(req.url);
      const host = (req.headers.get("host") ?? "").replace(/:\d+$/, "");
      hits.set(`${host}${url.pathname}`, (hits.get(`${host}${url.pathname}`) ?? 0) + 1);
      if (req.method === "PUT") putHits.set(`${host}${url.pathname}`, (putHits.get(`${host}${url.pathname}`) ?? 0) + 1);
      const xml = { headers: { "content-type": "application/rss+xml" } };
      if (url.pathname === "/sso/login") {
        return new Response(loginPage, { headers: { "content-type": "text/html; charset=utf-8" } });
      }
      if (url.pathname === "/members/sso") {
        if (host === CAPTURE_HOST) {
          const h = memberHits.get(url.pathname) ?? { withCookie: 0, without: 0 };
          h.withCookie++;
          memberHits.set(url.pathname, h);
        }
        // A sign-in redirect to another site (a different registrable domain), as an SSO host would be.
        return new Response(null, { status: 302, headers: { location: `http://${FIXTURE_HOST}:${fixtureServer!.port}/sso/login` } });
      }
      if (url.pathname.startsWith("/members/")) {
        const story = CAPTURE_STORIES.find((c) => c.path === url.pathname);
        const member = /(?:^|;\s*)member=1(?:;|$)/.test(req.headers.get("cookie") ?? "");
        if (host === CAPTURE_HOST) {
          const h = memberHits.get(url.pathname) ?? { withCookie: 0, without: 0 };
          if (member) h.withCookie++;
          else h.without++;
          memberHits.set(url.pathname, h);
        }
        const html = (member && url.pathname !== "/members/locked" ? articlePage : stubPage)(story?.title ?? "This story");
        // A beat, so the "fetching" state can be looked at before the page comes back.
        return sleep(800).then(() => new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } }));
      }
      if (url.pathname === "/news-sitemap.xml") {
        return new Response(sitemapXml(), { headers: { "content-type": "application/xml; charset=utf-8" } });
      }
      if (url.pathname === "/flaky.xml") {
        return flakyUp ? new Response(flakyXml(), xml) : new Response("down", { status: 503 });
      }
      return new Response(fixtureXml(), xml);
    },
  });
  const FIXTURE_FEED = `http://${FIXTURE_HOST}:${fixtureServer.port}/feed.xml`;
  const FLAKY_FEED = `http://${FIXTURE_HOST}:${fixtureServer.port}/flaky.xml`;
  const SITEMAP_FEED = `http://${FIXTURE_HOST}:${fixtureServer.port}/news-sitemap.xml`;
  const PRIVATE_FEED = `http://127.0.0.1:${fixtureServer.port}/private.xml`;
  const LIVE_SAVE_FEEDS = [
    { id: "guardian", name: "The Guardian", feedUrls: ["https://www.theguardian.com/world/rss"], enabled: true },
    { id: "ars-technica", name: "Ars Technica", feedUrls: ["https://feeds.arstechnica.com/arstechnica/index"], enabled: true },
    { id: "bbc", name: "BBC News", feedUrls: ["https://feeds.bbci.co.uk/news/world/rss.xml"], enabled: true },
  ];
  const SAVE_SOURCES = LIVE_SAVE_FEEDS.map((s) => s.name);
  const FLAKY_SOURCE = { id: "verify-flaky", name: "Verify flaky", feedUrls: [FLAKY_FEED], enabled: true };
  const SITEMAP_SOURCE = { id: "verify-sitemap", name: "Verify sitemap", feedUrls: [SITEMAP_FEED], enabled: true };
  const FIXTURE_SOURCE = { id: "verify-fixture", name: "Verify fixture", feedUrls: [FIXTURE_FEED], enabled: true };
  const PRIVATE_SOURCE = { id: "verify-private", name: "Verify private", feedUrls: [PRIVATE_FEED], enabled: true };
  // ---- "Capture with my browser" setup --------------------------------------------
  // This profile is "signed in" to the fixture publisher: the cookie rides every load of example.org.
  await page.send("Network.setCookie", { name: "member", value: "1", domain: CAPTURE_HOST, path: "/" });
  // Does this Amber have POST /api/import? An empty body is a 400 when it does and a 404/405 when not.
  const importStatus = await (async () => {
    try {
      const r = await fetch(`${AMBER}/api/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(5000),
      });
      return r.status;
    } catch {
      return null;
    }
  })();
  const hasImportApi = importStatus === 400;
  // Amber's own anonymous capture of these stories would be the stub: seed that result the way a
  // crawler's would land (Amber cannot reach this fixture host, by its private-address guard).
  let seededStubs = 0;
  if (hasImportApi) {
    for (const c of CAPTURE_STORIES) {
      const stub = stubPage(c.title);
      const r = await fetch(`${AMBER}/api/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: c.url(), html: stub, title: c.title }),
      });
      const j = (await r.json().catch(() => null)) as any;
      if (r.status === 201 && j?.usable === false) seededStubs++;
      else console.log(`  [info] seeding the stub for ${c.path}: HTTP ${r.status} ${JSON.stringify(j)?.slice(0, 160)}`);
    }
  }
  const chipNames = () =>
    page.evaluate<string[]>(
      `[...document.querySelectorAll(".view-latest .chips .chip")].map((c) => c.firstChild.textContent.trim())`,
    );
  /** Narrow Latest to the fixture source (its chip may sit behind "N more"). */
  const filterToFixture = async () => {
    if (!(await page.evaluate<boolean>(`!![...document.querySelectorAll(".view-latest .chips .chip")].find((c) => c.textContent.includes("Verify fixture"))`))) {
      await click(".view-latest .chips .chip.more");
      await sleep(150);
    }
    await click(".view-latest .chips .chip", "Verify fixture");
    await sleep(250);
  };
  const latestReady = (ms = 40_000) =>
    waitFor(
      `document.querySelector(".view-latest .row") || document.querySelector(".view-latest .notice")`,
      "latest rows or notice",
      ms,
    );
  /** Every source has answered (or timed out) and the fetch was stored: "Updated …" and the refresh button is live. */
  const latestSettled = (ms = 60_000) =>
    waitFor(
      `/^Updated /.test(document.querySelector(".view-latest .lib-head .meta")?.textContent || "") && !document.querySelector(".view-latest .latest-refresh")?.disabled`,
      "Latest to settle",
      ms,
    );
  /** Open Latest's first row matching `where` (a JS predicate over the row element) and return its id. */
  const rowId = (where: string) =>
    page.evaluate<string | null>(`(() => {
      const row = [...document.querySelectorAll(".view-latest .row")].find((r) => (${where})(r));
      return row ? row.id : null;
    })()`);
  let savedRowTitle = "";
  let savedRowId = "";

  // ---- The Latest flow, one theme at a time ---------------------------------------
  let latestSavedOnce = false;
  async function latestFlow(theme: "dark" | "light") {
    // 08 Latest, as seeded from the archive's sources --------------------------
    phase = `${theme}:latest`;
    const before = snapshotCount();
    await waitFor(`document.querySelector(".view-latest")`, "latest pane");
    await latestReady();
    await latestSettled();
    await sleep(400);
    const seeded = await page.evaluate<any>(`(() => ({
      rows: document.querySelectorAll(".view-latest .row").length,
      chips: [...document.querySelectorAll(".view-latest .chips .chip")].map((c) => c.textContent.trim()),
      active: document.querySelector(".tab.active")?.textContent.trim(),
      updated: document.querySelector(".view-latest .lib-head .meta")?.textContent || "",
    }))()`);
    check("Latest is the default tab", seeded.active === "Latest", String(seeded.active));
    check("Latest has rows from the live feeds", seeded.rows > 0, `${seeded.rows} rows`);
    check("Latest has source chips with counts", seeded.chips.length > 1 && /\d/.test(seeded.chips[0]), seeded.chips.slice(0, 5).join(" | "));
    check("Latest says when it was updated", /^Updated /.test(seeded.updated), seeded.updated);
    check("Loading Latest saved nothing to Amber", snapshotCount() === before, `${before} -> ${snapshotCount()} snapshots`);
    await shot(`08-latest-${theme}`);

    // Add the fixtures once; every later pass reuses what is in storage.
    if (theme === "dark" || !latestSavedOnce) {
      const stored = await page.evaluate<any[]>(`chrome.storage.local.get("sources").then((r) => r.sources || [])`);
      check("The sources catalog was seeded and stored", stored.length > 0, `${stored.length} sources`);
      const extra = [FIXTURE_SOURCE, FLAKY_SOURCE, SITEMAP_SOURCE, ...LIVE_SAVE_FEEDS].filter((x) => !stored.some((s: any) => s.id === x.id));
      await setStorage({ sources: [...stored, ...extra] });
      await load();
      await latestReady();
    }

    // 09 Marker for an archived item, source chip, search ----------------------
    phase = `${theme}:latest-chip`;
    await waitFor(`document.querySelectorAll(".view-latest .chips .chip").length > 3`, "chips after reload");
    if (archivedFixture) {
      await waitFor(`document.querySelector(".view-latest .row-amber")`, "In Amber marker", 15_000);
      const marked = await page.evaluate<string[]>(
        `[...document.querySelectorAll(".view-latest .row")].filter((r) => r.querySelector(".row-amber")).map((r) => r.querySelector(".row-title").textContent)`,
      );
      check(
        'An archived story is marked "In Amber"',
        marked.includes(archivedFixture.title),
        `${marked.length} marked; fixture "${archivedFixture.title.slice(0, 50)}"`,
      );
    } else {
      check('An archived story is marked "In Amber"', false, "Amber has no usable snapshot to build a fixture from", true);
    }
    const total = await page.evaluate<number>(`document.querySelectorAll(".view-latest .row").length`);
    // The fixture source sits at the end of the catalog, behind "N more".
    if (!(await page.evaluate<boolean>(`!![...document.querySelectorAll(".view-latest .chips .chip")].find((c) => c.textContent.includes("Verify fixture"))`))) {
      await click(".view-latest .chips .chip.more");
      await sleep(150);
    }
    await click(".view-latest .chips .chip", "Verify fixture");
    await sleep(200);
    const filtered = await page.evaluate<string[]>(
      `[...new Set([...document.querySelectorAll(".view-latest .row .row-site")].map((e) => e.textContent))]`,
    );
    check("A Latest source chip filters the stream", filtered.length === 1 && filtered[0] === "Verify fixture", filtered.join(", "));
    await shot(`09-latest-source-chip-${theme}`);
    await click(".view-latest .chips .chip", "All");
    await sleep(150);

    // A news sitemap (Reuters has no RSS) is read as a feed: its stories show up, one per entry,
    // an entry from a /fr/ edition declared "en" is left out, a /de/ one declared "de" is kept.
    {
      if (!(await page.evaluate<boolean>(`!![...document.querySelectorAll(".view-latest .chips .chip")].find((c) => c.textContent.includes("Verify sitemap"))`))) {
        await click(".view-latest .chips .chip.more");
        await sleep(150);
      }
      await click(".view-latest .chips .chip", "Verify sitemap");
      await sleep(250);
      const titles = await page.evaluate<string[]>(
        `[...document.querySelectorAll(".view-latest .row .row-title")].map((e) => e.textContent)`,
      );
      check(
        "A news sitemap's stories appear in Latest (a mislabelled /fr/ entry does not, a real /de/ one does)",
        titles.includes(SITEMAP_TITLE) &&
          titles.includes(SITEMAP_TITLE_2) &&
          titles.includes(SITEMAP_TITLE_DE) &&
          !titles.includes(SITEMAP_TITLE_FR) &&
          titles.length === 3,
        titles.join(" | "),
      );
      await click(".view-latest .chips .chip", "All");
      await sleep(150);
    }

    await key("/");
    await page.send("Input.insertText", { text: "fixture" });
    await sleep(250);
    const found = await page.evaluate<number>(`document.querySelectorAll(".view-latest .row").length`);
    check("Latest search narrows the stream", found > 0 && found < total, `${found} of ${total}`);
    await key("Escape");
    await sleep(200);
    await key("Escape");

    // A story dated days in the future is a feed bug: no row for a day that hasn't happened.
    {
      const future = await page.evaluate<any>(`(() => {
        const row = [...document.querySelectorAll(".view-latest .row")].find((r) => r.querySelector(".row-title").textContent === ${JSON.stringify(FIXTURE_FUTURE_TITLE)});
        if (!row) return null;
        const group = row.closest(".day-group")?.querySelector(".day span")?.textContent || "";
        return { group, time: row.querySelector(".row-time")?.textContent || "" };
      })()`);
      check(
        "A future-dated story is filed under Date unknown, with no time",
        !!future && future.group === "Date unknown" && future.time === "",
        future ? `group "${future.group}", time "${future.time}"` : "row not found",
      );
      const labels = await page.evaluate<string[]>(`[...document.querySelectorAll(".view-latest .day span:first-child")].map((e) => e.textContent)`);
      check("Every day group in Latest is unique", new Set(labels).size === labels.length, labels.join(" | "));
    }

    // A new tab shows the stored fetch and does not refetch the feeds; refresh does. One feed
    // being down must not change that, and its Retry is written back to the stored fetch.
    {
      phase = `${theme}:latest-cache`;
      await latestSettled();
      await sleep(500);
      const readStored = () =>
        page.evaluate<any>(`chrome.storage.local.get("latestFeed").then((r) => r.latestFeed || null)`);
      const stored = await readStored();
      const flakyResult = stored?.results.find((r: any) => r.name === "Verify flaky");
      if (!flakyUp) {
        check(
          "The stored fetch records the feed that is down, and Latest lists it with Retry",
          !!flakyResult?.error &&
            (await page.evaluate<boolean>(
              `[...document.querySelectorAll(".view-latest .latest-problem")].some((li) => li.textContent.includes("Verify flaky") && li.querySelector("button"))`,
            )),
          flakyResult?.error ?? "no error stored",
        );
      }
      const bytes = stored ? JSON.stringify(stored).length : 0;
      const widest = stored ? Math.max(...stored.results.map((r: any) => r.items.length)) : 0;
      check(
        "The stored fetch is bounded (at most 20 stories per source, under 1.5 MB)",
        !!stored && widest <= 20 && bytes < 1_500_000,
        `${bytes} bytes, widest source ${widest}`,
      );
      collect = [];
      await load();
      const shown = await waitFor(`document.querySelectorAll(".view-latest .row").length > 0`, "stored stream", 5000);
      await sleep(2500);
      check(
        flakyUp
          ? "A new tab shows the stored fetch without refetching feeds"
          : "A new tab shows the stored fetch without refetching any feed, though one feed is down",
        shown && collect.length === 0,
        `${collect.length} request(s)${collect.length ? `, e.g. ${collect[0].slice(0, 60)}` : ""}`,
      );

      if (!flakyUp) {
        // Bring the feed back and press its Retry: the story list and the stored fetch both follow.
        flakyUp = true;
        const hitsBefore = hitsTo(FIXTURE_HOST, "/flaky.xml");
        collect = [];
        const retried = await click(".view-latest .latest-problem button");
        const gone = await waitFor(
          `![...document.querySelectorAll(".view-latest .latest-problem")].some((li) => li.textContent.includes("Verify flaky"))`,
          "the failed feed to load after Retry",
          20_000,
        );
        await sleep(600);
        const after = await readStored();
        const flakyAfter = after?.results.find((r: any) => r.name === "Verify flaky");
        check(
          "Retry loads only that feed, and the stored fetch is updated",
          retried && gone && hitsTo(FIXTURE_HOST, "/flaky.xml") === hitsBefore + 1 && !!flakyAfter && !flakyAfter.error && flakyAfter.items.length === 2,
          `flaky requests ${hitsBefore} -> ${hitsTo(FIXTURE_HOST, "/flaky.xml")}, other requests ${collect.filter((u) => !u.includes("/flaky.xml")).length}, stored ${flakyAfter ? flakyAfter.items.length : "none"} items`,
        );
        collect = [];
        await load();
        await waitFor(`document.querySelectorAll(".view-latest .row").length > 0`, "stored stream", 5000);
        await sleep(2000);
        const flakyRows = await page.evaluate<number>(
          `[...document.querySelectorAll(".view-latest .row-site")].filter((e) => e.textContent === "Verify flaky").length`,
        );
        check(
          "A new tab after Retry shows the retried feed from the stored fetch, with no requests",
          flakyRows === 2 && collect.length === 0,
          `${flakyRows} flaky rows, ${collect.length} request(s)`,
        );
      }

      collect = [];
      await click(".view-latest .latest-refresh");
      await sleep(3000);
      check("Refresh does refetch the feeds", collect.length > 0, `${collect.length} request(s)`);
      collect = null;
      await waitFor(`!document.querySelector(".view-latest .latest-refresh")?.disabled`, "refresh to settle", 40_000);
    }

    // The blocked-sites list applies to Latest by the host of each story's link.
    {
      phase = `${theme}:latest-blocked`;
      await setStorage({ blockedSites: ["example.com"] });
      await load();
      await latestReady();
      await waitFor(`document.querySelector(".view-latest .row")`, "rows");
      await sleep(600);
      const titles = await page.evaluate<string[]>(`[...document.querySelectorAll(".view-latest .row-title")].map((e) => e.textContent)`);
      const sawFixtureArchived = archivedFixture ? titles.includes(archivedFixture.title) : true;
      check(
        "Stories on a blocked site are not shown in Latest",
        titles.length > 0 && !titles.some((t) => /not in the archive yet|dated two days ahead/.test(t)) && sawFixtureArchived,
        `${titles.length} rows, example.com stories absent`,
      );
      await page.evaluate(`chrome.storage.local.remove("blockedSites")`);
      await load();
      await latestReady();
    }

    // A blocked publisher and a private feed address are never requested at all (first pass only).
    if (theme === "dark") {
      phase = `${theme}:latest-not-requested`;
      const catalog = await page.evaluate<any[]>(`chrome.storage.local.get("sources").then((r) => r.sources || [])`);

      // A source whose feed address is on loopback: not fetched, no chip, no request.
      await setStorage({ sources: [...catalog, PRIVATE_SOURCE] });
      await page.evaluate(`chrome.storage.local.remove("latestFeed")`);
      await load();
      await latestReady();
      await latestSettled();
      await sleep(500);
      check(
        "A source with a private feed address is not requested and has no chip",
        hitsTo("127.0.0.1", "/private.xml") === 0 && !(await chipNames()).some((n) => n.includes("Verify private")),
        `${hitsTo("127.0.0.1", "/private.xml")} request(s) to the loopback feed`,
      );

      // A publisher on the blocked list: its sources are not requested either.
      await setStorage({ sources: catalog, blockedSites: [FIXTURE_HOST] });
      const fixtureHitsBefore = hitsTo(FIXTURE_HOST);
      await page.evaluate(`chrome.storage.local.remove("latestFeed")`);
      await load();
      await latestReady();
      await latestSettled();
      await sleep(500);
      const names = await chipNames();
      check(
        "A source on the blocked list is not requested and has no chip",
        hitsTo(FIXTURE_HOST) === fixtureHitsBefore && !names.some((n) => /Verify (fixture|flaky)/.test(n)),
        `${hitsTo(FIXTURE_HOST) - fixtureHitsBefore} request(s) to the blocked host; chips ${names.slice(0, 4).join(" | ")}`,
      );

      // Every source blocked: a clear notice, not "Nothing new", and the stored fetch is gone.
      await setStorage({ sources: [FIXTURE_SOURCE, FLAKY_SOURCE], blockedSites: [FIXTURE_HOST] });
      await load();
      await waitFor(`document.querySelector(".view-latest .notice")`, "the all-blocked notice", 10_000);
      await sleep(400);
      const allBlocked = await page.evaluate<any>(`({
        title: document.querySelector(".view-latest .notice-title")?.textContent || "",
        body: document.querySelector(".view-latest .notice-body")?.textContent || "",
        stored: null,
      })`);
      allBlocked.stored = await page.evaluate<any>(`chrome.storage.local.get("latestFeed").then((r) => r.latestFeed || null)`);
      check(
        "With every source blocked Latest says so (not 'Nothing new'), requests nothing and clears the stored fetch",
        /blocked/i.test(allBlocked.title) && !/Nothing new/.test(allBlocked.title) && allBlocked.stored === null && hitsTo(FIXTURE_HOST) === fixtureHitsBefore,
        `"${allBlocked.title}"`,
      );
      await shot(`16-latest-all-sources-blocked-${theme}`);

      await setStorage({ sources: catalog });
      await page.evaluate(`chrome.storage.local.remove("blockedSites")`);
      await load();
      await latestReady();
      await latestSettled();
    }

    // Progressive: stories appear as sources settle, not when the slowest one does (first pass only).
    if (theme === "dark") {
      phase = `${theme}:latest-progressive`;
      await page.evaluate(`chrome.storage.local.remove("latestFeed")`);
      await load();
      const t0 = Date.now();
      let firstRow = -1;
      let settled = -1;
      while (Date.now() - t0 < 60_000 && settled < 0) {
        const s = await page.evaluate<any>(`({ rows: document.querySelectorAll(".view-latest .row").length, busy: !!document.querySelector(".view-latest .latest-refresh")?.disabled })`);
        if (firstRow < 0 && s.rows > 0) firstRow = Date.now() - t0;
        if (firstRow >= 0 && !s.busy) settled = Date.now() - t0;
        await sleep(60);
      }
      check(
        "Latest shows stories before the slowest feed has answered",
        firstRow >= 0 && settled >= 0 && firstRow < settled,
        `first row at ${firstRow} ms, all settled at ${settled} ms`,
        true,
      );
    }

    // An archived story opens straight in the Reader, from the archive, without a save.
    if (archivedFixture) {
      phase = `${theme}:latest-archived-reader`;
      const snaps = snapshotCount();
      const id = await rowId(`(r) => r.querySelector(".row-amber") && r.querySelector(".row-title").textContent === ${JSON.stringify(archivedFixture.title)}`);
      if (id && (await click(`#${id}`))) {
        const ok = await waitFor(`document.querySelectorAll(".reader-body p").length > 3`, "archived story text");
        check("An archived Latest story reads straight from Amber", ok);
        const back = await text(".reader-bar .back-btn");
        const pos = await text(".reader-bar .bar-pos");
        check('The Reader names where it came from and walks the Latest list', /Latest/.test(back) && /\d+ of \d+/.test(pos), `${back.trim()} · ${pos.trim()}`);
        check("Opening an archived story saved nothing new", snapshotCount() === snaps);
        // Walking the list is not a request to save: neighbours only look themselves up.
        for (let n = 0; n < 10; n++) {
          await key("j");
          await sleep(150);
        }
        await waitFor(`document.querySelector(".reader-fetch.idle") || document.querySelectorAll(".reader-body p").length > 0 || document.querySelector(".reader-notice")`, "a neighbour to settle", 15_000);
        const walked = await page.evaluate<any>(`({
          position: document.querySelector(".reader-bar .bar-pos")?.textContent || "",
          idle: !!document.querySelector(".reader-fetch.idle .solid-btn"),
          fetching: !!document.querySelector(".reader-fetch:not(.idle)"),
        })`);
        check(
          "Pressing j ten times saves nothing and starts no fetch",
          snapshotCount() === snaps && !walked.fetching,
          `${walked.position.trim()}, ${walked.idle ? 'shows "Fetch full article"' : "already readable"}, snapshots ${snaps} -> ${snapshotCount()}`,
        );
        await key("Escape");
        await waitFor(`!document.querySelector(".reader")`, "reader to close");
        const focus = await page.evaluate<boolean>(`!!document.activeElement?.closest?.(".view-latest .row")`);
        check("Closing the Reader returns focus to its Latest row", focus, undefined, true);
      } else {
        check("An archived Latest story reads straight from Amber", false, "row not found");
      }
    }

    // Enter opens the row that has focus; a look-up that finds a capture under way shows it (dark pass).
    if (theme === "dark" && archivedFixture && archivedFixture2) {
      phase = `${theme}:latest-enter-focus`;
      const snaps = snapshotCount();
      const posts0 = savePosts;
      await filterToFixture();
      await key("j"); // the cursor and focus are on the first row
      await key("Tab"); // Tab moves focus to the next row; the cursor is not what Enter should use
      const moved = await page.evaluate<string>(`document.activeElement?.id || ""`);
      const rowTitles = await page.evaluate<string[]>(`[...document.querySelectorAll(".view-latest .row-title")].map((e) => e.textContent)`);
      const secondId = await page.evaluate<string>(`document.querySelectorAll(".view-latest .row")[1]?.id || ""`);
      if (moved !== secondId) await page.evaluate(`document.getElementById(${JSON.stringify(secondId)})?.focus()`);
      const secondIsArchived = await page.evaluate<boolean>(`!!document.getElementById(${JSON.stringify(secondId)})?.querySelector(".row-amber")`);
      if (secondIsArchived) {
        await key("Enter");
        await waitFor(`document.querySelector(".reader .reader-title")`, "the Reader from Enter on a focused row", 10_000);
        const opened = await page.evaluate<any>(`({
          title: document.querySelector(".reader-title")?.textContent || "",
          pos: document.querySelector(".reader-bar .bar-pos")?.textContent.trim() || "",
        })`);
        check(
          "Enter opens the focused row (Tab moved focus), not the cursor row",
          opened.title === rowTitles[1] && /^2 of /.test(opened.pos),
          `${opened.pos}: "${opened.title.slice(0, 50)}" (Tab ${moved === secondId ? "moved focus" : "did not move focus; focused by script"})`,
        );
        check("Opening archived stories with Enter saved nothing", snapshotCount() === snaps && savePosts === posts0, `${snaps} -> ${snapshotCount()} snapshots, ${savePosts - posts0} save request(s)`);
        await key("Escape");
        await waitFor(`!document.querySelector(".reader")`, "reader to close");
      } else {
        check("Enter opens the focused row (Tab moved focus), not the cursor row", false, "second fixture row is not archived", true);
      }

      // A look-up that finds Amber already capturing the story shows the capturing state: no
      // "Fetch full article" button as if nothing were happening, and it asks Amber to save nothing.
      if (hasSaveApi) {
        phase = `${theme}:latest-capturing-lookup`;
        const posts = savePosts;
        const futureLookup = encodeURIComponent("https://example.com/verify-newtab-future");
        capturingStub = true;
        await page.send("Fetch.enable", {
          patterns: [{ urlPattern: `${AMBER}/api/lookup*` }, { urlPattern: `${AMBER}/api/jobs/*` }],
        });
        futureLookupFragment = futureLookup;
        const order = await page.evaluate<string[]>(`[...document.querySelectorAll(".view-latest .row-title")].map((e) => e.textContent)`);
        await click(".view-latest .row");
        await waitFor(`document.querySelectorAll(".reader-body p").length > 0`, "the first archived story");
        for (let n = 0; n < order.indexOf(FIXTURE_FUTURE_TITLE); n++) {
          await key("j"); // down the fixture rows to the story Amber is "capturing"
          await sleep(500);
        }
        const shownCapturing = await waitFor(
          `/Capturing the page/.test(document.querySelector(".reader-fetch-stage")?.textContent || "")`,
          "the capturing state for a look-up",
          10_000,
        );
        const state = await page.evaluate<any>(`({
          button: !!document.querySelector(".reader-fetch .solid-btn"),
          title: document.querySelector(".reader-fetch-title")?.textContent || "",
          stage: document.querySelector(".reader-fetch-stage")?.textContent || "",
        })`);
        check(
          "A look-up that finds a capture under way shows the capturing state, with no Fetch button and no save",
          shownCapturing && !state.button && savePosts === posts,
          `"${state.title}" / "${state.stage.trim()}", ${savePosts - posts} save request(s)`,
        );
        await shot(`18-latest-reader-capture-in-progress-${theme}`);
        await page.send("Fetch.disable");
        capturingStub = false;
        await key("Escape");
        await waitFor(`!document.querySelector(".reader")`, "reader to close");
      }
      await click(".view-latest .chips .chip", "All");
    }

    // 10/11 A live story that is not in Amber: save -> capture -> full text -----
    if (hasSaveApi && !flag("no-save")) {
      phase = `${theme}:latest-save`;
      if (!latestSavedOnce) {
        const pick = await rowId(
          `(r) => ${JSON.stringify(SAVE_SOURCES)}.includes(r.querySelector(".row-site")?.textContent) && !r.querySelector(".row-amber")`,
        );
        if (!pick) {
          check("A live Guardian/Ars/BBC story is available to open", false, "no such row in the feeds right now");
        } else {
          savedRowId = pick;
          savedRowTitle = await text(`#${pick} .row-title`);
          const snaps = snapshotCount();
          await click(`#${pick}`);
          const sawFetching = await waitFor(`document.querySelector(".reader-fetch")`, "fetching state", 10_000);
          check("The Reader shows the feed's summary while fetching", sawFetching && (await text(".reader-title")).length > 0, savedRowTitle.slice(0, 60));
          await waitFor(`/Capturing|queue|Saving/i.test(document.querySelector(".reader-fetch-stage")?.textContent || "")`, "a progress stage", 15_000);
          const stage = await text(".reader-fetch");
          console.log(`  [info] fetching state: ${stage.replace(/\s+/g, " ").trim()}`);
          await shot(`10-latest-fetching-${theme}`);
          const done = await waitFor(
            `document.querySelectorAll(".reader-body p").length > 3 || document.querySelector(".reader-notice")`,
            "full article or a failure",
            150_000,
          );
          const outcome = await page.evaluate<any>(`({
            paragraphs: document.querySelectorAll(".reader-body p").length,
            notice: document.querySelector(".reader-notice .notice-title")?.textContent || "",
            title: document.querySelector(".reader-title")?.textContent || "",
          })`);
          check("The full article arrived from Amber", done && outcome.paragraphs > 3, outcome.notice || `${outcome.paragraphs} paragraphs`);
          check("Opening a live story saved exactly one snapshot", snapshotCount() === snaps + 1, `${snaps} -> ${snapshotCount()}`);
          await shot(`11-latest-reader-fetched-${theme}`);
          latestSavedOnce = true;
          await key("Escape");
          await waitFor(`!document.querySelector(".reader")`, "reader to close");
          const marked = await page.evaluate<boolean>(`!!document.getElementById(${JSON.stringify(pick)})?.querySelector(".row-amber")`);
          check('The saved story shows "In Amber" without a reload', marked);
        }
      } else if (savedRowId) {
        // Light pass: the same story is in Amber now, so it opens from the archive.
        const id = await rowId(`(r) => r.querySelector(".row-title").textContent === ${JSON.stringify(savedRowTitle)}`);
        if (id && (await click(`#${id}`))) {
          const ok = await waitFor(`document.querySelectorAll(".reader-body p").length > 3`, "saved story text", 20_000);
          check("The story saved earlier now reads from Amber", ok);
          await shot(`11-latest-reader-fetched-${theme}`);
          await key("Escape");
          await waitFor(`!document.querySelector(".reader")`, "reader to close");
        }
      }
    } else if (!hasSaveApi) {
      check("Amber has the save API (/api/lookup)", false, "update Amber to a build with PR #17; the save flow was skipped", true);
    }

    // Save permission belongs to one attempt: after "Fetch full article" fails, walking j then k
    // must not send another POST /api/save (dark pass; one real capture of a story that has no article).
    if (hasSaveApi && !flag("no-save") && theme === "dark" && archivedFixture) {
      phase = `${theme}:latest-save-invariant`;
      await filterToFixture();
      await click(".view-latest .row");
      await waitFor(`document.querySelectorAll(".reader-body p").length > 0`, "the first archived story");
      const rows = await page.evaluate<string[]>(`[...document.querySelectorAll(".view-latest .row-title")].map((e) => e.textContent)`);
      const target = rows.indexOf(FIXTURE_UNCAPTURABLE_TITLE);
      for (let n = 0; n < target; n++) {
        await key("j");
        await sleep(400);
      }
      const idle = await waitFor(`document.querySelector(".reader-fetch.idle .solid-btn")`, "Fetch full article on the story Amber lacks", 15_000);
      const before = savePosts;
      if (idle && (await click(".reader-fetch.idle .solid-btn"))) {
        const ended = await waitFor(
          `document.querySelector(".reader-notice") || document.querySelectorAll(".reader-body p").length > 0`,
          "the attempt to finish",
          150_000,
        );
        const afterAttempt = savePosts;
        const failed = await page.evaluate<boolean>(`!!document.querySelector(".reader-notice")`);
        check('"Fetch full article" sent exactly one save request', ended && afterAttempt === before + 1, `${before} -> ${afterAttempt}`);
        if (failed) {
          const snapsAfter = snapshotCount();
          await key("j");
          await waitFor(`document.querySelector(".reader-fetch.idle .solid-btn")`, "the next story", 15_000);
          await key("k");
          await sleep(400);
          await waitFor(`!document.querySelector(".reader-fetch:not(.idle)")`, "the failed story to settle", 15_000);
          await sleep(2500);
          const back = await page.evaluate<any>(`({
            fetching: !!document.querySelector(".reader-fetch:not(.idle)"),
            notice: document.querySelector(".reader-notice .notice-title")?.textContent || "",
            idle: !!document.querySelector(".reader-fetch.idle .solid-btn"),
            title: document.querySelector(".reader-title")?.textContent || "",
          })`);
          check(
            "After a failed attempt, walking away (j) and back (k) sends no new save request",
            savePosts === afterAttempt && !back.fetching && snapshotCount() === snapsAfter,
            `${savePosts - afterAttempt} new request(s); shows ${back.idle ? '"Fetch full article"' : `"${back.notice}"`}`,
          );
        } else {
          check(
            "After a failed attempt, walking away (j) and back (k) sends no new save request",
            false,
            "the attempt did not fail, so there was no failed attempt to walk away from",
            true,
          );
        }
      } else {
        check('"Fetch full article" sent exactly one save request', false, "the fixture story did not show the button");
      }
      await key("Escape");
      await waitFor(`!document.querySelector(".reader")`, "reader to close");
    }

    // Optional: a paywalled publisher, to see what Amber's capture comes back with -----
    if (hasSaveApi && flag("probe-paywall") && theme === "dark") {
      phase = `${theme}:latest-probe`;
      const id = await rowId(
        `(r) => ["The New York Times", "Financial Times", "The Wall Street Journal"].includes(r.querySelector(".row-site")?.textContent) && !r.querySelector(".row-amber")`,
      );
      if (id && (await click(`#${id}`))) {
        await waitFor(
          `document.querySelectorAll(".reader-body p").length > 3 || document.querySelector(".reader-notice")`,
          "paywalled capture to finish",
          150_000,
        );
        const out = await page.evaluate<any>(`({
          paragraphs: document.querySelectorAll(".reader-body p").length,
          note: document.querySelector(".reader-note")?.textContent || "",
          notice: document.querySelector(".reader-notice .notice-title")?.textContent || "",
          body: document.querySelector(".reader-notice .notice-body")?.textContent || "",
        })`);
        console.log(`  [info] paywalled probe: ${JSON.stringify(out)}`);
        await shot(`14-latest-probe-paywalled-${theme}`);
        await key("Escape");
        await waitFor(`!document.querySelector(".reader")`, "reader to close");
      } else {
        console.log("  [info] paywalled probe: no un-archived NYT/FT/WSJ row right now");
      }
    }

    // 19-21 "Capture with my browser": Amber has only a subscription stub; this browser can read the page.
    if (!hasImportApi) {
      if (theme === "dark") {
        check(
          "Amber has the import API (POST /api/import) for 'Capture with my browser'",
          false,
          `answered ${importStatus}; run with --amber-dir <checkout with the import API>; the browser-capture flow was skipped`,
          true,
        );
      }
    } else if (seededStubs !== CAPTURE_STORIES.length) {
      check("Amber took the seeded subscription stubs", false, `${seededStubs} of ${CAPTURE_STORIES.length}`);
    } else {
      phase = `${theme}:browser-capture`;
      const story = CAPTURE_STORIES[theme === "dark" ? 0 : 1];
      const locked = CAPTURE_STORIES[2];
      const sso = CAPTURE_STORIES[3];
      const unreadable = CAPTURE_STORIES[4];
      /** Tabs this browser has open on the capture host: the background capture's page. */
      const captureTabs = () =>
        page.evaluate<Array<{ id: number; muted: boolean }>>(
          `chrome.tabs.query({}).then((ts) => ts.filter((t) => (t.url || t.pendingUrl || "").startsWith("http://${CAPTURE_HOST}")).map((t) => ({ id: t.id, muted: t.mutedInfo?.muted === true })))`,
        );
      /** Wait (up to ~6 s) for the capture's tab to exist and be muted; returns what it saw. */
      const awaitCaptureTab = async () => {
        let seen: Array<{ id: number; muted: boolean }> = [];
        for (let i = 0; i < 40; i++) {
          seen = await captureTabs();
          if (seen.length > 0 && seen.every((t) => t.muted)) break;
          await sleep(150);
        }
        return seen;
      };
      /** Close the Reader if it is open, open the row for `title` and wait for its stub notice. */
      const openStub = async (title: string) => {
        if (await page.evaluate<boolean>(`!!document.querySelector(".reader")`)) await closeReader();
        const id = await rowOf(title);
        if (!id || !(await click(`#${id}`))) return false;
        return waitFor(`document.querySelector(".reader-notice")`, "the stub notice", 15_000);
      };
      const captureBtn = `[...document.querySelectorAll(".reader .ghost-btn")].some((b) => b.textContent.trim() === "Capture with my browser")`;
      const actions = () =>
        page.evaluate<string[]>(`[...document.querySelectorAll(".reader-notice .notice-actions .ghost-btn")].map((b) => b.textContent.trim())`);
      const windowCount = () => page.evaluate<number>(`chrome.windows.getAll().then((w) => w.length)`);
      const rowOf = (title: string) =>
        rowId(`(r) => r.querySelector(".row-title").textContent === ${JSON.stringify(title)}`);
      const closeReader = async () => {
        await key("Escape");
        await waitFor(`!document.querySelector(".reader")`, "reader to close");
      };
      await filterToFixture();
      const imp0 = importPosts;
      const saves0 = savePosts;
      const windows0 = await windowCount();

      // The button is for failure states only: a readable article and the "Fetch full article" idle state have none.
      if (archivedFixture) {
        await click(".view-latest .row");
        await waitFor(`document.querySelectorAll(".reader-body p").length > 3`, "an archived story to read");
        const readableHasNone = !(await page.evaluate<boolean>(captureBtn));
        const rows = await page.evaluate<string[]>(`[...document.querySelectorAll(".view-latest .row-title")].map((e) => e.textContent)`);
        const target = rows.indexOf(story.title);
        let idleSeen = false;
        let idleHasNone = true;
        // j walks the list: nothing it passes may start a capture, and it lands on the stub's notice.
        for (let n = 0; n < target; n++) {
          await key("j");
          await sleep(350);
          if (await page.evaluate<boolean>(`!!document.querySelector(".reader-fetch.idle")`)) {
            idleSeen = true;
            idleHasNone = idleHasNone && !(await page.evaluate<boolean>(captureBtn));
          }
        }
        await waitFor(`document.querySelector(".reader-notice")`, "the stub's notice after walking with j", 15_000);
        check(
          'No "Capture with my browser" button on a readable article or on "Fetch full article"',
          readableHasNone && idleHasNone,
          `readable: ${readableHasNone ? "none" : "PRESENT"}; idle state ${idleSeen ? (idleHasNone ? "none" : "PRESENT") : "not met on this walk"}`,
        );
        check(
          "Walking to a stub with j shows the button but captures nothing",
          (await page.evaluate<boolean>(captureBtn)) && importPosts === imp0 && savePosts === saves0,
          `${importPosts - imp0} import request(s), ${savePosts - saves0} save request(s)`,
        );
        await closeReader();
      }

      // A click on the row: Amber has the page but only the subscription prompt. Three ways out.
      const storyRow = await rowOf(story.title);
      check("The subscriber story is in Latest", !!storyRow);
      if (storyRow) {
        await click(`#${storyRow}`);
        await waitFor(`document.querySelector(".reader-notice")`, "the stub notice", 15_000);
        const first = await page.evaluate<any>(`({
          title: document.querySelector(".reader-notice .notice-title")?.textContent || "",
          fetching: !!document.querySelector(".reader-fetch:not(.idle)"),
        })`);
        const acts = await actions();
        check(
          "A stub shows three ways out: Try capturing again, Capture with my browser, Open original",
          /No article text/.test(first.title) &&
            acts.join("|") === "Try capturing again|Capture with my browser|Open original",
          `"${first.title}" [${acts.join(", ")}]`,
        );
        check("Nothing was imported before the click", importPosts === imp0, `${importPosts - imp0} import request(s)`);
        await shot(`19-capture-stub-notice-${theme}`);

        // The click.
        await click(".reader-notice .ghost-btn", "Capture with my browser");
        const fetching = await waitFor(
          `/Capturing with your browser/.test(document.querySelector(".reader-fetch-title")?.textContent || "")`,
          "the browser-capture fetching state",
          10_000,
        );
        const stage = await text(".reader-fetch-stage");
        const windowsDuring = await windowCount();
        check(
          "The fetching state says the page is opening in the browser",
          fetching && /Opening the page in your browser|Sending it to Amber/.test(stage),
          stage.replace(/\s+/g, " ").trim(),
        );
        await shot(`19-capture-fetching-${theme}`);
        const duringTabs = await awaitCaptureTab();
        check(
          "The capture's background tab is muted",
          duringTabs.length > 0 && duringTabs.every((t) => t.muted),
          `${duringTabs.length} tab(s) on ${CAPTURE_HOST}, muted: ${duringTabs.map((t) => t.muted).join(",")}`,
        );
        const done = await waitFor(
          `document.querySelectorAll(".reader-body p").length > 3 || document.querySelector(".reader-notice")`,
          "the article or a failure after the browser capture",
          60_000,
        );
        const outcome = await page.evaluate<any>(`({
          paragraphs: document.querySelectorAll(".reader-body p").length,
          notice: document.querySelector(".reader-notice .notice-title")?.textContent || "",
          body: document.querySelector(".reader-body")?.textContent || "",
          buttons: [...document.querySelectorAll(".reader .ghost-btn, .reader .solid-btn")].length,
        })`);
        check(
          "The full text appears after Capture with my browser",
          done && outcome.paragraphs > 3 && outcome.body.includes(MEMBER_SENTENCE),
          outcome.notice || `${outcome.paragraphs} paragraphs`,
        );
        check("Exactly one import request after the click", importPosts === imp0 + 1, `${importPosts - imp0}`);
        const sent = importBodies[importBodies.length - 1];
        check(
          "The import carried the story address, raw HTML (scripts included) and JSON content type",
          !!sent &&
            sent.url === story.url() &&
            sent.html.includes("<article") &&
            sent.html.includes("<script") &&
            sent.html.includes(MEMBER_SENTENCE) &&
            /application\/json/i.test(sent.contentType),
          sent ? `${sent.html.length} chars, ${sent.contentType}, title "${(sent.title ?? "").slice(0, 40)}"` : "no body",
        );
        check(
          "The import carries the page's final address as final_url",
          !!sent && sent.final_url === story.url(),
          sent?.final_url ?? "missing",
        );
        // The fixture's own script puts a lone UTF-16 surrogate into the page; Amber rejects those as
        // invalid Unicode, so the extension must have replaced it before sending (and the import worked).
        const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
        check(
          "A page with a lone surrogate imports: it is sent as U+FFFD",
          !!sent && sent.html.includes("\uFFFD") && !lone.test(sent.html) && !/(?<!\\)\\ud[89ab][0-9a-f]{2}/i.test(sent.raw) && outcome.paragraphs > 3,
          sent ? `U+FFFD ${sent.html.includes("\uFFFD") ? "present" : "absent"}, lone surrogates ${lone.test(sent.html) ? "present" : "none"}` : "no body",
        );
        const hit = memberHits.get(story.path);
        check(
          "The page was loaded by this browser with its cookie, not anonymously",
          !!hit && hit.withCookie >= 1 && hit.without === 0,
          hit ? `${hit.withCookie} with the cookie, ${hit.without} without` : "no request seen",
        );
        check("A background window was used while capturing", windowsDuring > windows0, `${windows0} -> ${windowsDuring} windows`);
        await sleep(400);
        check("The background window is closed afterwards", (await windowCount()) === windows0, `${await windowCount()} windows`);
        check("The capture saved nothing through /api/save", savePosts === saves0, `${savePosts - saves0}`);
        await shot(`20-capture-success-${theme}`);

        await closeReader();
        const marked = await page.evaluate<boolean>(`!!document.getElementById(${JSON.stringify(storyRow)})?.querySelector(".row-amber")`);
        check('The captured story shows "In Amber" without a reload', marked);

        // Second visit, after a reload: it reads from Amber and imports nothing.
        await load();
        await latestReady();
        await filterToFixture();
        const again = await rowOf(story.title);
        if (again && (await click(`#${again}`))) {
          const ok = await waitFor(`document.querySelectorAll(".reader-body p").length > 3`, "the captured story from Amber", 20_000);
          await sleep(500);
          check(
            "A second visit reads from Amber and imports nothing",
            ok && importPosts === imp0 + 1 && savePosts === saves0,
            `${importPosts - imp0} import request(s) in total`,
          );
          await closeReader();
        } else {
          check("A second visit reads from Amber and imports nothing", false, "row not found");
        }
      }

      // A sign-in redirect to another site: the page is not the story, so nothing is read or sent.
      if (await openStub(sso.title)) {
        const before = importPosts;
        await click(".reader-notice .ghost-btn", "Capture with my browser");
        const refused = await waitFor(
          `/sent your browser to/.test(document.querySelector(".reader-notice .notice-title")?.textContent || "") && !document.querySelector(".reader-fetch")`,
          "the off-site refusal",
          60_000,
        );
        const t = await page.evaluate<any>(`({
          title: document.querySelector(".reader-notice .notice-title")?.textContent || "",
          body: document.querySelector(".reader-notice .notice-body")?.textContent || "",
        })`);
        const acts3 = await actions();
        check(
          "A redirect to another site is refused: names the host, says to sign in there, offers Open original, imports nothing",
          refused &&
            t.title.includes(FIXTURE_HOST) &&
            /Sign in there first, then try again/.test(t.body) &&
            acts3.includes("Open original") &&
            importPosts === before,
          `"${t.title}" / "${t.body}" [${acts3.join(", ")}], ${importPosts - before} import request(s)`,
        );
        check("The window is closed after an off-site refusal", (await windowCount()) === windows0, `${await windowCount()} windows`);
        await shot(`23-capture-off-site-${theme}`);
      } else {
        check("The sign-in redirect story shows its stub notice", false, "row not found");
      }

      // Closing the Reader mid-capture ends it: the window goes, nothing is sent.
      const lockedRow = await rowOf(locked.title);
      if (lockedRow && (await openStub(locked.title))) {
        const before = importPosts;
        await click(".reader-notice .ghost-btn", "Capture with my browser");
        await waitFor(`/Capturing with your browser/.test(document.querySelector(".reader-fetch-title")?.textContent || "")`, "fetching", 10_000);
        await sleep(1200); // the window is up and the page is loading (the fixture answers after a beat)
        await closeReader();
        await sleep(6000);
        check(
          "Closing the Reader mid-capture closes the background window and sends nothing",
          importPosts === before && (await windowCount()) === windows0,
          `${importPosts - before} import request(s), ${await windowCount()} window(s)`,
        );

        // The person closes the capture's own tab: it ends at once ("The page was closed"), not after a timeout.
        if (theme === "dark") {
          await openStub(locked.title);
          await click(".reader-notice .ghost-btn", "Capture with my browser");
          await waitFor(`document.querySelector(".reader-fetch")`, "fetching", 10_000);
          const open = await awaitCaptureTab();
          const t0 = Date.now();
          for (const tab of open) await page.evaluate(`chrome.tabs.remove(${tab.id})`);
          const closedShown = await waitFor(
            `/The page was closed/.test(document.querySelector(".reader-notice .notice-title")?.textContent || "")`,
            "the page-was-closed notice",
            10_000,
          );
          check(
            "Closing the capture's tab ends it at once with 'The page was closed' and sends nothing",
            open.length > 0 && closedShown && Date.now() - t0 < 8_000 && importPosts === before && (await windowCount()) === windows0,
            `${open.length} tab(s) closed, notice after ${Date.now() - t0} ms, ${importPosts - before} import request(s)`,
          );
        }

        // A story the browser cannot read either: still a subscription prompt, with a way to check the sign-in.
        await openStub(locked.title);
        const imp1 = importPosts;
        await click(".reader-notice .ghost-btn", "Capture with my browser");
        await waitFor(`document.querySelector(".reader-fetch")`, "fetching", 10_000);
        const stillStub = await waitFor(
          `/subscription prompt/.test(document.querySelector(".reader-notice .notice-title")?.textContent || "")`,
          "the still-paywalled notice",
          60_000,
        );
        const notice = await page.evaluate<any>(`({
          title: document.querySelector(".reader-notice .notice-title")?.textContent || "",
          body: document.querySelector(".reader-notice .notice-body")?.textContent || "",
        })`);
        const acts2 = await actions();
        check(
          "Still a paywall in the browser: asks if you are signed in, offers Open original",
          stillStub && /Are you signed in to example\.org/.test(notice.body) && acts2.includes("Open original"),
          `"${notice.title}" / "${notice.body.slice(0, 70)}" [${acts2.join(", ")}]`,
        );
        check("The locked attempt imported once", importPosts === imp1 + 1, `${importPosts - imp1}`);
        check("The window is closed after a failed attempt", (await windowCount()) === windows0, `${await windowCount()} windows`);
        await shot(`21-capture-still-paywalled-${theme}`);

        // Amber failures after a good page read (the import answer is stubbed; the page was still opened).
        if (theme === "dark") {
          await page.send("Fetch.enable", { patterns: [{ urlPattern: `${AMBER}/api/import*` }] });
          for (const [status, title, label, retryShown, stubBody] of [
            [404, /Update Amber/, "an Amber without the import API says to update it, with no retry", false, null],
            [413, /too large/, "a page that is too large says so, with no retry", false, null],
            [429, /Amber is busy/, "a busy Amber says so, and the button is the retry", true, null],
            [500, /Amber answered 500/, "an unexpected Amber status is named, not 'Amber isn't running'", true, null],
            [408, /upload to Amber took too long/, "a 408 says the upload took too long, with the retry", true, null],
            [400, /sent your browser to/, "a 400 'final_url is a different site' is the off-site message, naming the page's host", true, { detail: "final_url is a different site" }],
            [400, /private or local address/, "a 400 'final_url is a private or local address' is the private-address message, with no retry", false, { detail: "final_url is a private or local address" }],
          ] as const) {
            await openStub(locked.title);
            importStubStatus = status;
            importStubBody = stubBody;
            await click(".reader-notice .ghost-btn", "Capture with my browser");
            const shown = await waitFor(
              `${title}.test(document.querySelector(".reader-notice .notice-title")?.textContent || "") && !document.querySelector(".reader-fetch")`,
              label,
              60_000,
            );
            const t = await text(".reader-notice .notice-title");
            const acts4 = await actions();
            const hasRetry = acts4.includes("Capture with my browser");
            check(`After Capture with my browser, ${label}`, shown && hasRetry === retryShown, `${t} [${acts4.join(", ")}]`);
            importStubBody = null;
            if (status === 404) await shot(`22-capture-amber-needs-update-${theme}`);
          }
          // 409: Amber already has a usable copy of the story (here: an archived article's id). That is a
          // success: its text shows, the story is marked, no error, and no `force` is ever sent.
          if (archivedFixture) {
            await openStub(locked.title);
            const before409 = importPosts;
            importStubStatus = 409;
            importStubBody = { detail: "already archived", id: archivedFixture.id };
            await click(".reader-notice .ghost-btn", "Capture with my browser");
            await waitFor(`document.querySelector(".reader-fetch")`, "fetching", 10_000);
            const shown409 = await waitFor(
              `document.querySelectorAll(".reader-body p").length > 3 || document.querySelector(".reader-notice")`,
              "the 409 outcome",
              60_000,
            );
            const out409 = await page.evaluate<any>(`({
              paragraphs: document.querySelectorAll(".reader-body p").length,
              notice: document.querySelector(".reader-notice .notice-title")?.textContent || "",
              marked: !!document.getElementById(${JSON.stringify(lockedRow)})?.querySelector(".row-amber"),
            })`);
            const sent409 = importBodies[importBodies.length - 1];
            check(
              "A 409 'already archived' is a success: the existing copy's text shows, the story is marked, no error, no force sent",
              shown409 &&
                out409.paragraphs > 3 &&
                out409.notice === "" &&
                out409.marked &&
                importPosts === before409 + 1 &&
                !!sent409 &&
                !/"force"/.test(sent409.raw),
              `${out409.paragraphs} paragraphs, notice "${out409.notice}", marker ${out409.marked}, ${importPosts - before409} import request(s)`,
            );
            importStubStatus = 0;
            importStubBody = null;
          }
          importStubStatus = 0;
          await page.send("Fetch.disable");
        }
        await closeReader();
      } else {
        check("The locked story is in Latest", false, "row not found");
      }

      // Saved to Amber but the text read-back fails: the story is marked, and a retry only re-reads.
      if (theme === "dark") {
        await page.send("Fetch.enable", { patterns: [{ urlPattern: `${AMBER}/api/snapshots/*/text*` }] });
        const rowU = await rowOf(unreadable.title);
        if (rowU && (await openStub(unreadable.title))) {
          const before = importPosts;
          textStubStatus = 503;
          await click(".reader-notice .ghost-btn", "Capture with my browser");
          const shown = await waitFor(
            `/read it back/.test(document.querySelector(".reader-notice .notice-title")?.textContent || "") && !document.querySelector(".reader-fetch")`,
            "the saved-but-unreadable notice",
            60_000,
          );
          const acts5 = await actions();
          const marked2 = await page.evaluate<boolean>(`!!document.getElementById(${JSON.stringify(rowU)})?.querySelector(".row-amber")`);
          check(
            "Saved but unreadable: says so, marks the story In Amber, offers only Try again and Open original",
            shown && marked2 && acts5.join("|") === "Try again|Open original" && importPosts === before + 1,
            `[${acts5.join(", ")}], marker ${marked2}, ${importPosts - before} import request(s)`,
          );
          await shot(`24-capture-saved-unreadable-${theme}`);
          textStubStatus = 0;
          await click(".reader-notice .ghost-btn", "Try again");
          const read = await waitFor(`document.querySelectorAll(".reader-body p").length > 3`, "the re-read text", 20_000);
          check(
            "Try again after saved-but-unreadable only re-reads: the text shows and nothing is imported again",
            read && importPosts === before + 1,
            `${importPosts - before} import request(s) in total`,
          );
          await closeReader();
        } else {
          check("The unreadable-fixture story shows its stub notice", false, "row not found");
        }
        textStubStatus = 0;
        await page.send("Fetch.disable");
      }
      await click(".view-latest .chips .chip", "All");
      await sleep(150);
    }

    // 12 Failure path: Amber stopped, open a story it has not got ---------------
    phase = `${theme}:latest-amber-down`;
    await setStorage({ archiveUrl: DEAD });
    await load();
    await latestReady();
    const fixtureRow = await rowId(`(r) => /not in the archive yet/.test(r.querySelector(".row-title").textContent)`);
    if (fixtureRow && (await click(`#${fixtureRow}`))) {
      const shown = await waitFor(`document.querySelector(".reader-notice")`, "failure notice", 25_000);
      const notice = await page.evaluate<any>(`({
        title: document.querySelector(".reader-notice .notice-title")?.textContent || "",
        actions: [...document.querySelectorAll(".reader-notice .ghost-btn")].map((b) => b.textContent.trim()),
        summary: !!document.querySelector(".reader-deck"),
      })`);
      check(
        "Amber stopped: a calm message with Try again and Open original",
        shown && /isn.t running/i.test(notice.title) && notice.actions.includes("Try again") && notice.actions.includes("Open original"),
        `${notice.title} [${notice.actions.join(", ")}]`,
      );
      check("The feed summary stays on screen when the fetch fails", notice.summary);
      await shot(`12-latest-reader-amber-down-${theme}`);
      await key("Escape");
      await waitFor(`!document.querySelector(".reader")`, "reader to close");
    } else {
      check("Amber stopped: a calm message with Try again and Open original", false, "fixture row not found");
    }
    await setStorage({ archiveUrl: AMBER });
    await load();
  }

  for (const theme of ["dark", "light"] as const) {
    console.log(`--- ${theme} ---`);
    await setStorage({ archiveUrl: AMBER });
    phase = `${theme}:library`;
    await load();

    // Switch theme with the real toggle button (it persists the choice).
    const current = await page.evaluate<string>(`document.documentElement.dataset.theme`);
    if (current !== theme) {
      await click(`button[aria-label="Switch to ${theme} theme"]`);
      await waitFor(`document.documentElement.dataset.theme === ${JSON.stringify(theme)}`, `theme ${theme}`);
      await load();
    }
    check(`theme is ${theme}`, (await page.evaluate<string>(`document.documentElement.dataset.theme`)) === theme);

    // ---- Latest (the default view) -----------------------------------------------
    await latestFlow(theme);

    // 01 Library ------------------------------------------------------------
    phase = `${theme}:library`;
    await click(".tab", "Library");
    await libraryReady();
    const total = await rowCount();
    if (noApi) {
      const notice = await page.evaluate<string>(`document.querySelector(".notice-title")?.textContent || ""`);
      check("Library shows the 'no article API' notice", /no article API/i.test(notice), notice);
    } else {
      check("Library has rows", total > 0, `${total} rows`);
    }
    await shot(`01-library-${theme}`);

    if (!noApi && total > 0) {
      // 02 Source chip ------------------------------------------------------
      phase = `${theme}:chip`;
      const chip = await page.evaluate<string | null>(`(() => {
        const c = [...document.querySelectorAll(".view-library .chips .chip")].find((b) => !b.classList.contains("more") && !b.classList.contains("empty") && !/^All/.test(b.textContent || ""));
        return c ? c.firstChild.textContent.trim() : null;
      })()`);
      if (chip && (await click(".view-library .chips .chip", chip))) {
        await sleep(200);
        const sites = await page.evaluate<string[]>(
          `[...new Set([...document.querySelectorAll(".view-library .row .row-site")].map((e) => e.textContent))]`,
        );
        const n = await rowCount();
        check(
          `source chip "${chip}" filters the list`,
          n > 0 && n <= total && sites.length === 1 && sites[0] === chip,
          `${n} of ${total} rows`,
        );
        await shot(`02-library-source-chip-${theme}`);
        await click(".view-library .chips .chip", "All");
        await sleep(150);
      } else {
        check("a source chip exists to click", false, "no chip found");
      }

      // 03 Search -----------------------------------------------------------
      phase = `${theme}:search`;
      const word = await page.evaluate<string>(`(() => {
        const titles = [...document.querySelectorAll(".view-library .row-title")].map((e) => e.textContent || "");
        const t = titles[Math.min(2, titles.length - 1)] || "";
        const words = t.split(/[^\\p{L}\\p{N}]+/u).filter((w) => w.length >= 5);
        return (words.sort((a, b) => b.length - a.length)[0] || t.split(" ")[0] || "the");
      })()`);
      await key("/");
      await sleep(100);
      const focused = await page.evaluate<boolean>(`document.activeElement?.type === "search"`);
      check('"/" focuses the search box', focused);
      await page.send("Input.insertText", { text: word });
      await sleep(250);
      const found = await rowCount();
      check(`search "${word}" narrows the list`, found > 0 && found <= total, `${found} of ${total} rows`);
      await shot(`03-library-search-${theme}`);
      await key("Escape");
      await sleep(200);
      check("Esc clears the search", (await rowCount()) === total, `${await rowCount()} rows`, true);
      await key("Escape");

      // 04 Reader -------------------------------------------------------------
      phase = `${theme}:reader`;
      await click(".view-library .row");
      const read = await waitFor(`document.querySelectorAll(".reader-body p").length > 0`, "reader body");
      await sleep(500);
      const reader = await page.evaluate<any>(`(() => {
        const scroller = document.querySelector(".reader-scroll");
        const ps = [...document.querySelectorAll(".reader-body p")];
        const body = ps.find((p) => !p.classList.contains("reader-note")) || ps[0];
        const out = { paragraphs: ps.length, scrollTop: scroller ? scroller.scrollTop : -1, title: document.querySelector(".reader-title")?.textContent || "" };
        const content = document.querySelector(".shell-content");
        out.shellInert = !!content && content.inert === true;
        out.topbarInert = !!document.querySelector(".topbar")?.closest("[inert]");
        if (body) {
          const cs = getComputedStyle(body);
          const probe = document.createElement("span");
          probe.style.cssText = "position:absolute;visibility:hidden;width:1ch;height:1px";
          body.appendChild(probe);
          const ch = probe.getBoundingClientRect().width;
          probe.remove();
          out.fontSize = cs.fontSize;
          out.fontFamily = cs.fontFamily.split(",")[0].replace(/["']/g, "");
          out.measureCh = Math.round((body.getBoundingClientRect().width / ch) * 10) / 10;
          const rgb = (s) => (s.match(/[\\d.]+/g) || []).slice(0, 3).map(Number);
          const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
          let el = body, bg = "rgba(0, 0, 0, 0)";
          while (el && /rgba\\(.*,\\s*0\\)|transparent/.test(bg)) { bg = getComputedStyle(el).backgroundColor; el = el.parentElement; }
          const fg = rgb(cs.color), bgc = rgb(bg);
          const [hi, lo] = [lum(fg), lum(bgc)].sort((a, b) => b - a);
          out.contrast = Math.round(((hi + 0.05) / (lo + 0.05)) * 10) / 10;
          out.bg = bg;
          out.fg = cs.color;
          out.accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim();
        }
        return out;
      })()`);
      check("Reader opened on the newest article", read && reader.title.length > 0, reader.title.slice(0, 70));
      check("Reader body has more than 3 paragraphs", reader.paragraphs > 3, `${reader.paragraphs} paragraphs`);
      check("Reader starts scrolled to the top", reader.scrollTop === 0, `scrollTop ${reader.scrollTop}`);
      check(
        "Top bar is inert while the Reader is open",
        reader.shellInert && reader.topbarInert,
        `.shell-content inert=${reader.shellInert}`,
      );
      console.log(
        `  [info] reader text: ${reader.fontSize} ${reader.fontFamily}, measure ${reader.measureCh}ch, ` +
          `contrast ${reader.contrast}:1, bg ${reader.bg}, accent ${reader.accent}`,
      );
      check("Reader font size is about 20px (18-22 accepted)", Math.abs(parseFloat(reader.fontSize) - 20) <= 2, reader.fontSize, true);
      check("Reader measure is about 62-70ch (60-72 accepted)", reader.measureCh >= 60 && reader.measureCh <= 72, `${reader.measureCh}ch`, true);
      check("Reader text contrast is at least 7:1", reader.contrast >= 7, `${reader.contrast}:1`, true);
      await shot(`04-reader-${theme}`);
      await key("Escape");
      await waitFor(`!document.querySelector(".reader")`, "reader to close");
      const focusBack = await page.evaluate<boolean>(`!!document.activeElement?.closest?.(".row")`);
      check("Closing the Reader returns focus to its row", focusBack, undefined, true);

      // Enter opens the row that has focus (Tab moved it), not the cursor's row.
      {
        phase = `${theme}:library-enter`;
        const titles = await page.evaluate<string[]>(`[...document.querySelectorAll(".view-library .row-title")].map((e) => e.textContent)`);
        await page.evaluate(`document.querySelector(".view-library .row")?.focus()`);
        await key("Tab");
        const second = await page.evaluate<boolean>(`document.activeElement === document.querySelectorAll(".view-library .row")[1]`);
        if (!second) await page.evaluate(`document.querySelectorAll(".view-library .row")[1]?.focus()`);
        await key("Enter");
        await waitFor(`document.querySelector(".reader .reader-title")`, "the Reader from Enter on a focused library row", 10_000);
        const got = await page.evaluate<any>(`({
          title: document.querySelector(".reader-title")?.textContent || "",
          pos: document.querySelector(".reader-bar .bar-pos")?.textContent.trim() || "",
        })`);
        check(
          "Library: Enter opens the focused row, not the cursor row",
          titles.length > 1 && got.title === titles[1] && /^2 of /.test(got.pos),
          `${got.pos}: "${got.title.slice(0, 50)}"`,
        );
        await key("Escape");
        await waitFor(`!document.querySelector(".reader")`, "reader to close");
      }
    }

    // 05 Settings -----------------------------------------------------------
    phase = `${theme}:settings`;
    await click(".topbar button", "Settings");
    await waitFor(`document.querySelector(".modal")`, "settings modal");
    await waitFor(`document.querySelector("#set-archive") && !document.querySelector("#set-archive").disabled`, "archive field");
    const modal = await page.evaluate<any>(`(() => {
      const m = document.querySelector(".modal"), body = document.querySelector(".modal-body");
      const mr = m.getBoundingClientRect();
      const wide = [...m.querySelectorAll("*")].filter((e) => e.getBoundingClientRect().right > mr.right + 1).map((e) => e.className || e.tagName).slice(0, 3);
      return { modalOver: m.scrollWidth - m.clientWidth, bodyOver: body.scrollWidth - body.clientWidth, wide, url: document.querySelector("#set-archive").value };
    })()`);
    check(
      "Settings modal has no horizontal overflow",
      modal.modalOver <= 0 && modal.bodyOver <= 0 && modal.wide.length === 0,
      `modal +${modal.modalOver}px, body +${modal.bodyOver}px${modal.wide.length ? `, wide: ${modal.wide}` : ""}`,
    );
    check("Settings shows the check instance address", modal.url === AMBER, modal.url);
    await shot(`05-settings-${theme}`);
    if (theme === "dark") {
      // Adding a feed on this computer or the local network is refused with a plain explanation,
      // before anything is requested.
      phase = `${theme}:settings-private-feed`;
      const hitsBefore = hitsTo("127.0.0.1");
      await click('input[aria-label="Feed address to add"]');
      await page.send("Input.insertText", { text: PRIVATE_FEED });
      await sleep(150);
      await click(".src-add button", "Add");
      await waitFor(`document.querySelector(".src-add + .set-test .set-status.error")`, "the private-address refusal", 10_000);
      const refusal = await text(".src-add + .set-test .set-status");
      check(
        "Settings refuses a feed on a private address, with an explanation, without requesting it",
        /local network/i.test(refusal) && hitsTo("127.0.0.1") === hitsBefore,
        refusal.slice(0, 110),
      );
      await shot(`17-settings-private-feed-refused-${theme}`);
    }
    await key("Escape");
    await waitFor(`!document.querySelector(".modal")`, "settings to close");

    // 06 Today, fresh profile ---------------------------------------------------
    phase = `${theme}:today`;
    await click(".tab", "Today");
    const gate = await waitFor(
      `!/Connect your Anthropic API key/i.test(document.body.innerText) && (!!document.querySelector(".today-frame, .gate") && /Today|No Today page yet|Amber needs a password|Couldn't reach Amber/i.test(document.body.innerText))`,
      "Today from the archive",
      15000,
    );
    check("Today loads from the archive and does not ask for an API key", gate);
    await shot(`06-today-empty-${theme}`);
    await click(".tab", "Library");

    // 07 Amber down ---------------------------------------------------------------
    phase = `${theme}:amber-down`;
    await setStorage({ archiveUrl: DEAD });
    await load();
    await click(".tab", "Library");
    const down = await waitFor(
      `/Couldn't reach your Amber library/i.test(document.querySelector(".view-library .notice-title")?.textContent || "")`,
      "'Couldn't reach your Amber library' notice",
      20_000,
    );
    check("Library shows 'Couldn't reach your Amber library' when the archive is unreachable", down, DEAD);
    await shot(`07-amber-down-${theme}`);

    // Back to dark/light switch: reset the address for the next pass.
    await setStorage({ archiveUrl: AMBER });
    phase = `${theme}:done`;
  }

  // homepage:open-url: a model-built page asks to open an address ----------------
  // A stored homepage whose one big button posts three messages: a javascript: URL, the
  // check Amber's own loopback address, and a real address. Only the last may open the
  // Reader, and nothing may be saved until "Fetch full article" is pressed.
  if (!flag("no-today-frame")) {
    phase = "open-url";
    console.log("--- homepage:open-url ---");
    const code = `import React from "react";
export default function App() {
  const send = (url) => window.parent.postMessage({ type: "homepage:open-url", url }, "*");
  return <button style={{ position: "fixed", inset: 0, width: "100%", fontSize: 28 }} onClick={() => {
    send("javascript:alert(1)");
    send(${JSON.stringify(AMBER + "/")});
    send(${JSON.stringify(FIXTURE_NOT_SAVED + "-it%27s")});
  }}>open</button>;
}`;
    await setStorage({
      archiveUrl: AMBER,
      apiKey: "sk-ant-verify-newtab-not-a-real-key",
      autoRebuild: false,
      homepageData: { code, timestamp: new Date().toISOString() },
    });
    await load();
    await click(".tab", "Today");
    const frameUp = await waitFor(`document.querySelector(".today-frame iframe")`, "Today iframe", 20_000);
    check("Today renders the stored homepage in a frame", frameUp);
    if (frameUp) {
      await sleep(8000); // the preview bundler needs a moment before the button exists
      const snaps = snapshotCount();
      const box = await page.evaluate<{ x: number; y: number } | null>(`(() => {
        const r = document.querySelector(".today-frame iframe")?.getBoundingClientRect();
        return r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
      })()`);
      const firstClickAt = Date.now();
      if (box) {
        for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
          await page.send("Input.dispatchMouseEvent", {
            type,
            x: box.x,
            y: box.y,
            button: type === "mouseMoved" ? "none" : "left",
            clickCount: type === "mouseMoved" ? 0 : 1,
          });
        }
      }
      const opened = await waitFor(`document.querySelector(".reader .reader-title")`, "the Reader from homepage:open-url", 15_000);
      check("homepage:open-url opens the Reader on the address", opened);
      if (opened) {
        // Esc, then the same click again within the 2 s repeat window: closing the Reader makes it a new request.
        await key("Escape");
        await waitFor(`!document.querySelector(".reader")`, "reader to close");
        // The page allows 3 requests per second (one click sent 3), so wait that out, but stay under 2 s.
        await sleep(Math.max(0, 1150 - (Date.now() - firstClickAt)));
        if (box) {
          for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
            await page.send("Input.dispatchMouseEvent", {
              type,
              x: box.x,
              y: box.y,
              button: type === "mouseMoved" ? "none" : "left",
              clickCount: type === "mouseMoved" ? 0 : 1,
            });
          }
        }
        const secondClickAt = Date.now();
        const again = await waitFor(`document.querySelector(".reader .reader-title")`, "the Reader after Esc and a second click", 8000);
        check(
          "Esc then clicking the story again reopens the Reader (no repeat suppression after closing)",
          again,
          `${secondClickAt - firstClickAt} ms after the first click`,
          !again && secondClickAt - firstClickAt >= 2000,
        );
      }
      if (opened) {
        const state = await page.evaluate<any>(`({
          title: document.querySelector(".reader-title")?.textContent || "",
          button: !!document.querySelector(".reader-fetch.idle .solid-btn"),
          fetching: !!document.querySelector(".reader-fetch:not(.idle)"),
          back: document.querySelector(".reader-bar .back-btn")?.textContent.trim(),
          href: location.href,
        })`);
        check("The host stands in for the title, and nothing was fetched on its own", state.title === "example.com" && !state.fetching, `title "${state.title}"`);
        check('The Reader waits for "Fetch full article"', state.button);
        check("A javascript: or loopback address never opened anything", state.title === "example.com", state.title);
        const original = await page.evaluate<string>(`document.querySelector(".reader-links a")?.getAttribute("href") || ""`);
        check("An encoded apostrophe (%27) reaches the Reader as an apostrophe", original.endsWith("it's"), original);
        check("The new tab was not navigated away", state.href.startsWith("chrome-extension://"), state.href);
        check("Nothing was saved to Amber by the message", snapshotCount() === snaps, `${snaps} -> ${snapshotCount()}`);
        await shot("13-today-open-url-reader");
        await key("Escape");
        await waitFor(`!document.querySelector(".reader")`, "reader to close");
      }

      // Settings: a rebuild is only offered when what the model reads changed, and Save never starts one.
      phase = "settings-rebuild";
      const footer = () =>
        page.evaluate<string[]>(`[...document.querySelectorAll(".modal-foot button")].map((b) => b.textContent.trim())`);
      await click(".topbar button", "Settings");
      await waitFor(`document.querySelector(".modal")`, "settings modal");
      await waitFor(`document.querySelector("#set-archive") && !document.querySelector("#set-archive").disabled`, "archive field");
      const unchanged = await footer();
      check("Settings offers only Save when nothing the model reads changed", unchanged.join("|") === "Cancel|Save", unchanged.join(" | "));
      await click("#set-prompt");
      await page.send("Input.insertText", { text: "Lead with the economy. " });
      await sleep(200);
      const edited = await footer();
      check(
        'Editing the instructions offers "Save" and "Save & rebuild"',
        edited.join("|") === "Cancel|Save|Save & rebuild",
        edited.join(" | "),
      );
      await shot("15-settings-save-and-rebuild");
      await click(".modal-foot button", "Save");
      await waitFor(`!document.querySelector(".modal")`, "settings to close");
      await sleep(1500);
      const building = await page.evaluate<boolean>(
        `/Building/.test(document.querySelector(".topbar")?.textContent || "") || !!document.querySelector(".build")`,
      );
      check("Plain Save did not start a build", !building);
      await click(".topbar button", "Settings");
      await waitFor(`document.querySelector(".modal")`, "settings modal");
      await click("#set-prompt");
      await key("Escape");
      await waitFor(`!document.querySelector(".modal")`, "settings to close");
      await page.evaluate(`chrome.storage.local.remove("systemPrompt")`);

      // Sharing the sources list with the phone through Amber: stamp, adoption on open, 409, blocked
      // publishers left out, and only to local / private / tailnet hosts.
      phase = "settings-sync";
      {
        const jsonHeaders = { "content-type": "application/json" };
        const probe = await fetch(`${AMBER}/api/sources`).catch(() => null);
        const probeBody: any = probe ? await probe.json().catch(() => ({})) : {};
        const supported = !!probe && (probe.status === 200 || (probe.status === 404 && /no sources/i.test(String(probeBody.detail))));
        if (!supported) {
          console.log("  (this Amber has no /api/sources: the phone-sync checks are skipped)");
        } else {
          const putAmber = async (sources: any[]) => {
            const r = await fetch(`${AMBER}/api/sources`, { method: "PUT", headers: jsonHeaders, body: JSON.stringify({ sources }) });
            return (await r.json()) as { updated_at: string };
          };
          const amberNow = async () => (await (await fetch(`${AMBER}/api/sources`)).json()) as { sources: any[]; updated_at: string };
          const names = (list: any[]) => list.map((x) => x.name);
          const store = (keys: string[]) => page.evaluate<any>(`chrome.storage.local.get(${JSON.stringify(keys)})`);
          const before = await store(["sources", "blockedSites", "archiveUrl"]);
          const base: any[] = before.sources ?? [];
          const BLOCKED_HOST = "blocked.verify-sync.example";
          const phoneEdit = { id: "verify-phone-edit", name: "Verify Phone Edit", feedUrls: ["https://example.org/feed.xml"], enabled: false };
          const blockedSource = { id: "verify-blocked", name: "Verify Blocked", feedUrls: [`https://${BLOCKED_HOST}/feed.xml`], enabled: false };
          const openSettings = async () => {
            await click(".topbar button", "Settings");
            await waitFor(`document.querySelector(".modal")`, "settings modal");
            await waitFor(`document.querySelector("#set-archive") && !document.querySelector("#set-archive").disabled`, "archive field");
          };
          const closeSettings = async () => {
            await waitFor(`!document.querySelector(".modal")`, "settings to close");
            await sleep(300);
          };
          const listText = () => page.evaluate<string>(`document.querySelector(".modal .src-list")?.innerText || ""`);

          // 1. the phone wrote since this device last looked: Settings adopts its list into the draft
          await page.evaluate(`chrome.storage.local.remove("sourcesSyncStamp")`);
          await setStorage({ sources: base });
          const firstStamp = (await putAmber([...base, phoneEdit])).updated_at;
          await load();
          await openSettings();
          const adopted = await waitFor(`/Verify Phone Edit/.test(document.querySelector(".modal .src-list")?.innerText || "")`, "the phone's list in the draft", 8000);
          check("Settings adopts a list the phone changed, into the draft", adopted);
          const adoptedNote = await text(".modal .src-add + .set-test .set-status");
          check('...and says "Updated from your phone"', /Updated from your phone/.test(adoptedNote), adoptedNote.slice(0, 80));
          await shot("25-settings-updated-from-phone");
          await key("Escape");
          await closeSettings();
          const afterCancel = await store(["sources", "sourcesSyncStamp"]);
          check(
            "Cancel leaves the stored list and stamp as they were",
            !names(afterCancel.sources ?? []).includes("Verify Phone Edit") && afterCancel.sourcesSyncStamp === undefined,
            `stamp ${afterCancel.sourcesSyncStamp}`,
          );

          // 2. Save keeps it, conditional on the stamp that was adopted; the stamp is remembered
          await openSettings();
          await waitFor(`/Verify Phone Edit/.test(document.querySelector(".modal .src-list")?.innerText || "")`, "the phone's list again", 8000);
          await click(".modal-foot button", "Save");
          await closeSettings();
          await sleep(1200);
          const afterSave = await store(["sources", "sourcesSyncStamp"]);
          const held = await amberNow();
          check("Save keeps the adopted list", names(afterSave.sources ?? []).includes("Verify Phone Edit"));
          check(
            "the push after Save succeeded and its stamp is remembered",
            typeof afterSave.sourcesSyncStamp === "string" && afterSave.sourcesSyncStamp === held.updated_at && held.updated_at >= firstStamp,
            `${afterSave.sourcesSyncStamp} vs ${held.updated_at}`,
          );

          // 3. a source whose publisher is on the blocked list never goes to the phone
          await setStorage({ sources: [...(afterSave.sources ?? []), blockedSource], blockedSites: [BLOCKED_HOST] });
          await load();
          await openSettings();
          await sleep(800); // the open-time read finds nothing newer
          await click(".src-row .switch");
          await sleep(150);
          await click(".modal-foot button", "Save");
          await closeSettings();
          await sleep(1200);
          const withBlocked = await store(["sources"]);
          const sharedNow = await amberNow();
          check("the blocked publisher stays in this device's list", names(withBlocked.sources ?? []).includes("Verify Blocked"));
          check(
            "...but Amber (so the phone) never receives it",
            !names(sharedNow.sources).includes("Verify Blocked") && sharedNow.sources.length === (withBlocked.sources ?? []).length - 1,
            `${sharedNow.sources.length} shared vs ${(withBlocked.sources ?? []).length} local`,
          );

          // 4. someone else wrote between opening Settings and Save: 409, their list is adopted, one note, no loop
          await setStorage({ sources: sharedNow.sources, blockedSites: before.blockedSites ?? [] });
          await load();
          await openSettings();
          await sleep(800);
          await sleep(1200);
          const phoneEdit2 = { ...phoneEdit, id: "verify-phone-edit-2", name: "Verify Phone Edit Two" };
          const theirs = await putAmber([...sharedNow.sources, phoneEdit2]);
          await click(".src-row .switch");
          await sleep(150);
          await click(".modal-foot button", "Save");
          await closeSettings();
          const noted = await waitFor(`/Updated from your phone/.test(document.querySelector(".sync-note")?.textContent || "")`, "the sync note", 8000);
          check('a stale Save is answered by a note: "Updated from your phone"', noted);
          await shot("26-sync-note-after-409");
          await sleep(800);
          const afterConflict = await store(["sources", "sourcesSyncStamp"]);
          const heldAfter = await amberNow();
          check(
            "the newer list was adopted into storage, with its stamp",
            names(afterConflict.sources ?? []).includes("Verify Phone Edit Two") && afterConflict.sourcesSyncStamp === theirs.updated_at,
            `stamp ${afterConflict.sourcesSyncStamp} vs ${theirs.updated_at}`,
          );
          check("Amber still holds the other device's write (nothing was overwritten, no retry)", heldAfter.updated_at === theirs.updated_at);

          // 5. only to local, private-network or tailnet hosts
          const sourcesHits = () => putsTo(FIXTURE_HOST, "/api/sources");
          const shareHits = () => putsTo(SHARE_HOST, "/api/sources");
          const editAndSave = async () => {
            await load();
            await openSettings();
            await sleep(600);
            await click(".src-row .switch");
            await sleep(150);
            await click(".modal-foot button", "Save");
            await closeSettings();
            await sleep(1200);
          };
          const hitsBefore = { public: sourcesHits(), share: shareHits() };
          await setStorage({ archiveUrl: `http://${FIXTURE_HOST}:${fixtureServer!.port}` });
          await editAndSave();
          check(
            "a public archive address is never sent the sources list",
            sourcesHits() - hitsBefore.public === 0,
            `${sourcesHits() - hitsBefore.public} PUT(s) to ${FIXTURE_HOST}`,
          );
          await setStorage({ archiveUrl: `http://${SHARE_HOST}:${fixtureServer!.port}` });
          await editAndSave();
          check(
            "a *.ts.net archive address is (positive control)",
            shareHits() - hitsBefore.share === 1,
            `${shareHits() - hitsBefore.share} PUT(s) to ${SHARE_HOST}`,
          );

          // put everything back
          await setStorage({ sources: base, archiveUrl: before.archiveUrl ?? AMBER });
          await page.evaluate(`chrome.storage.local.remove(["sourcesSyncStamp"${before.blockedSites ? "" : ', "blockedSites"'}])`);
          if (before.blockedSites) await setStorage({ blockedSites: before.blockedSites });
          await load();
        }
      }

      // open-article obeys the same gate: visible Today tab, no Reader open, from the frame only.
      if (archivedFixture) {
        phase = "open-article";
        const articleCode = `import React from "react";
export default function App() {
  return <button style={{ position: "fixed", inset: 0, width: "100%", fontSize: 28 }} onClick={() => {
    window.parent.postMessage({ type: "homepage:open-article", id: ${JSON.stringify(archivedFixture.id)} }, "*");
  }}>open</button>;
}`;
        await publishToday(articleCode);
        await load();
        await click(".tab", "Today");
        const up = await waitFor(`document.querySelector(".today-frame iframe")`, "Today iframe", 20_000);
        if (up) {
          await sleep(8000);
          const where = await page.evaluate<{ x: number; y: number } | null>(`(() => {
            const r = document.querySelector(".today-frame iframe")?.getBoundingClientRect();
            return r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
          })()`);
          if (where) {
            for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
              await page.send("Input.dispatchMouseEvent", {
                type,
                x: where.x,
                y: where.y,
                button: type === "mouseMoved" ? "none" : "left",
                clickCount: type === "mouseMoved" ? 0 : 1,
              });
            }
          }
          const read = await waitFor(`document.querySelectorAll(".reader-body p").length > 3`, "archived story from the homepage", 15_000);
          check("homepage:open-article from the visible Today frame opens the archived story", read);
        }
      }

      // An address the model-built page asked to open is shown whole above "Capture with my browser",
      // so the person can see what the button will open.
      if (hasImportApi && seededStubs === CAPTURE_STORIES.length) {
        phase = "open-url-address";
        const lockedUrl = CAPTURE_STORIES[2].url();
        const addressCode = `import React from "react";
export default function App() {
  return <button style={{ position: "fixed", inset: 0, width: "100%", fontSize: 28 }} onClick={() => {
    window.parent.postMessage({ type: "homepage:open-url", url: ${JSON.stringify(lockedUrl)} }, "*");
  }}>open</button>;
}`;
        await publishToday(addressCode);
        await load();
        await click(".tab", "Today");
        const addrFrame = await waitFor(`document.querySelector(".today-frame iframe")`, "Today iframe", 20_000);
        if (addrFrame) {
          await sleep(8000);
          const at = await page.evaluate<{ x: number; y: number } | null>(`(() => {
            const r = document.querySelector(".today-frame iframe")?.getBoundingClientRect();
            return r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
          })()`);
          if (at) {
            for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
              await page.send("Input.dispatchMouseEvent", {
                type,
                x: at.x,
                y: at.y,
                button: type === "mouseMoved" ? "none" : "left",
                clickCount: type === "mouseMoved" ? 0 : 1,
              });
            }
          }
          const noticeUp = await waitFor(`document.querySelector(".reader-notice")`, "the stub notice for the Today address", 15_000);
          const addr = await text(".notice-address-url");
          const btns = await page.evaluate<string[]>(`[...document.querySelectorAll(".reader-notice .ghost-btn")].map((b) => b.textContent.trim())`);
          check(
            "A story opened from the Today page shows its full address above Capture with my browser",
            noticeUp && addr === lockedUrl && btns.includes("Capture with my browser"),
            `"${addr.slice(0, 80)}" [${btns.join(", ")}]`,
          );
          await shot("25-today-open-url-address");
          await key("Escape");
          await waitFor(`!document.querySelector(".reader")`, "reader to close");
        }
      }
    }
    await page.evaluate(`chrome.storage.local.remove(["apiKey", "homepageData", "autoRebuild"])`);
  }

  // Console errors ---------------------------------------------------------------
  console.log("--- console ---");
  const noise = /Failed to load resource|ERR_CONNECTION|Failed to fetch|NetworkError|net::/i;
  const expected = (e: { phase: string; text: string }) =>
    (/status of 503/.test(e.text) && /latest/.test(e.phase)) || // the fixture "flaky" feed, on purpose
    (/status of 400/.test(e.text) && /save-invariant/.test(e.phase)) || // Amber refusing the uncapturable address
    (/status of (400|404|408|409|413|429|500|503)/.test(e.text) && /browser-capture/.test(e.phase)) || // the stubbed import answers, on purpose
    (noise.test(e.text) && (e.phase.endsWith("amber-down") || e.phase.endsWith("latest-probe") || noApi));
  const unexpected = consoleErrors.filter((e) => !expected(e));
  check(
    "No console errors from the extension page",
    unexpected.length === 0,
    unexpected.length
      ? unexpected
          .slice(0, 3)
          .map((e) => `[${e.phase}] ${e.text.slice(0, 140)}`)
          .join(" | ")
      : `${consoleErrors.length - unexpected.length} expected network error(s) ignored`,
  );

  page.close();
  browser.close();
}

let crashed = false;
try {
  await main();
} catch (err) {
  crashed = true;
  console.error(`\nFAILED during "${phase}": ${err instanceof Error ? err.stack ?? err.message : err}`);
} finally {
  killEverything();
  await sleep(500);
  if (profileDir) rmSync(profileDir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

const hardFails = results.filter((r) => !r.ok && !r.soft);
const warns = results.filter((r) => !r.ok && r.soft);
console.log(`\nScreenshots (${shots.length}) in ${OUT}`);
for (const f of shots) console.log(`  ${f}`);
console.log(
  `\n${results.filter((r) => r.ok).length} passed, ${hardFails.length} failed, ${warns.length} warnings` +
    (crashed ? ", run aborted early" : "") +
    (noApi ? "  (Amber had no JSON API: reader/search/chip checks skipped)" : ""),
);
for (const r of hardFails) console.log(`  FAILED: ${r.label}${r.detail ? ` - ${r.detail}` : ""}`);
process.exit(crashed || hardFails.length ? 1 : 0);
