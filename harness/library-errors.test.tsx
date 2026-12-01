import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createArchiveBridge } from "../apps/extension/lib/archive";
import { Library } from "../apps/extension/entrypoints/newtab/components/Library";
import {
  classifyArchiveError,
  libraryErrorCopy,
  loadArchiveList,
  useArchiveList,
  type ArchiveListState,
} from "../apps/extension/entrypoints/newtab/useArchiveList";
import { useSettingsClose } from "../apps/extension/entrypoints/newtab/useSettingsClose";

function installDom() {
  const win = new Window({ url: "http://127.0.0.1/" });
  const target = globalThis as unknown as Record<string, unknown>;
  target.window = win;
  target.document = win.document;
  target.HTMLElement = win.HTMLElement;
  target.Element = win.Element;
  target.Node = win.Node;
  target.navigator = win.navigator;
  target.DocumentFragment = win.DocumentFragment;
  target.MutationObserver = win.MutationObserver;
  target.getComputedStyle = win.getComputedStyle.bind(win);
  target.IS_REACT_ACT_ENVIRONMENT = true;
}

async function renderLibrary(state: ArchiveListState): Promise<string> {
  installDom();
  const host = document.createElement("div");
  document.body.appendChild(host);
  let root!: Root;
  await act(async () => {
    root = createRoot(host);
    root.render(
      <Library
        state={state}
        archiveUrl="https://dell-plx-reader.tailf9612a.ts.net"
        onReload={() => {}}
        onOpen={() => {}}
        cursorId={null}
        onCursor={() => {}}
        keysActive={false}
        onOpenSettings={() => {}}
      /> as ReactNode,
    );
  });
  const text = host.textContent ?? "";
  act(() => root.unmount());
  return text;
}

function listen(handler: (path: string) => { status: number; body: string }): Promise<{ url: string; hits: string[]; close: () => Promise<void> }> {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0];
    hits.push(`${req.method} ${path}`);
    const answer = handler(path);
    res.writeHead(answer.status, { "content-type": answer.status === 200 ? "application/json" : "text/plain" });
    res.end(answer.body);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        hits,
        close: () => new Promise((done, reject) => server.close((err) => (err ? reject(err) : done()))),
      });
    });
  });
}

const SNAPSHOT = {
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
      published_at: null,
      created_at: "2026-11-29T12:00:00Z",
      word_count: 800,
      paywalled: false,
    },
  ],
};

test("a 404 on /api/sources is not the library, and /api/snapshots still loads", async () => {
  const amber = await listen((path) => {
    if (path === "/api/sources") return { status: 404, body: JSON.stringify({ detail: "Not Found" }) };
    if (path === "/api/snapshots") return { status: 200, body: JSON.stringify(SNAPSHOT) };
    return { status: 404, body: "no" };
  });
  try {
    const sources = await fetch(`${amber.url}/api/sources`);
    expect(sources.status).toBe(404);
    const list = await createArchiveBridge(amber.url).listArticles({ sinceDays: 90, limit: 20 });
    expect(list.articles.map((article) => article.title)).toEqual(["Markets shift"]);
    expect(amber.hits.filter((hit) => hit.startsWith("GET /api/snapshots"))).toHaveLength(1);
    const text = await renderLibrary({
      status: "ready",
      articles: list.articles,
      sources: list.sources,
      totalUsable: list.totalUsable,
    });
    console.log("LIBRARY sources 404 + snapshots 200 →", list.articles.length, "article(s);", text.includes("Markets shift"));
    expect(text).toContain("Markets shift");
    expect(text).not.toMatch(/isn't reachable|isn't running|launchd/i);
  } finally {
    await amber.close();
  }
});

