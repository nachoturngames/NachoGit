import { useContext, useEffect, useRef } from "react";
import { PULL_MODES } from "../lib/palette";
import { IS_MAC, MOD } from "../lib/platform";
import { changeCount } from "../lib/status";
import { historyTitle } from "../lib/undo";
import type { PullMode, RepoSnapshot, StashInfo, UndoStep, WorkingStatus } from "../types";
import type { MenuItem, MenuSpec } from "./ContextMenu";
import { Icon, Logo } from "./Icon";
import { TabActive } from "./TabActive";

export interface CommitSearch {
  query: string;
  onQuery: (query: string) => void;
  /** Selects the next (1) or previous (-1) match. */
  onStep: (direction: 1 | -1) => void;
  matches: number;
  /** Index of the selected match, or -1. */
  current: number;
}

interface Props {
  repo: RepoSnapshot | null;
  status: WorkingStatus | null;
  /** Label of the git operation in progress, e.g. "Pushing…". */
  busy: string | null;
  opening: boolean;
  pullMode: PullMode;
  recent: string[];
  search: CommitSearch;
  /** The steps Undo and Redo would take back or make again, if any. */
  nextUndo: UndoStep | null;
  nextRedo: UndoStep | null;
  onUndo: () => void;
  onRedo: () => void;
  onOpen: () => void;
  onOpenPath: (path: string) => void;
  onClone: () => void;
  onRefresh: () => void;
  onCheckoutBranch: (name: string) => void;
  onPull: (mode: PullMode) => void;
  onPullModeChange: (mode: PullMode) => void;
  onFetch: () => void;
  onPush: () => void;
  onBranch: () => void;
  /** Asks for a message and stashes the working changes. */
  onStash: () => void;
  onApplyStash: (stash: StashInfo, pop: boolean) => void;
  onMenu: (menu: MenuSpec) => void;
  /** Opens the command palette. */
  onPalette: () => void;
}

/** ⌘F (Ctrl+F elsewhere) in the tab on screen puts the cursor in commit search. */
function useSearchShortcut() {
  const active = useContext(TabActive);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      const mod = IS_MAC ? e.metaKey : e.ctrlKey;
      if (!mod || e.altKey || e.shiftKey || e.key.toLowerCase() !== "f") return;
      const input = ref.current;
      if (!input || document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      input.focus();
      input.select();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active]);
  return ref;
}

const baseName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

