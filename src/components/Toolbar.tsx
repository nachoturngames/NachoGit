import { useContext, useEffect, useRef } from "react";
import type { CiFeed } from "../lib/ci";
import { PULL_MODES } from "../lib/palette";
import { IS_MAC, MOD } from "../lib/platform";
import { changeCount } from "../lib/status";
import { syncStep, upstreamLine, type SyncStep } from "../lib/sync";
import { historyTitle } from "../lib/undo";
import { useMinuteTick } from "../useMinuteTick";
import type { PullMode, RepoSnapshot, StashInfo, UndoStep, WorkingStatus } from "../types";
import { CiMark } from "./CiMark";
import type { MenuItem, MenuSpec } from "./ContextMenu";
import { TOGGLE_KEYS } from "../lib/terminalKeys";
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
  /** When this session last fetched or pulled, in ms; null if it hasn't. */
  lastFetch: number | null;
  /** Why the last background fetch didn't work; null if it did. */
  fetchProblem: string | null;
  opening: boolean;
  pullMode: PullMode;
  recent: string[];
  search: CommitSearch;
  /** How CI went, for a mark on the commit checked out. */
  ci?: CiFeed | null;
  /** The steps Undo and Redo would take back or make again, if any. */
  nextUndo: UndoStep | null;
  nextRedo: UndoStep | null;
  onUndo: () => void;
  onRedo: () => void;
  onOpen: () => void;
  onOpenPath: (path: string) => void;
  onClone: () => void;
  /** Asks for a folder to make a repository. */
  onCreate: () => void;
  onCheckoutBranch: (name: string) => void;
  /** Pulls the way `pullMode` says, then pushes. */
  onSync: () => void;
  onPull: (mode: PullMode) => void;
  onPullModeChange: (mode: PullMode) => void;
  onFetch: () => void;
  onPush: () => void;
  onBranch: () => void;
  onRecover: () => void;
  /** Asks for a message and stashes the working changes. */
  onStash: () => void;
  onApplyStash: (stash: StashInfo, pop: boolean) => void;
  onMenu: (menu: MenuSpec) => void;
  /** Opens the command palette. */
  onPalette: () => void;
  terminal?: { open: boolean; onToggle: () => void };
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

const SYNC_WORDS: Record<SyncStep["kind"], string> = {
  sync: "Sync",
  pull: "Pull",
  push: "Push",
  publish: "Publish branch",
  fetch: "Fetch",
};

const commits = (n: number) => `${n} commit${n === 1 ? "" : "s"}`;
const baseName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

