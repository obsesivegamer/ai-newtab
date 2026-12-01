/**
 * Auto-rebuild policy, evaluated by the worker's alarm heartbeat: once the
 * current homepage is older than the chosen interval, rebuild headlessly so the
 * next new tab already shows a fresh one.
 */

/** Interval choices offered in Settings, in hours. */
export const REBUILD_INTERVAL_CHOICES = [6, 12, 24, 48] as const;

export const DEFAULT_REBUILD_INTERVAL_HOURS = 12;

/** A stored/user value as ms, falling back to the default when unset or invalid. */
export function rebuildIntervalMs(hours?: number | null): number {
  const h = typeof hours === "number" && hours > 0 ? hours : DEFAULT_REBUILD_INTERVAL_HOURS;
  return h * 60 * 60 * 1000;
}

export interface AutoRebuildInput {
  enabled: boolean;
  hasApiKey: boolean;
  isRunning: boolean;
  /** ISO timestamp of the last successful build, if any. */
  lastBuildTimestamp?: string | null;
  /** ISO timestamp of the last auto-build attempt, if any. */
  lastAutoAttemptTimestamp?: string | null;
  intervalMs: number;
  now: Date;
}

/** Dell publishes Today. This extension does not start a build, with or without an API key. */
export function shouldAutoRebuild(_input: AutoRebuildInput): boolean {
  return false;
}