test("network failure, 401 and 404 are different notices", async () => {
  let caught: unknown;
  try {
    await createArchiveBridge("http://127.0.0.1:1").listArticles({ sinceDays: 90, limit: 1 });
  } catch (err) {
    caught = err;
  }
  const down = classifyArchiveError(caught);
  expect(down.kind).toBe("down");
  const downText = await renderLibrary({ status: "error", ...down });
  console.log("LIBRARY network →", downText.replace(/\s+/g, " ").slice(0, 200));
  expect(downText).toContain("Couldn't reach your Amber library.");
  expect(downText).toContain("Retry");
  expect(downText).not.toMatch(/launchd|isn't running/i);

  const denied = await listen(() => ({ status: 401, body: "Authentication required." }));
  try {
    await createArchiveBridge(denied.url).listArticles({ sinceDays: 90, limit: 1 });
    throw new Error("expected 401");
  } catch (err) {
    const kind = classifyArchiveError(err);
    expect(kind.kind).toBe("unauthorized");
    const text = await renderLibrary({ status: "error", ...kind });
    console.log("LIBRARY 401 →", text.replace(/\s+/g, " ").slice(0, 180));
    expect(text).toContain("Amber needs a password.");
    expect(text).not.toMatch(/sign in|login/i);
    expect(text).not.toMatch(/isn't reachable|isn't running|launchd/i);
  } finally {
    await denied.close();
  }

  const missing = await listen((path) =>
    path === "/api/sources" ? { status: 404, body: "missing sources" } : { status: 404, body: "Not Found" },
  );
  try {
    await createArchiveBridge(missing.url).listArticles({ sinceDays: 90, limit: 1 });
    throw new Error("expected 404");
  } catch (err) {
    const kind = classifyArchiveError(err);
    expect(kind.kind).toBe("no-api");
    const text = await renderLibrary({ status: "error", ...kind });
    console.log("LIBRARY snapshots 404 →", text.replace(/\s+/g, " ").slice(0, 200));
    expect(text).toContain("doesn't support the library");
    expect(text).not.toMatch(/isn't reachable|isn't running|launchd/i);
    expect(missing.hits.some((hit) => hit.startsWith("GET /api/snapshots"))).toBe(true);
  } finally {
    await missing.close();
  }

  const other = classifyArchiveError(new Error("archive responded 500 for http://amber/api/snapshots"));
  expect(other.kind).toBe("other");
  const otherText = await renderLibrary({ status: "error", ...other });
  expect(otherText).toContain("Amber answered with an error (500).");
  expect(otherText).not.toMatch(/isn't reachable|launchd/i);

  expect(libraryErrorCopy("unauthorized", true).action).toBe("Sign in");
  expect(libraryErrorCopy("unauthorized", false).action).toBe("Open settings");
});

test("a snapshots fetch that never gets a status is retried, and an HTTP status is not", async () => {
  const noSleep = async () => {};
  let mode: "drop-once" | "deny" | "drop" = "drop-once";
  let hits = 0;
  const server = createServer((req, res) => {
    hits++;
    const drop = mode === "drop" || (mode === "drop-once" && hits === 1);
    if (drop) {
      req.socket.destroy();
      return;
    }
    if (mode === "deny") {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end("Authentication required.");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(SNAPSHOT));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}`;
  try {
    const list = await loadArchiveList(url, { sleep: noSleep });
    expect(list.articles.map((article) => article.title)).toEqual(["Markets shift"]);
    expect(hits).toBe(2);
    console.log("LIBRARY retry: first snapshots connection dropped, second returned the article");

    mode = "deny";
    hits = 0;
    let denied: unknown;
    try {
      await loadArchiveList(url, { sleep: noSleep });
    } catch (err) {
      denied = err;
    }
    expect(classifyArchiveError(denied).kind).toBe("unauthorized");
    expect(hits).toBe(1);

    mode = "drop";
    hits = 0;
    let missed: unknown;
    try {
      await loadArchiveList(url, { sleep: noSleep });
    } catch (err) {
      missed = err;
    }
    expect(hits).toBeGreaterThanOrEqual(3);
    expect(hits).toBeLessThanOrEqual(6);
    expect(classifyArchiveError(missed).kind).toBe("down");
    const text = await renderLibrary({ status: "error", ...classifyArchiveError(missed) });
    expect(text).toContain("Couldn't reach your Amber library.");
    expect(text).toContain("Retry");
    console.log(`LIBRARY gave up after ${hits} attempts with no status → Couldn't reach your Amber library`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test("a new reload token fetches the library again after a 401", async () => {
  let calls = 0;
  const amber = await listen((path) => {
    if (path !== "/api/snapshots") return { status: 404, body: "no" };
    calls += 1;
    if (calls === 1) return { status: 401, body: "Authentication required." };
    return { status: 200, body: JSON.stringify(SNAPSHOT) };
  });
  try {
    installDom();
    const host = document.createElement("div");
    document.body.appendChild(host);
    let root!: Root;
    function Probe() {
      const [token, setToken] = useState(0);
      const archive = useArchiveList(amber.url, token);
      const label =
        archive.state.status === "ready"
          ? archive.state.articles.map((article) => article.title).join(",")
          : archive.state.status === "error"
            ? archive.state.kind
            : archive.state.status;
      return (
        <div>
          <span id="label">{label}</span>
          <button id="again" type="button" onClick={() => setToken((n) => n + 1)}>
            again
          </button>
        </div>
      );
    }
    await act(async () => {
      root = createRoot(host);
      root.render(<Probe />);
    });
    for (let i = 0; i < 30 && document.getElementById("label")?.textContent !== "unauthorized"; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    }
    expect(document.getElementById("label")?.textContent).toBe("unauthorized");
    await act(async () => {
      document.getElementById("again")?.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    });
    for (let i = 0; i < 30 && document.getElementById("label")?.textContent !== "Markets shift"; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    }
    expect(document.getElementById("label")?.textContent).toBe("Markets shift");
    expect(calls).toBe(2);
    act(() => root.unmount());
  } finally {
    await amber.close();
  }
});

test("closing settings applies the loaded address and the refresh together", async () => {
  installDom();
  const host = document.createElement("div");
  document.body.appendChild(host);
  let root!: Root;
  const applied: string[] = [];
  function Probe() {
    const [open, setOpen] = useState(true);
    useSettingsClose(
      open,
      () => new Promise<{ archiveUrl: string }>((resolve) => setTimeout(() => resolve({ archiveUrl: "https://new.example" }), 20)),
      (settings, refresh) => applied.push(`${settings.archiveUrl}:${refresh}`),
    );
    return (
      <button id="close" type="button" onClick={() => setOpen(false)}>
        close
      </button>
    );
  }
  await act(async () => {
    root = createRoot(host);
    root.render(<Probe />);
  });
  expect(applied).toEqual([]);
  await act(async () => {
    document.getElementById("close")?.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
  for (let i = 0; i < 30 && applied.length === 0; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
  expect(applied).toEqual(["https://new.example:true"]);
  act(() => root.unmount());
});
