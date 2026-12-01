import {
  DEFAULT_MODEL,
  DEFAULT_BLOCKED_SITES,
  MODEL_CHOICES,
  STORAGE_KEYS as AGENT_KEYS,
  type HomepageModel,
  type KVStore,
} from "@homepage/agent-core";
import { AMBER_BASIC_USER, rememberArchiveCredentials } from "./amber-auth";
import { DEFAULT_ARCHIVE_URL, migrateArchiveUrl } from "./archive";

/**
 * Everything the extension persists, in one place. All of it lives in
 * chrome.storage.local — including the API key, which anyone with access to the
 * browser profile can read. Fine for a tool you run yourself; not for one you
 * distribute (see ARCHITECTURE.md → Privacy).
 */
export const KEYS = {
  ...AGENT_KEYS,
  homepage: "homepageData",
  systemPrompt: "systemPrompt",
  blockedSites: "blockedSites",
  archiveUrl: "archiveUrl",
  /** Basic username. Defaults to `amber` when unset. Never logged. */
  archiveUsername: "archiveUsername",
  /** Shared Amber password. Stored only in chrome.storage.local. Never logged. */
  archivePassword: "archivePassword",
  /** The user's catalog of news sources (`FeedSource[]`); see lib/sources.ts. */
  sources: "sources",
  /** Amber's `updated_at` for the sources list as this device last saw it; sent back as `if_updated_at`. See lib/phone-sync.ts. */
  sourcesSyncStamp: "sourcesSyncStamp",
  /** Version of the one-time catalog migrations already applied (a number); see lib/sources.ts. */
  sourcesMigrated: "sourcesMigrated",
  /** Epoch ms of the last background check of the one-time catalog migration, so it runs at most hourly. */
  sourcesMigrationTriedAt: "sourcesMigrationTriedAt",
  model: "model",
  autoRebuild: "autoRebuild",
  /** ISO timestamp of the last auto-build *attempted* (success or not). */
  lastAutoBuildAttempt: "lastAutoBuildAttempt",
  rebuildIntervalHours: "autoRebuildIntervalHours",
  /** Throttled mirror of the live build state, for tabs that open while the worker sleeps. */
  buildSnapshot: "buildSnapshot",
  /** What the Latest view last fetched, shared by every new tab; see entrypoints/newtab/useLatest.ts. */
  latestFeed: "latestFeed",
} as const;

export interface Homepage {
  /** The agent's raw TSX source. */
  code: string;
  /** ISO timestamp of when it was built. */
  timestamp: string;
}

export interface Settings {
  apiKey: string | null;
  systemPrompt: string;
  blockedSites: string[];
  /** Base URL of the Amber archive. Empty string turns the archive off. */
  archiveUrl: string;
  model: HomepageModel;
  /** Always off. Dell builds Today; this extension does not call an API. */
  autoRebuild: boolean;
  rebuildIntervalHours: number | null;
}

/** The `KVStore` agent-core persists its agent/environment/session IDs through. */
export const extensionStore: KVStore = {
  async get<T>(key: string): Promise<T | undefined> {
    const result = await browser.storage.local.get(key);
    return result[key] as T | undefined;
  },
  async set(key: string, value: unknown): Promise<void> {
    await browser.storage.local.set({ [key]: value });
  },
  async remove(key: string): Promise<void> {
    await browser.storage.local.remove(key);
  },
};

export async function loadSettings(): Promise<Settings> {
  const s = await browser.storage.local.get([
    KEYS.apiKey,
    KEYS.systemPrompt,
    KEYS.blockedSites,
    KEYS.archiveUrl,
    KEYS.model,
    KEYS.autoRebuild,
    KEYS.rebuildIntervalHours,
  ]);
  const model = s[KEYS.model] as string | undefined;
  const archiveUrl = migrateArchiveUrl(s[KEYS.archiveUrl]);
  const patch: Record<string, unknown> = {};
  if (typeof s[KEYS.archiveUrl] === "string" && archiveUrl !== s[KEYS.archiveUrl]) {
    patch[KEYS.archiveUrl] = archiveUrl;
  }
  if (s[KEYS.autoRebuild] !== false) patch[KEYS.autoRebuild] = false;
  if (Object.keys(patch).length > 0) void browser.storage.local.set(patch);
  return {
    apiKey: (s[KEYS.apiKey] as string | undefined) ?? null,
    systemPrompt: (s[KEYS.systemPrompt] as string | undefined) ?? "",
    blockedSites: (s[KEYS.blockedSites] as string[] | undefined) ?? [...DEFAULT_BLOCKED_SITES],
    archiveUrl,
    // Fall back if a stored model is no longer offered.
    model: MODEL_CHOICES.find((m) => m.id === model)?.id ?? DEFAULT_MODEL,
    autoRebuild: false,
    rebuildIntervalHours: (s[KEYS.rebuildIntervalHours] as number | undefined) ?? null,
  };
}

export async function saveSetting<K extends "apiKey" | "systemPrompt" | "blockedSites" | "archiveUrl" | "model" | "autoRebuild" | "rebuildIntervalHours">(
  key: K,
  value: Settings[K],
): Promise<void> {
  await browser.storage.local.set({ [KEYS[key]]: value });
}

export async function loadArchiveUsername(): Promise<string> {
  const got = await browser.storage.local.get(KEYS.archiveUsername);
  const value: unknown = got[KEYS.archiveUsername];
  return typeof value === "string" && value.trim() ? value.trim() : AMBER_BASIC_USER;
}

export async function saveArchiveUsername(username: string): Promise<void> {
  const value = username.trim() || AMBER_BASIC_USER;
  rememberArchiveCredentials(value, await loadArchivePassword());
  await browser.storage.local.set({ [KEYS.archiveUsername]: value });
}

export async function loadArchivePassword(): Promise<string> {
  const got = await browser.storage.local.get(KEYS.archivePassword);
  const value: unknown = got[KEYS.archivePassword];
  return typeof value === "string" ? value : "";
}

export async function saveArchivePassword(password: string): Promise<void> {
  rememberArchiveCredentials(await loadArchiveUsername(), password);
  if (!password) {
    await browser.storage.local.remove(KEYS.archivePassword);
    return;
  }
  await browser.storage.local.set({ [KEYS.archivePassword]: password });
}

export async function loadHomepage(): Promise<Homepage | undefined> {
  return extensionStore.get<Homepage>(KEYS.homepage);
}

export async function saveHomepage(code: string): Promise<Homepage> {
  const homepage: Homepage = { code, timestamp: new Date().toISOString() };
  await extensionStore.set(KEYS.homepage, homepage);
  return homepage;
}
