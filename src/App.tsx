import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import "./App.css";
import { launchPath, logError, repoRoot } from "./api";
import { Dialog } from "./components/Dialog";
import { FoldersTab } from "./components/FoldersTab";
import { SettingsDialog } from "./components/SettingsDialog";
import { TabBar } from "./components/TabBar";
import { UpdateBanner } from "./components/UpdateBanner";
import { IS_MAC } from "./lib/platform";
import { recentRepos } from "./lib/recent";
import { SettingsContext } from "./lib/settings";
import { savedTabs, saveTabs } from "./lib/tabs";
import { busyIn, hasTerminals } from "./lib/terminalSession";
import {
  applyTheme,
  resolveTheme,
  savedTheme,
  saveTheme,
  systemIsLight,
  ThemeContext,
  watchSystemTheme,
  type ThemeChoice,
} from "./lib/theme";
import { RepoTab, type TabInfo } from "./RepoTab";
import type { AccountPage, TabTarget } from "./types";

interface Tab {
  id: number;
  /** What the tab was opened for. */
  initial: TabTarget | null;
  info: TabInfo;
}

let nextTabId = 1;

function makeTab(initial: TabTarget | null): Tab {
  const path = initial?.kind === "open" ? initial.path : null;
  const label = path
    ? (path.split(/[\\/]/).pop() ?? path)
    : initial?.kind === "clone"
      ? `Cloning ${initial.job.name}…`
      : initial?.kind === "folders"
        ? "Folders"
        : "New tab";
  return { id: nextTabId++, initial, info: { path, label, busy: null, services: null } };
}

/** The tabs to start with: those open last time, plus the repository given on the command line. */
function startingTabs(launch: string | null): { tabs: Tab[]; active: Tab } {
  const saved = savedTabs();
  const tabs = saved.paths.map((path) => makeTab({ kind: "open", path }));
  if (saved.folders !== undefined) tabs.splice(saved.folders, 0, makeTab({ kind: "folders" }));
  let active = tabs[saved.active];
  if (launch) {
    active = tabs.find((t) => t.info.path === launch) ?? makeTab({ kind: "open", path: launch });
    if (!tabs.includes(active)) tabs.push(active);
  } else if (tabs.length === 0) {
    const last = recentRepos()[0];
    active = makeTab(last ? { kind: "open", path: last } : null);
    tabs.push(active);
  }
  return { tabs, active: active ?? tabs[0] };
}

function modalOpen(): boolean {
  return document.querySelector('[aria-modal="true"]') !== null;
}

/** The theme picked and the one on screen, kept on the page and on the window's title bar. */
function useTheme() {
  const [choice, setChoiceState] = useState<ThemeChoice>(savedTheme);
  const [light, setLight] = useState(systemIsLight);
  useEffect(() => {
    const update = () => setLight(systemIsLight());
    const stop = watchSystemTheme(update);
    // In case it changed between the first render and now.
    update();
    return stop;
  }, []);
  const theme = resolveTheme(choice, light);
  // Before paint, so the page's colors change with the graph's, drawn in a layout effect.
  useLayoutEffect(() => applyTheme(theme), [theme]);
  useEffect(() => {
    // The title bar follows the system by itself when told nothing.
    const native = choice === "system" ? null : theme === "daylight" ? "light" : "dark";
    try {
      void getCurrentWindow()
        .setTheme(native)
        .catch(() => {});
    } catch {
      // No window to theme, as in a plain browser.
    }
  }, [choice, theme]);
  const setChoice = useCallback((next: ThemeChoice) => {
    setChoiceState(next);
    saveTheme(next);
  }, []);
  return useMemo(() => ({ choice, theme, setChoice }), [choice, theme, setChoice]);
}

