import { useCallback, useEffect, useState } from "react";
import { fetchHomepage, type HomepageFetch } from "@/lib/phone-sync";
import { loadHomepage } from "@/lib/storage";
import { toRenderable } from "@/lib/transpile";
import { HomepagePreview } from "./HomepagePreview";

const builtFormat = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

function builtLabel(timestamp: string): string {
  const d = new Date(timestamp);
  return Number.isNaN(d.getTime()) ? "From the archive" : `Built ${builtFormat.format(d)}`;
}

/**
 * Today from the archive. Dell publishes the page; this view only reads it.
 * A page already stored on this browser is shown when the archive has none,
 * so a check that injects a homepage still has a frame.
 */
export function RemoteToday({
  archiveUrl,
  active,
  onOpenSettings,
}: {
  archiveUrl: string | null;
  active: boolean;
  onOpenSettings: () => void;
}) {
  const [remote, setRemote] = useState<HomepageFetch | null>(null);
  const [localCode, setLocalCode] = useState<string | null>(null);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      const stored = await loadHomepage();
      if (signal?.aborted) return;
      setLocalCode(stored?.code ? toRenderable(stored.code) : null);
      if (!archiveUrl) {
        setRemote({ status: "error", message: "off" });
        return;
      }
      const page = await fetchHomepage(archiveUrl, signal);
      if (signal?.aborted) return;
      setRemote(page);
    },
    [archiveUrl],
  );

  useEffect(() => {
    if (!active || archiveUrl === null) return;
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [active, archiveUrl, load]);

  if (archiveUrl === null || remote === null) return <div className="pane-msg">Loading…</div>;

  if (remote.status === "ok") {
    return (
      <>
        <div className="today-strip">
          <span className="meta today-built">{builtLabel(remote.homepage.timestamp)}</span>
          <button type="button" className="ghost-btn small" onClick={() => void load()}>
            Refresh
          </button>
        </div>
        <div className="today-frame">
          <HomepagePreview code={toRenderable(remote.homepage.code)} />
        </div>
      </>
    );
  }

  if (localCode && remote.status !== "unauthorized") {
    return (
      <div className="today-frame">
        <HomepagePreview code={localCode} />
      </div>
    );
  }

  const off = archiveUrl === "";
  const unauthorized = remote.status === "unauthorized";
  const empty = remote.status === "empty";
  const title = off
    ? "The archive is turned off."
    : unauthorized
      ? "Amber needs a password."
      : empty
        ? "No Today page yet."
        : remote.status === "unsupported"
          ? "This Amber can't share Today yet."
          : "Couldn't reach Amber.";
  const body = off
    ? "Add the reader address in Settings."
    : unauthorized
      ? "Enter the username and password in Settings, then try again."
      : empty
        ? "Dell builds Today at 5:30 AM."
        : remote.status === "unsupported"
          ? "This server has no homepage."
          : "The request didn't reach Amber. Try again.";

  return (
    <div className="gate">
      <div className="meta gate-eyebrow">Today</div>
      <h1 className="gate-title">{title}</h1>
      <p className="gate-body">{body}</p>
      <div className="gate-actions">
        {unauthorized || off ? (
          <button type="button" className="ghost-btn" onClick={onOpenSettings}>
            Open settings
          </button>
        ) : (
          <button type="button" className="ghost-btn" onClick={() => void load()}>
            Check again
          </button>
        )}
      </div>
    </div>
  );
}
