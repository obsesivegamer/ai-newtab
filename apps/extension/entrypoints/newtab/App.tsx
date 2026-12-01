import { useCallback, useEffect, useRef, useState } from "react";
import {
  DEFAULT_MODEL,
  DEFAULT_BLOCKED_SITES,
  type ArchiveArticleMeta,
  type HomepageModel,
} from "@homepage/agent-core";
import { DEFAULT_REBUILD_INTERVAL_HOURS } from "@/lib/auto-rebuild";
import { loadSettings, saveSetting } from "@/lib/storage";
import { SettingsModal } from "./components/SettingsModal";
import { Latest } from "./components/Latest";
import { Library } from "./components/Library";
import { Reader } from "./components/Reader";
import { RemoteToday } from "./components/RemoteToday";
import { SyncNote } from "./components/SyncNote";
import { ThemeToggle } from "./components/ThemeToggle";
import { ViewTabs, type View } from "./components/ViewTabs";
import { entryFromArchive, articleKey, latestRowId, type ReaderEntry } from "./readerEntry";
import { useTheme } from "./uiPrefs";
import { useArchiveList } from "./useArchiveList";
import { useHomepageOpen } from "./useHomepageOpen";

/** Where the reader was opened from, which decides its back label and where focus returns. */
type ReaderOrigin = "latest" | "library" | "today";
const BACK_LABEL: Record<ReaderOrigin, string> = { latest: "Latest", library: "Library", today: "Today" };