export function Toolbar(props: Props) {
  const { repo, status, busy, search } = props;
  const searchRef = useSearchShortcut();
  // Status is fresher than the snapshot: it's re-read on focus.
  const branch = status ? status.headBranch : (repo?.headBranch ?? null);
  const upstream = status?.upstream ?? null;
  const ahead = status?.ahead ?? 0;
  const behind = status?.behind ?? 0;
  const idle = repo !== null && busy === null && !props.opening;

  const pullTitle = !branch
    ? "Check out a branch to pull"
    : !upstream
      ? `${branch} has no upstream branch to pull from`
      : `${PULL_MODES.find((m) => m.mode === props.pullMode)?.label} from ${upstream}`;
  const canStash = idle && changeCount(status) > 0 && repo?.headId != null;
  const stashTitle = !repo?.headId
    ? "Make a first commit before stashing"
    : changeCount(status) === 0
      ? "No changes to stash"
      : "Stash all changes";
  const pushTitle = !branch
    ? "Check out a branch to push"
    : upstream
      ? `Push ${branch} to its remote`
      : `Push ${branch} and start tracking it on the remote`;

  function menuBelow(e: React.MouseEvent, items: MenuItem[]) {
    const rect = e.currentTarget.getBoundingClientRect();
    props.onMenu({ x: rect.left, y: rect.bottom + 4, items });
  }

  function openPullMenu(e: React.MouseEvent) {
    menuBelow(e, [
      { label: "Fetch all remotes", onSelect: props.onFetch },
      "separator",
      ...PULL_MODES.map(({ mode, label }) => ({
        label: `${mode === props.pullMode ? "✓ " : " "}${label}`,
        disabled: !branch || !upstream,
        onSelect: () => {
          props.onPullModeChange(mode);
          props.onPull(mode);
        },
      })),
    ]);
  }

  function openStashMenu(e: React.MouseEvent) {
    const latest = repo?.stashes[0];
    menuBelow(e, [
      { label: "Stash changes…", disabled: !canStash, onSelect: props.onStash },
      "separator",
      {
        label: "Pop latest stash",
        disabled: !latest,
        title: latest?.message,
        onSelect: () => latest && props.onApplyStash(latest, true),
      },
      {
        label: "Apply latest stash",
        disabled: !latest,
        title: latest?.message,
        onSelect: () => latest && props.onApplyStash(latest, false),
      },
    ]);
  }

  function openRepoMenu(e: React.MouseEvent) {
    const others = props.recent.filter((p) => p !== repo?.path);
    menuBelow(e, [
      ...others.map((p) => ({ label: baseName(p), title: p, onSelect: () => props.onOpenPath(p) })),
      ...(others.length > 0 ? (["separator"] as const) : []),
      { label: "Open a repository…", onSelect: props.onOpen },
      { label: "Clone a repository…", onSelect: props.onClone },
    ]);
  }

  function openBranchMenu(e: React.MouseEvent) {
    if (!repo) return;
    const locals = repo.refs
      .filter((r) => r.kind === "local")
      .map((r) => r.short)
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    menuBelow(e, [
      ...locals.map((name) => ({
        label: `${name === branch ? "✓ " : " "}${name}`,
        disabled: name === branch || !idle,
        onSelect: () => props.onCheckoutBranch(name),
      })),
      ...(locals.length > 0 ? (["separator"] as const) : []),
      { label: "New branch…", disabled: !idle || repo.commits.length === 0, onSelect: props.onBranch },
    ]);
  }

  return (
    <header className="toolbar">
      <div className="brand-mark">
        <Logo />
        <span className="brand">NachoGit</span>
      </div>

      <div className="pickers">
        <button
          className="picker"
          onClick={openRepoMenu}
          disabled={props.opening}
          title={repo?.path ?? "Open a repository"}
        >
          <span className="picker-label">Repository</span>
          <span className="picker-value">{repo ? repo.name : "None"}</span>
          <Icon name="chevron" size={12} strokeWidth={2} />
        </button>
        {repo && (
          <button className="picker" onClick={openBranchMenu} title="Switch branch">
            <span className="picker-label">Branch</span>
            <span className="picker-value">{branch ?? "detached HEAD"}</span>
            <Icon name="chevron" size={12} strokeWidth={2} />
          </button>
        )}
      </div>

      {busy && (
        <span className="busy" role="status">
          <span className="spinner" aria-hidden />
          {busy}
        </span>
      )}

      <nav className="actions" aria-label="Repository actions">
        <button
          className="tool"
          onClick={props.onUndo}
          disabled={!idle || !props.nextUndo}
          title={historyTitle("undo", props.nextUndo)}
        >
          <Icon name="undo" />
          <span>Undo</span>
        </button>
        <button
          className="tool"
          onClick={props.onRedo}
          disabled={!idle || !props.nextRedo}
          title={historyTitle("redo", props.nextRedo)}
        >
          <Icon name="redo" />
          <span>Redo</span>
        </button>
        <span className="divider" />
        <span className="split">
          <button
            className="tool"
            onClick={() => props.onPull(props.pullMode)}
            disabled={!idle || !branch || !upstream}
            title={pullTitle}
          >
            <Icon name="pull" />
            <span>Pull</span>
            {behind > 0 && <span className="count-badge">↓{behind}</span>}
          </button>
          <button
            className="tool caret"
            onClick={openPullMenu}
            disabled={!idle}
            aria-label="Fetch, or pull another way"
            title="Fetch, or pull another way"
          >
            <Icon name="chevron" size={12} strokeWidth={2} />
          </button>
        </span>
        <button className="tool" onClick={props.onPush} disabled={!idle || !branch} title={pushTitle}>
          <Icon name="push" />
          <span>Push</span>
          {ahead > 0 && <span className="count-badge">↑{ahead}</span>}
        </button>
        <button
          className="tool"
          onClick={props.onBranch}
          disabled={!idle || !repo || repo.commits.length === 0}
          title="Create a branch at the selected commit"
        >
          <Icon name="branch" />
          <span>Branch</span>
        </button>
        <span className="split">
          <button className="tool" onClick={props.onStash} disabled={!canStash} title={stashTitle}>
            <Icon name="stash" />
            <span>Stash</span>
          </button>
          <button
            className="tool caret"
            onClick={openStashMenu}
            disabled={!idle}
            aria-label="Stash, or bring a stash back"
            title="Stash, or bring a stash back"
          >
            <Icon name="chevron" size={12} strokeWidth={2} />
          </button>
        </span>
        <span className="divider" />
        <button
          className="tool icon-only"
          onClick={props.onRefresh}
          disabled={!idle}
          aria-label="Reload the repository"
          title="Reload the repository"
        >
          <Icon name="refresh" />
        </button>
        <button
          className="tool icon-only"
          onClick={props.onPalette}
          disabled={props.opening}
          aria-label="Command palette"
          title={`Find a command, branch, file or commit (${MOD}K)`}
        >
          <Icon name="command" />
        </button>
      </nav>

      {repo && (
        <label className="search">
          <Icon name="search" size={14} strokeWidth={2} />
          <input
            ref={searchRef}
            type="search"
            placeholder="Search commits"
            aria-label="Search commits by message, author or id"
            value={search.query}
            onChange={(e) => search.onQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                search.onStep(e.shiftKey ? -1 : 1);
              } else if (e.key === "Escape" && search.query) {
                e.stopPropagation();
                search.onQuery("");
              }
            }}
            spellCheck={false}
          />
          {!search.query && <kbd className="search-key">{MOD}F</kbd>}
          {search.query.trim() && (
            <span className="search-count" aria-live="polite">
              {search.matches === 0
                ? "None"
                : search.current < 0
                  ? `${search.matches} found`
                  : `${search.current + 1}/${search.matches}`}
            </span>
          )}
        </label>
      )}
    </header>
  );
}
