import { readFileSync } from "node:fs";
import {
  canonicalLink,
  effectiveTime,
  fetchSourceFeeds,
  parseFeed,
  type FeedItem,
  type FeedSource,
} from "@homepage/agent-core";

export interface SourceFileEntry {
  name: string;
  url?: string;
  urls?: string[];
}

const WINDOW = { sinceHours: 36, perSource: 8 };

/** Same window as a direct feed fetch: dated items from the last `sinceHours`, then undated, capped. */
export function selectRecent(items: FeedItem[], now = Date.now()): FeedItem[] {
  const cutoff = now - WINDOW.sinceHours * 3_600_000;
  const dated: Array<{ item: FeedItem; t: number }> = [];
  const undated: FeedItem[] = [];
  for (const item of items) {
    const t = effectiveTime(item.publishedAt, now);
    if (t === -Infinity) undated.push(item);
    else if (t >= cutoff) dated.push({ item, t });
  }
  dated.sort((a, b) => b.t - a.t);
  return [...dated.map((entry) => entry.item), ...undated].slice(0, WINDOW.perSource);
}

export function loadSourcesFile(path: string): FeedSource[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`could not read sources file ${path}: ${err instanceof Error ? err.message : err}`);
  }
  if (!Array.isArray(raw)) throw new Error("sources file must be a JSON list");
  const sources: FeedSource[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as SourceFileEntry;
    const name = typeof row.name === "string" ? row.name.trim() : "";
    const urls = [
      ...(typeof row.url === "string" ? [row.url] : []),
      ...(Array.isArray(row.urls) ? row.urls : []),
    ].filter((url): url is string => typeof url === "string" && /^https?:\/\//i.test(url.trim()));
    if (!name || urls.length === 0) continue;
    sources.push({
      id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "source",
      name,
      feedUrls: urls.map((url) => url.trim()),
      enabled: true,
    });
  }
  if (sources.length === 0) throw new Error("sources file has no usable {name, url} entries");
  return sources;
}

async function fetchViaProxy(feedUrl: string, base: string, authorization: string | undefined): Promise<string> {
  const headers: Record<string, string> = { Accept: "application/rss+xml, application/xml, text/xml, */*" };
  if (authorization) headers.Authorization = authorization;
  const response = await fetch(`${base}/api/feedproxy?url=${encodeURIComponent(feedUrl)}`, {
    headers,
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const text = await response.text();
  if (text.length > 5_000_000) throw new Error("too large");
  return text;
}

export async function gatherFeeds(
  sources: FeedSource[],
  opts: { proxyBase?: string; authorization?: string; log: (line: string) => void },
): Promise<{ items: FeedItem[]; skipped: string[] }> {
  const items: FeedItem[] = [];
  const skipped: string[] = [];
  for (const source of sources) {
    let result = await fetchSourceFeeds(source, WINDOW);
    if (result.items.length === 0 && opts.proxyBase) {
      const recovered: FeedItem[] = [];
      let proxyError = "";
      for (const url of source.feedUrls) {
        try {
          const xml = await fetchViaProxy(url, opts.proxyBase, opts.authorization);
          recovered.push(...parseFeed(xml, source.name));
        } catch (err) {
          proxyError = err instanceof Error ? err.message : String(err);
        }
      }
      const recent = selectRecent(recovered);
      if (recent.length > 0) {
        opts.log(`feed: ${source.name} via Amber feed proxy (${recent.length})`);
        result = { name: source.name, items: recent, done: true };
      } else if (proxyError) {
        result = { ...result, error: `${result.error ?? "unread"}; proxy ${proxyError}` };
      }
    }
    if (result.items.length === 0) {
      const why = result.error ?? "no items";
      opts.log(`feed skipped: ${source.name}: ${why}`);
      skipped.push(source.name);
      continue;
    }
    if (result.error) opts.log(`feed partial: ${source.name}: ${result.error}`);
    else opts.log(`feed: ${source.name} (${result.items.length})`);
    items.push(...result.items);
  }
  return { items, skipped };
}

export interface ArchiveBrief {
  id: string;
  title: string;
  site: string;
  author?: string;
  publishedAt?: string;
  savedAt: string;
  originalUrl: string;
  permalink: string;
  excerpt?: string;
}

export async function gatherArchive(
  base: string | undefined,
  authorization: string | undefined,
  log: (line: string) => void,
): Promise<ArchiveBrief[]> {
  if (!base) {
    log("archive: no AMBER_URL, continuing without it");
    return [];
  }
  const headers: Record<string, string> = { Accept: "application/json" };
  if (authorization) headers.Authorization = authorization;
  let response: Response;
  try {
    response = await fetch(`${base}/api/snapshots?since_days=30&limit=40`, {
      headers,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    log(`archive skipped: ${err instanceof Error ? err.message : err}`);
    return [];
  }
  if (response.status === 401 || response.status === 403) {
    log(`archive skipped: HTTP ${response.status}`);
    return [];
  }
  if (!response.ok) {
    log(`archive skipped: HTTP ${response.status}`);
    return [];
  }
  let body: { snapshots?: Array<Record<string, unknown>> };
  try {
    body = (await response.json()) as { snapshots?: Array<Record<string, unknown>> };
  } catch {
    log("archive skipped: reply was not JSON");
    return [];
  }
  const rows = Array.isArray(body.snapshots) ? body.snapshots : [];
  const briefs: ArchiveBrief[] = [];
  for (const row of rows) {
    const id = typeof row.id === "string" ? row.id : "";
    const title = typeof row.title === "string" ? row.title : "";
    if (!id || !title) continue;
    const original = (typeof row.final_url === "string" && row.final_url) || (typeof row.url === "string" ? row.url : "");
    briefs.push({
      id,
      title,
      site: typeof row.site === "string" ? row.site : "",
      author: typeof row.author === "string" ? row.author : undefined,
      publishedAt: typeof row.published_at === "string" ? row.published_at : undefined,
      savedAt: typeof row.created_at === "string" ? row.created_at : "",
      originalUrl: original,
      permalink: `${base}/${id}`,
    });
  }
  const withText = briefs.slice(0, 6);
  await Promise.all(
    withText.map(async (brief) => {
      try {
        const textRes = await fetch(`${base}/api/snapshots/${encodeURIComponent(brief.id)}/text`, {
          headers,
          signal: AbortSignal.timeout(15_000),
        });
        if (!textRes.ok) return;
        const payload = (await textRes.json()) as { text?: unknown };
        if (typeof payload.text === "string" && payload.text.trim()) {
          brief.excerpt = payload.text.trim().slice(0, 1500);
        }
      } catch {
        /* metadata is enough when the text route fails */
      }
    }),
  );
  log(`archive: ${briefs.length} article(s)`);
  return briefs;
}

/** Stamp feed items the archive already has, the way getFeeds does for the model. */
export function attachArchiveIds(items: FeedItem[], articles: ArchiveBrief[]): FeedItem[] {
  const byLink = new Map<string, ArchiveBrief>();
  for (const article of articles) {
    const key = canonicalLink(article.originalUrl);
    if (key && !byLink.has(key)) byLink.set(key, article);
  }
  return items.map((item) => {
    const saved = byLink.get(canonicalLink(item.link));
    if (!saved) return item;
    return { ...item, archiveId: saved.id, permalink: saved.permalink };
  });
}