function App() {
  const themeState = useTheme();
  const [tabs, setTabs] = useState<Tab[] | null>(null);
  const [activeId, setActiveId] = useState(0);
  // Read by callbacks that must see the tabs as they are now.
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeRef = useRef(activeId);
  activeRef.current = activeId;

  // Runs once, even under StrictMode.
  const launched = useRef(false);
  useEffect(() => {
    if (launched.current) return;
    launched.current = true;
    void launchPath()
      // A subfolder of a saved tab's repository is that tab.
      .then((path) => (path ? repoRoot(path).catch(() => path) : null))
      .catch(() => null)
      .then((path) => {
        const start = startingTabs(path);
        setTabs(start.tabs);
        setActiveId(start.active.id);
      });
  }, []);

  // Remember the open repositories for next time.
  useEffect(() => {
    if (!tabs) return;
    const open = tabs.filter((t) => t.info.path !== null || t.initial?.kind === "folders");
    const folders = open.findIndex((t) => t.initial?.kind === "folders");
    saveTabs({
      paths: open.flatMap((t) => t.info.path ?? []),
      active: Math.max(
        0,
        open.findIndex((t) => t.id === activeId),
      ),
      ...(folders >= 0 && { folders }),
    });
  }, [tabs, activeId]);

  /** Adds a tab for `target` after `afterId` and shows it. */
  const addTab = useCallback((target: TabTarget | null, afterId?: number) => {
    const tab = makeTab(target);
    setTabs((ts) => {
      if (!ts) return ts;
      const at = ts.findIndex((t) => t.id === afterId);
      return at < 0 ? [...ts, tab] : [...ts.slice(0, at + 1), tab, ...ts.slice(at + 1)];
    });
    setActiveId(tab.id);
  }, []);

  const route = useCallback(
    (fromId: number, target: TabTarget, empty: boolean): boolean => {
      const list = tabsRef.current ?? [];
      if (target.kind === "open") {
        // One tab per repository: switch to the one that has it.
        const existing = list.find((t) => t.info.path === target.path);
        if (existing) {
          setActiveId(existing.id);
          return false;
        }
      }
      if (target.kind === "folders") {
        const existing = list.find((t) => t.initial?.kind === "folders");
        if (existing) setActiveId(existing.id);
        else if (empty) {
          // In place of the empty tab.
          const tab = makeTab(target);
          setTabs((ts) => ts?.map((t) => (t.id === fromId ? tab : t)) ?? ts);
          setActiveId(tab.id);
        } else addTab(target, fromId);
        return false;
      }
      if (empty) return true;
      addTab(target, fromId);
      return false;
    },
    [addTab],
  );

  const updateInfo = useCallback((id: number, info: TabInfo) => {
    setTabs((ts) => {
      const at = ts?.findIndex((t) => t.id === id) ?? -1;
      if (!ts || at < 0) return ts;
      const old = ts[at].info;
      if (
        old.path === info.path &&
        old.label === info.label &&
        old.busy === info.busy &&
        old.services === info.services
      )
        return ts;
      const next = [...ts];
      next[at] = { ...ts[at], info };
      return next;
    });
  }, []);

  const closeNow = useCallback((id: number) => {
    const list = tabsRef.current;
    const at = list?.findIndex((t) => t.id === id) ?? -1;
    if (!list || at < 0 || list[at].info.busy) return;
    // Closing the last tab leaves an empty one.
    const fresh = makeTab(null);
    // From the latest tabs, not `list`, which may predate a tab's last report.
    setTabs((ts) => {
      const rest = ts?.filter((t) => t.id !== id) ?? [];
      return rest.length > 0 ? rest : [fresh];
    });
    if (activeRef.current === id) {
      const rest = list.filter((t) => t.id !== id);
      setActiveId((rest[at] ?? rest[at - 1] ?? fresh).id);
    }
  }, []);

  // The tab waiting for an answer, and what runs in its terminals.
  const [closing, setClosing] = useState<{ id: number; label: string; running: string[] } | null>(null);
  /** Closes a tab, which ends what runs in its terminals. Asks first if that would interrupt anything. */
  const closeTab = useCallback(
    (id: number) => {
      const info = tabsRef.current?.find((t) => t.id === id)?.info;
      if (!info?.path || !hasTerminals(info.path)) {
        closeNow(id);
        return;
      }
      void busyIn(info.path)
        .catch((e) => {
          logError(`Couldn't tell what runs in ${info.path}: ${e}`);
          return ["something in its terminals (NachoGit couldn't tell what)"];
        })
        .then((running) => {
          if (running.length === 0) closeNow(id);
          else setClosing({ id, label: info.label, running });
        });
    },
    [closeNow],
  );

  // Null while they're closed.
  const [settings, setSettings] = useState<{ page?: AccountPage } | null>(null);
  const openSettings = useCallback((page?: AccountPage) => setSettings({ page }), []);
  const closeSettings = useCallback(() => setSettings(null), []);

  // The macOS menu's Settings, New Tab and Close Tab, whose shortcuts the menu takes. The tab on screen has the rest.
  useEffect(() => {
    const stop = listen<string>("menu", (e) => {
      if (!tabsRef.current || modalOpen()) return;
      if (e.payload === "new-tab") addTab(null);
      else if (e.payload === "close-tab") closeTab(activeRef.current);
      else if (e.payload === "settings") openSettings();
    });
    return () => void stop.then((unlisten) => unlisten()).catch(() => {});
  }, [addTab, closeTab, openSettings]);

  // Keyboard: settings, and new, close and switch tabs. Not while a dialog is open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const list = tabsRef.current;
      if (!list || modalOpen()) return;
      const mod = IS_MAC ? e.metaKey : e.ctrlKey;
      const at = list.findIndex((t) => t.id === activeRef.current);
      let next: Tab | undefined;
      if (e.ctrlKey && e.key === "Tab") {
        next = list[(at + (e.shiftKey ? list.length - 1 : 1)) % list.length];
      } else if (mod && !e.altKey && !e.shiftKey && /^[1-9]$/.test(e.key)) {
        // As in browsers, 9 is the last tab.
        next = e.key === "9" ? list[list.length - 1] : list[Number(e.key) - 1];
      } else if (IS_MAC && mod && /^[tw,]$/i.test(e.key)) {
        // The menu has these.
        return;
      } else if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "t") {
        e.preventDefault();
        addTab(null);
        return;
      } else if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "w") {
        e.preventDefault();
        closeTab(activeRef.current);
        return;
      } else if (mod && !e.altKey && !e.shiftKey && e.key === ",") {
        e.preventDefault();
        openSettings();
        return;
      } else {
        return;
      }
      e.preventDefault();
      if (next) setActiveId(next.id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [addTab, closeTab, openSettings]);

  if (!tabs) return null;
  return (
    <ThemeContext.Provider value={themeState}>
      <div className="app">
        <TabBar
          tabs={tabs.map((t) => ({ id: t.id, ...t.info }))}
          activeId={activeId}
          onSelect={setActiveId}
          onClose={closeTab}
          onNew={() => addTab(null)}
          onSettings={() => openSettings()}
        />
        {/* Once for the whole window. It stays mounted so a download in
          progress or a "Later" isn't lost. */}
        <UpdateBanner />
        <SettingsContext.Provider value={openSettings}>
          {tabs.map((t) =>
            t.initial?.kind === "folders" ? (
              <FoldersTab
                key={t.id}
                active={t.id === activeId}
                onOpen={(path) => route(t.id, { kind: "open", path }, false)}
                onAsk={(about) => route(t.id, { kind: "ask", about }, false)}
              />
            ) : (
              <RepoTab
                key={t.id}
                initial={t.initial}
                active={t.id === activeId}
                route={(target, empty) => route(t.id, target, empty)}
                onInfo={(info) => updateInfo(t.id, info)}
              />
            ),
          )}
        </SettingsContext.Provider>
        {settings && <SettingsDialog page={settings.page} onClose={closeSettings} />}
        {closing && (
          <Dialog
            spec={{
              title: `Close ${closing.label}?`,
              message: (
                <>
                  Still running in its terminal:
                  <ul>
                    {closing.running.map((name, i) => (
                      <li key={i}>{name}</li>
                    ))}
                  </ul>
                  Closing the tab stops {closing.running.length === 1 ? "it" : "them"}.
                </>
              ),
              confirmLabel: "Stop and close",
              onConfirm: () => closeNow(closing.id),
            }}
            onClose={() => setClosing(null)}
          />
        )}
      </div>
    </ThemeContext.Provider>
  );
}

export default App;
