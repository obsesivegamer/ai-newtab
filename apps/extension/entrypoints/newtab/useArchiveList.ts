import { useCallback, useEffect, useState } from "react";
import type { ArchiveArticleMeta, GetArchiveResult } from "@homepage/agent-core";
import { createArchiveBridge } from "@/lib/archive";

export const LIBRARY_DAYS = 90;
export const LIBRARY_LIMIT = 200;

export type ArchiveErrorKind = "down" | "unauthorized" | "no-api" | "other";

export type ArchiveListState =
  | { status: "loading" }
  | { status: "off" }
  | { status: "error"; kind: ArchiveErrorKind; detail: string }
  | {
      status: "ready";
      articles: ArchiveArticleMeta[];
      sources: GetArchiveResult["sources"];
      totalUsable: number;
    };

const NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

/**
 * An HTTP status is never "couldn't reach". 401/403 need the archive password. 404 means
 * this server has no library route. Anything that never produced a status (the
 * request never arrived, a timeout, an abort) is a reachability failure.
 */
export function classifyArchiveError(err: unknown): { kind: ArchiveErrorKind; detail: string } {
  const message = err instanceof Error ? err.message : String(err);
  const http = /(?:responded|answered)\s+(\d{3})\b/.exec(message) ?? /\bHTTP\s+(\d{3})\b/.exec(message);
  if (http) {
    const status = http[1];
    if (status === "401" || status === "403") return { kind: "unauthorized", detail: message };
    if (status === "404") return { kind: "no-api", detail: message };
    return { kind: "other", detail: `Amber answered with an error (${status}).` };
  }
  const name = err instanceof Error ? err.name : "";
  const coded = err as { code?: string; cause?: { code?: string } };
  const code = coded.code ?? coded.cause?.code;
  const noStatus =
    name === "TimeoutError" ||
    name === "AbortError" ||
    (typeof code === "string" && NETWORK_CODES.has(code)) ||
    /failed to fetch|load failed|networkerror|network error|econnreset|econnrefused|enotfound|getaddrinfo|fetch failed|unable to connect|connection refused|socket connection|timed out|operation was aborted/i.test(
      message,
    );
  if (noStatus) return { kind: "down", detail: message };
  return { kind: "other", detail: message };
}

/** Two more tries, only when the first never got an HTTP status. */
export const LIBRARY_RETRY_DELAYS_MS = [400, 1000];

export function shouldRetryArchiveLoad(err: unknown): boolean {
  return classifyArchiveError(err).kind === "down";
}

export function libraryErrorCopy(
  kind: ArchiveErrorKind,
  isWeb: boolean,
): { title: string; body: string; action: string } {
  switch (kind) {
    case "down":
      return {
        title: "Couldn't reach your Amber library.",
        body: "The request didn't reach Amber. Try again.",
        action: "Retry",
      };
    case "unauthorized":
      return {
        title: "Amber needs a password.",
        body: isWeb
          ? "This archive requires a password. Sign in, then try again."
          : "Enter the username and password in Settings, then try again.",
        action: isWeb ? "Sign in" : "Open settings",
      };
    case "no-api":
      return {
        title: "This Amber server doesn't support the library.",
        body: "It answered, but it has no article list at /api/snapshots. Update Amber, then try again.",
        action: "Retry",
      };
    default:
      return {
        title: "Amber didn't answer properly.",
        body: "The reply wasn't a library list. Try again in a moment.",
        action: "Retry",
      };
  }
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * GET /api/snapshots. A failure that never produced an HTTP status (the request
 * died before Amber saw it, a timeout, an abort) is tried twice more, with a
 * short pause, before it is reported. A real status is returned on the first try.
 */
export async function loadArchiveList(
  archiveUrl: string,
  opts: { signal?: AbortSignal; sleep?: (ms: number, signal?: AbortSignal) => Promise<void> } = {},
): Promise<{ articles: ArchiveArticleMeta[]; sources: GetArchiveResult["sources"]; totalUsable: number }> {
  const pause = opts.sleep ?? wait;
  const attempts = LIBRARY_RETRY_DELAYS_MS.length + 1;
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await pause(LIBRARY_RETRY_DELAYS_MS[i - 1], opts.signal);
    if (opts.signal?.aborted) throw opts.signal.reason ?? new DOMException("aborted", "AbortError");
    try {
      const result = await createArchiveBridge(archiveUrl).listArticles({
        sinceDays: LIBRARY_DAYS,
        limit: LIBRARY_LIMIT,
        signal: opts.signal,
      });
      const articles = [...result.articles].sort((a, b) => b.savedAt.localeCompare(a.savedAt));
      return { articles, sources: result.sources, totalUsable: result.totalUsable };
    } catch (err) {
      last = err;
      if (opts.signal?.aborted || !shouldRetryArchiveLoad(err) || i === attempts - 1) throw err;
    }
  }
  throw last;
}

/**
 * The Library's data: the last 90 days of the archive, newest first.
 * `archiveUrl` is null until settings have loaded, and "" when the archive is off.
 * `reloadToken` bumps when Settings closes, so a newly saved password is used
 * even when the address itself did not change.
 */
export function useArchiveList(archiveUrl: string | null, reloadToken = 0) {
  const [state, setState] = useState<ArchiveListState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (archiveUrl === null) return;
    if (archiveUrl.trim() === "") {
      setState({ status: "off" });
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    setState({ status: "loading" });
    loadArchiveList(archiveUrl, { signal: controller.signal })
      .then((result) => {
        if (cancelled) return;
        setState({ status: "ready", ...result });
      })
      .catch((err) => {
        if (!cancelled) setState({ status: "error", ...classifyArchiveError(err) });
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [archiveUrl, attempt, reloadToken]);

  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  return { state, reload };
}