export default function App() {
  const [systemPrompt, setSystemPrompt] = useState("");
  const [blockedSites, setBlockedSites] = useState<string[]>(DEFAULT_BLOCKED_SITES);
  const [model, setModel] = useState<HomepageModel>(DEFAULT_MODEL);
  const [autoRebuild, setAutoRebuild] = useState(false);
  const [intervalHours, setIntervalHours] = useState(DEFAULT_REBUILD_INTERVAL_HOURS);
  const [showSettings, setShowSettings] = useState(false);

  const { theme, toggle: toggleTheme } = useTheme();
  const [view, setView] = useState<View>("latest");
  /** The Today pane mounts on first visit and then stays, so Sandpack isn't rebuilt on every switch. */
  const [todayMounted, setTodayMounted] = useState(false);
  /** null until settings load; "" means the archive is switched off. */
  const [archiveUrl, setArchiveUrl] = useState<string | null>(null);
  const [reader, setReader] = useState<{
    entry: ReaderEntry;
    list: ReaderEntry[];
    origin: ReaderOrigin;
  } | null>(null);
  /** The library row the keyboard cursor sits on; follows the reader's prev/next. */
  const [cursorId, setCursorId] = useState<string | null>(null);
  /** The same for the Latest list (feed item ids). */
  const [latestCursor, setLatestCursor] = useState<string | null>(null);
  /** Stories the reader saved to Amber this session, by link, so Latest marks them at once. */
  const [saved, setSaved] = useState<Map<string, ArchiveArticleMeta>>(() => new Map());
  /** Bumped when Settings closes: the sources may have changed, and the library refetches so a saved password is used. */
  const [sourcesRev, setSourcesRev] = useState(0);
  /** A passing line shown when the sources list was replaced by the one Amber holds (edited on the phone). */
  const [syncNote, setSyncNote] = useState<string | null>(null);
  const clearSyncNote = useCallback(() => setSyncNote(null), []);
  const archive = useArchiveList(archiveUrl, sourcesRev);

  useEffect(() => {
    document.title = view === "today" ? "Today" : view === "latest" ? "Latest" : "Library";
    if (view === "today") setTodayMounted(true);
  }, [view]);

  useEffect(() => {
    void loadSettings().then((settings) => {
      setArchiveUrl(settings.archiveUrl);
      setSystemPrompt(settings.systemPrompt);
      setBlockedSites(settings.blockedSites);
      setModel(settings.model);
      setAutoRebuild(settings.autoRebuild);
      setIntervalHours(settings.rebuildIntervalHours ?? DEFAULT_REBUILD_INTERVAL_HOURS);
    });
  }, []);

  // The settings modal may have changed the archive address.
  const settingsWasOpen = useRef(false);
  useEffect(() => {
    if (showSettings) {
      settingsWasOpen.current = true;
      return;
    }
    if (settingsWasOpen.current) {
      settingsWasOpen.current = false;
      setSourcesRev((n) => n + 1);
    }
    void loadSettings().then((s) => {
      setArchiveUrl(s.archiveUrl);
      setBlockedSites(s.blockedSites);
    });
  }, [showSettings]);

  // The model-built homepage may ask to open a story in the Reader: one gate, shared with the web app.
  const { reset: resetOpenRequests } = useHomepageOpen({
    canOpen: view === "today" && reader === null && !showSettings,
    blockedSites,
    onOpen: (entry) => setReader({ entry, list: [], origin: "today" }),
  });

  const openLibraryArticle = useCallback((id: string, list: ArchiveArticleMeta[]) => {
    const entries = list.map(entryFromArchive);
    const entry = entries.find((e) => e.key === id);
    if (!entry) return;
    setReader({ entry, list: entries, origin: "library" });
    setCursorId(id);
  }, []);
  const openLatest = useCallback((entry: ReaderEntry, list: ReaderEntry[]) => {
    // Opened by a click or Enter on its row: this is the one story that may be saved. Entries
    // reached afterwards with j/k, the arrows or the next card come from `list` and may not.
    setReader({ entry: { ...entry, autoFetch: true }, list, origin: "latest" });
    setLatestCursor(latestRowId(entry.key));
  }, []);
  const readerRef = useRef(reader);
  readerRef.current = reader;
  const navigateReader = useCallback((entry: ReaderEntry) => {
    const origin = readerRef.current?.origin;
    setReader((r) => (r ? { ...r, entry } : r));
    if (origin === "latest") setLatestCursor(latestRowId(entry.key));
    else if (origin === "library") setCursorId(entry.key);
  }, []);
  const closeReader = useCallback(() => {
    // Closing is the person's answer to the last request: asking again right away is a new click.
    resetOpenRequests();
    setReader(null);
  }, [resetOpenRequests]);
  const readerSaved = useCallback(
    (entry: ReaderEntry, meta: ArchiveArticleMeta, created: boolean) => {
      if (entry.url) {
        const key = articleKey(entry.url);
        setSaved((prev) => new Map(prev).set(key, meta));
      }
      if (created) archive.reload();
    },
    [archive.reload],
  );

  // Put keyboard focus back on the row the reader was opened from.
  const readerOpen = reader !== null;
  const openedFrom = useRef<ReaderOrigin>("library");
  if (reader) openedFrom.current = reader.origin;
  const wasReaderOpen = useRef(false);
  useEffect(() => {
    if (readerOpen) {
      wasReaderOpen.current = true;
      return;
    }
    if (!wasReaderOpen.current) return;
    wasReaderOpen.current = false;
    const id =
      openedFrom.current === "latest"
        ? latestCursor && `lrow-${latestCursor}`
        : openedFrom.current === "library"
          ? cursorId && `row-${cursorId}`
          : null;
    if (id) document.getElementById(id)?.focus({ preventScroll: true });
  }, [readerOpen]);

  const savePrompt = useCallback(async (prompt: string, sites: string[], _rebuild: boolean) => {
    await Promise.all([saveSetting("systemPrompt", prompt), saveSetting("blockedSites", sites)]);
    setBlockedSites(sites);
    setSystemPrompt(prompt);
    setShowSettings(false);
  }, []);

  // These persist immediately; the worker reads them on its next heartbeat or build.
  const changeModel = useCallback(async (next: HomepageModel) => {
    setModel(next);
    await saveSetting("model", next);
  }, []);
  const toggleAutoRebuild = useCallback(async (next: boolean) => {
    setAutoRebuild(next);
    await saveSetting("autoRebuild", next);
  }, []);
  const changeInterval = useCallback(async (next: number) => {
    setIntervalHours(next);
    await saveSetting("rebuildIntervalHours", next);
  }, []);

  return (
    <div className="shell">
      <div className="shell-content" aria-hidden={readerOpen || undefined} inert={readerOpen || undefined}>
        <header className="topbar">
          <ViewTabs
            view={view}
            onChange={setView}
            todayBusy={false}
            todayError={false}
          />
          <span className="bar-spacer" />
          <button className="ghost-btn small" onClick={() => setShowSettings(true)} title="Settings">
            Settings
          </button>
          <ThemeToggle theme={theme} onToggle={toggleTheme} />
        </header>

        <main className="main">
          <div className="view-latest" hidden={view !== "latest"}>
            <Latest
              archiveUrl={archiveUrl}
              active={view === "latest" && !readerOpen && !showSettings}
              reloadToken={sourcesRev}
              saved={saved}
              blockedSites={blockedSites}
              cursorId={latestCursor}
              onCursor={setLatestCursor}
              onOpen={openLatest}
              onOpenSettings={() => setShowSettings(true)}
            />
          </div>
          <div className="view-library" hidden={view !== "library"}>
            <Library
              state={archive.state}
              archiveUrl={archiveUrl}
              onReload={archive.reload}
              onOpen={openLibraryArticle}
              cursorId={cursorId}
              onCursor={setCursorId}
              keysActive={view === "library" && !readerOpen && !showSettings}
              onOpenSettings={() => setShowSettings(true)}
            />
          </div>
          {todayMounted && (
            <div className="today-pane" hidden={view !== "today"}>
              <RemoteToday
                archiveUrl={archiveUrl}
                active={view === "today" && !readerOpen && !showSettings}
                onOpenSettings={() => setShowSettings(true)}
              />
            </div>
          )}
        </main>
      </div>

      {reader && (
        <Reader
          entry={reader.entry}
          list={reader.list}
          archiveUrl={archiveUrl}
          theme={theme}
          backLabel={BACK_LABEL[reader.origin]}
          onToggleTheme={toggleTheme}
          onNavigate={navigateReader}
          onClose={closeReader}
          onSaved={readerSaved}
          keysActive={!showSettings}
          blockedSites={blockedSites}
          showAddress={reader.origin === "today"}
        />
      )}

      {showSettings && (
        <SettingsModal
          initialPrompt={systemPrompt}
          blockedSites={blockedSites}
          model={model}
          onChangeModel={changeModel}
          autoRebuild={autoRebuild}
          onToggleAutoRebuild={toggleAutoRebuild}
          intervalHours={intervalHours}
          onChangeInterval={changeInterval}
          onClose={() => setShowSettings(false)}
          onSave={savePrompt}
          canRebuild={false}
          onSourcesAdopted={() => {
            setSyncNote("Updated from your phone");
            setSourcesRev((n) => n + 1);
          }}
        />
      )}
      <SyncNote message={syncNote} onDone={clearSyncNote} />
    </div>
  );
}