export function Toolbar(props: Props) {
  const { repo, status, busy, search } = props;
  const searchRef = useSearchShortcut();
  useMinuteTick();
  // Status is fresher than the snapshot: it's re-read on focus.
  const branch = status ? status.headBranch : (repo?.headBranch ?? null);
  const upstream = status?.upstream ?? null;
  const idle = repo !== null && busy === null && !props.opening;
  const canStash = idle && changeCount(status) > 0 && repo?.headId != null;
  const stashTitle = !repo?.headId
    ? "Make a first commit before stashing"
    : changeCount(status) === 0
      ? "No changes to stash"
      : "Stash all changes";

  const follows = upstreamLine(status, props.lastFetch, props.fetchProblem);
  const step = syncStep(status);
  const { ahead, behind } = step;
  // Git won't pull in the middle of a merge or rebase.
  const stopped = status?.operation && (step.kind === "sync" || step.kind === "pull") ? status.operation.kind : null;
  const blocked = stopped
    ? `Finish or abort the ${stopped} in progress first`
    : step.kind === "publish" && status?.noRemote
      ? "This repository has no remote to publish to. Add one with `git remote add <name> <url>`."
      : null;
  // Nothing that has to be done: a branch gone from the remote was usually merged there.
  const quiet = step.kind === "fetch" || (step.kind === "publish" && (status?.upstreamGone || status?.noRemote));
  const pullHow = PULL_MODES.find((m) => m.mode === props.pullMode)?.label;
  const primary: Record<SyncStep["kind"], { count?: string; name: string; title: string; run: () => void }> = {
    sync: {
      count: `↓${behind} ↑${ahead}`,
      name: `Sync: pull ${behind}, push ${ahead}`,
      title: `${pullHow} ${commits(behind)} from ${upstream}, then push ${commits(ahead)}. Stops before pushing if there are conflicts.`,
      run: props.onSync,
    },
    pull: {
      count: String(behind),
      name: `Pull ${commits(behind)}`,
      title: `${pullHow} ${commits(behind)} from ${upstream}`,
      run: () => props.onPull(props.pullMode),
    },
    push: {
      count: String(ahead),
      name: `Push ${commits(ahead)}`,
      title: `Push ${commits(ahead)} on ${branch} to its remote`,
      run: props.onPush,
    },
    publish: {
      name: "Publish branch",
      title: `Push ${branch} and start tracking it on the remote`,
      run: props.onPush,
    },
    fetch: {
      name: "Fetch",
      title: "Fetch all remotes",
      run: props.onFetch,
    },
  };
  const next = primary[step.kind];

  function menuBelow(e: React.MouseEvent, items: MenuItem[]) {
    const rect = e.currentTarget.getBoundingClientRect();
    props.onMenu({ x: rect.left, y: rect.bottom + 4, items });
  }

  function openSyncMenu(e: React.MouseEvent) {
    menuBelow(e, [
      { label: "Fetch all remotes", onSelect: props.onFetch },
      "separator",
      ...PULL_MODES.map(({ mode, label }) => ({
        label,
        checked: mode === props.pullMode,
        disabled: !branch || !upstream,
        onSelect: () => {
          props.onPullModeChange(mode);
          props.onPull(mode);
        },
      })),
      "separator",
      { label: upstream ? "Push" : "Publish branch", disabled: !branch, onSelect: props.onPush },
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
      { label: "Create a repository…", onSelect: props.onCreate },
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
      { label: "Recover lost commits…", onSelect: props.onRecover },
    ]);
  }

  return (
    <header className="toolbar">
      <span className="brand-mark" role="img" aria-label="NachoGit">
        <Logo />
      </span>

      <div className="pickers">
        <button
          className="picker"
          onClick={openRepoMenu}
          disabled={props.opening}
          aria-label={repo ? `Repository: ${repo.name}` : undefined}
          title={repo?.path ?? "Open a repository"}
        >
          <Icon name="folder" size={15} />
          <span className="picker-value">{repo ? repo.name : "No repository"}</span>
          <Icon name="chevron" size={12} strokeWidth={2} />
        </button>
        {repo && (
          <button
            className="picker"
            onClick={openBranchMenu}
            aria-label={`Branch: ${branch ?? "detached HEAD"}`}
            title={
              props.fetchProblem ? `The last fetch in the background failed:\n${props.fetchProblem}` : "Switch branch"
            }
          >
            <Icon name="branch" size={15} />
            <span className="picker-lines">
              <span className="picker-value">{branch ?? "detached HEAD"}</span>
              {follows && <span className="picker-upstream">{follows}</span>}
            </span>
            <Icon name="chevron" size={12} strokeWidth={2} />
          </button>
        )}
      </div>

      <nav className="actions" aria-label="Repository actions">
        <span className={`sync${quiet ? " quiet" : ""}${busy ? " busy" : ""}`}>
          <button
            className="sync-main"
            onClick={next.run}
            disabled={!idle || blocked !== null}
            aria-label={busy ?? next.name}
            title={busy ?? blocked ?? next.title}
          >
            {/* Stays while busy, unseen, so the button keeps its width and nothing beside it moves. */}
            <span className="sync-step">
              <Icon name={step.kind} strokeWidth={2} />
              <span>{SYNC_WORDS[step.kind]}</span>
              {next.count && <span className="sync-count">{next.count}</span>}
            </span>
            {busy && (
              <span className="sync-busy">
                <span className="spinner" />
                <span>{busy}</span>
              </span>
            )}
          </button>
          <button
            className="sync-caret"
            onClick={openSyncMenu}
            disabled={!idle}
            aria-label="Fetch, pull or push another way"
            title="Fetch, pull or push another way"
          >
            <Icon name="chevron" size={12} strokeWidth={2.2} />
          </button>
        </span>
        <span className="sr-only" role="status">
          {busy}
        </span>
        <button
          className="tool"
          onClick={props.onBranch}
          disabled={!idle || !repo || repo.commits.length === 0}
          aria-label="Branch"
          title="Create a branch at the selected commit"
        >
          <Icon name="branch" size={17} />
        </button>
        <span className="split">
          <button className="tool" onClick={props.onStash} disabled={!canStash} aria-label="Stash" title={stashTitle}>
            <Icon name="stash" size={17} />
          </button>
          <button
            className="tool caret"
            onClick={openStashMenu}
            disabled={!idle}
            aria-label="Stash, or bring a stash back"
            title="Stash, or bring a stash back"
          >
            <Icon name="chevron" size={10} strokeWidth={2.4} />
          </button>
        </span>
        {props.ci && repo?.headId && <CiMark ci={props.ci} id={repo.headId} />}
        {/* After this space is room for what isn't about the branch, such as panel toggles. */}
        <span className="actions-space" />
        <button
          className="tool"
          onClick={props.onUndo}
          disabled={!idle || !props.nextUndo}
          aria-label="Undo"
          title={historyTitle("undo", props.nextUndo)}
        >
          <Icon name="undo" size={17} />
        </button>
        <button
          className="tool"
          onClick={props.onRedo}
          disabled={!idle || !props.nextRedo}
          aria-label="Redo"
          title={historyTitle("redo", props.nextRedo)}
        >
          <Icon name="redo" size={17} />
        </button>
        <span className="divider" />
        <button
          className="tool"
          onClick={props.onPalette}
          disabled={props.opening}
          aria-label="Command palette"
          title={`Find a command, branch, file or commit (${MOD}K)`}
        >
          <Icon name="command" size={17} />
        </button>
        {repo && props.terminal && (
          <button
            className="tool"
            onClick={props.terminal.onToggle}
            aria-label="Terminal"
            aria-pressed={props.terminal.open}
            title={`${props.terminal.open ? "Hide" : "Show"} the terminal (${TOGGLE_KEYS})`}
          >
            <Icon name="terminal" size={17} />
          </button>
        )}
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
                e.preventDefault();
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
