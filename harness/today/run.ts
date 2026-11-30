import { HOMEPAGE_SYSTEM_PROMPT } from "@homepage/agent-core";
import { createBuilders, runBuilders, type Builder } from "./builder";
import { amberUser, basicAuthorization, defaultPasswordFile, readPasswordFile } from "./env";
import { attachArchiveIds, gatherArchive, gatherFeeds, loadSourcesFile } from "./gather";
import { buildTodayPrompt } from "./prompt";
import { publishHomepage } from "./publish";
import { checkHomepageSource } from "./verify";

export interface TodayStatus {
  ok: boolean;
  dryRun: boolean;
  cli?: string;
  bytes?: number;
  timestamp?: string;
  previousTimestamp?: string | null;
  feeds?: number;
  feedsSkipped?: string[];
  archiveArticles?: number;
  error?: string;
}

export interface TodayRunOptions {
  dryRun: boolean;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  now?: Date;
  builders?: Builder[];
}

function sourcesPath(env: NodeJS.ProcessEnv): string {
  return env.SOURCES_FILE?.trim() || new URL("../sources.example.json", import.meta.url).pathname;
}

function archiveBase(env: NodeJS.ProcessEnv): string {
  return (env.AMBER_URL?.trim() || "http://127.0.0.1:8084").replace(/\/+$/, "");
}

function timeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = Number(env.TODAY_CLI_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 1000 ? raw : 8 * 60_000;
}

export async function runToday(opts: TodayRunOptions): Promise<TodayStatus> {
  const env = opts.env ?? process.env;
  const log = opts.log ?? ((line) => process.stderr.write(`${line}\n`));
  const dryRun = opts.dryRun;
  const base = archiveBase(env);
  let authorization: string | undefined;
  const passwordPath = defaultPasswordFile(env);
  try {
    const password = readPasswordFile(passwordPath);
    authorization = basicAuthorization(amberUser(env), password);
  } catch (err) {
    if (!dryRun) {
      return { ok: false, dryRun, error: err instanceof Error ? err.message : String(err) };
    }
    log(`today: ${err instanceof Error ? err.message : err} (dry-run continues without archive auth)`);
  }

  const sources = loadSourcesFile(sourcesPath(env));
  log(`today: ${sources.length} source(s) from ${sourcesPath(env)}`);
  const { items, skipped } = await gatherFeeds(sources, { proxyBase: base, authorization, log });
  const articles = await gatherArchive(base, authorization, log);
  const feeds = attachArchiveIds(items, articles);
  const standing = env.HOMEPAGE_PROMPT?.trim() || undefined;
  const prompt = buildTodayPrompt({
    now: opts.now ?? new Date(),
    timeZone: env.TODAY_TZ?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone,
    standing,
    feeds,
    skippedFeeds: skipped,
    articles,
  });
  if (!prompt.includes(HOMEPAGE_SYSTEM_PROMPT.slice(0, 80))) {
    return { ok: false, dryRun, error: "prompt was not built from the homepage instructions" };
  }

  const builders = opts.builders ?? createBuilders(env, timeoutMs(env));
  let produced: { name: string; code: string };
  try {
    produced = await runBuilders(builders, prompt, log);
  } catch (err) {
    return {
      ok: false,
      dryRun,
      feeds: feeds.length,
      feedsSkipped: skipped,
      archiveArticles: articles.length,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const check = checkHomepageSource(produced.code);
  if (!check.ok) {
    log(`today: not publishing, ${check.reason}`);
    return {
      ok: false,
      dryRun,
      cli: produced.name,
      bytes: Buffer.byteLength(produced.code),
      feeds: feeds.length,
      feedsSkipped: skipped,
      archiveArticles: articles.length,
      error: check.reason,
    };
  }
  log(`today: verified ${check.bytes} bytes from ${produced.name}`);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      cli: produced.name,
      bytes: check.bytes,
      feeds: feeds.length,
      feedsSkipped: skipped,
      archiveArticles: articles.length,
    };
  }
  if (!authorization) {
    return { ok: false, dryRun: false, cli: produced.name, bytes: check.bytes, error: "no archive password" };
  }
  try {
    const published = await publishHomepage(base, authorization, {
      code: produced.code,
      timestamp: (opts.now ?? new Date()).toISOString(),
    });
    log(`today: published via ${produced.name} at ${published.timestamp}`);
    return {
      ok: true,
      dryRun: false,
      cli: produced.name,
      bytes: check.bytes,
      timestamp: published.timestamp,
      previousTimestamp: published.previousTimestamp,
      feeds: feeds.length,
      feedsSkipped: skipped,
      archiveArticles: articles.length,
    };
  } catch (err) {
    return {
      ok: false,
      dryRun: false,
      cli: produced.name,
      bytes: check.bytes,
      feeds: feeds.length,
      feedsSkipped: skipped,
      archiveArticles: articles.length,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
