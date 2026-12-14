import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  addWorktree,
  listSubmodules,
  listWorktrees,
  addSubmodule,
  checkout,
  cloneRepo,
  commitDetails,
  createBranch,
  deleteBranch,
  fetchAll,
  INTERNAL_ERROR,
  lfsInfo,
  lfsPull,
  lfsSetUp,
  lfsTrack,
  logError,
  mergeBranch,
  openLogFolder,
  openRepo,
  pickRepoFolder,
  pruneWorktrees,
  pull,
  push,
  rebaseBranch,
  rebaseInteractive,
  rebasePlan,
  redoStep,
  removeWorktree,
  renameBranch,
  repoRoot,
  resolveOperation,
  STALE_UNDO,
  stashApply,
  stashDrop,
  stashPush,
  syncSubmodules,
  UNDO_LOCAL_CHANGES,
  undoStep,
  unlockWorktree,
  lockWorktree,
  updateSubmodules,
  workingStatus,
} from "./api";
import { CloneDialog } from "./components/CloneDialog";
import { CommandPalette } from "./components/CommandPalette";
import { CommitGraph } from "./components/CommitGraph";
import { ContextMenu, type MenuItem, type MenuSpec } from "./components/ContextMenu";
import { DetailsPanel } from "./components/DetailsPanel";
import { Dialog, type DialogSpec } from "./components/Dialog";
import { ConflictView } from "./components/ConflictView";
import { DiffView } from "./components/DiffView";
import { FileHistoryView } from "./components/FileHistoryView";
import { LfsBanner } from "./components/LfsBanner";
import { OperationBanner } from "./components/OperationBanner";
import { PanelResizer } from "./components/PanelResizer";
import { RebaseEditor } from "./components/RebaseEditor";
import { Sidebar } from "./components/Sidebar";
import { StatusBar } from "./components/StatusBar";
import { StagingPanel } from "./components/StagingPanel";
import { SubmoduleDialog } from "./components/SubmoduleDialog";
import { TabActive } from "./components/TabActive";
import { Toolbar } from "./components/Toolbar";
import { WorktreeDialog, type WorktreeDialogInitial } from "./components/WorktreeDialog";
import { EMPTY_DRAFT, withoutAmend, type CommitDraft } from "./lib/draft";
import { remoteBranchName, shortId } from "./lib/format";
import { suggestedPattern, trackedBy } from "./lib/lfs";
import { forgetRepo, recentRepos, rememberRepo } from "./lib/recent";
import { branchActions, dropActions, type RefAction } from "./lib/refActions";
import { startRefDrag } from "./lib/refDrag";
import type { CommandContext } from "./lib/palette";
import { IS_MAC } from "./lib/platform";
import { findCommits, stepMatch } from "./lib/search";
import { ThemeContext } from "./lib/theme";
import { changeCount, changeKinds } from "./lib/status";
import { cantOpen, cantRemove, folderName, worktreeWithBranch } from "./lib/worktree";
import { outOfStep, submoduleFolder } from "./lib/submodule";
import { afterRedo, afterUndo, describeStep, EMPTY_HISTORY, nextStep, recordStep, type UndoHistory } from "./lib/undo";
import type {
  CheckoutTarget,
  CloneJob,
  CloneProgress,
  CommitDetails,
  CommitRow,
  DiffTarget,
  FileView,
  Integration,
  NewWorktree,
  OperationStep,
  PullMode,
  RebasePlan,
  RefInfo,
  RepoSnapshot,
  StashInfo,
  SubmoduleInfo,
  TabTarget,
  TodoItem,
  UndoStep,
  WorkingStatus,
  WorktreeInfo,
} from "./types";

/** An error to show in the banner, with an optional follow-up such as "Force push…". */
interface AppError {
  message: string;
  action?: { label: string; run: () => void };
}

const PULL_MODE_KEY = "nachogit.pullMode";

function savedPullMode(): PullMode {
  try {
    const saved = localStorage.getItem(PULL_MODE_KEY);
    if (saved === "default" || saved === "ff-only" || saved === "merge" || saved === "rebase") return saved;
  } catch {
    // Storage blocked: use the default.
  }
  return "default";
}

/** A rejected push that a force push could get past (git's ref status, or its usual hint). */
function looksRejected(message: string): boolean {
  return /\[rejected\]|non-fast-forward|fetch first|stale info/.test(message);
}

function checkoutTarget(ref: RefInfo): CheckoutTarget {
  if (ref.kind === "local") return { kind: "local", name: ref.short };
  if (ref.kind === "remote") return { kind: "remote", name: ref.short };
  return { kind: "detached", target: ref.name };
}

const EMPTY_COMMITS: CommitRow[] = [];

const BUSY_MESSAGE = "Another git operation is still running. Try again when it finishes.";

function baseName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

/** What a tab shows in the tab bar, and what the tab bar needs to know. */
export interface TabInfo {
  /** The repository open, or being opened, in the tab. */
  path: string | null;
  label: string;
  /** What the tab is busy with, such as "Pulling…"; a busy tab can't be closed. */
  busy: string | null;
}

interface RepoTabProps {
  /** What to open or clone when the tab is first shown. */
  initial: TabTarget | null;
  /** Whether this is the tab on screen. Hidden tabs keep their state. */
  active: boolean;
  /**
   * Asks whether to open `target` in this tab. `empty` says whether this tab
   * has nothing open; only an empty tab takes it. Otherwise the host shows it
   * in another tab (or switches to one that has it) and returns false.
   */
  route: (target: TabTarget, empty: boolean) => boolean;
  onInfo: (info: TabInfo) => void;
}

/** One repository's screen: toolbar, graph, panels and dialogs. Each tab has its own. */
export function RepoTab({ initial, active, route, onInfo }: RepoTabProps) {
  const [repo, setRepo] = useState<RepoSnapshot | null>(null);
  // Starts as what the tab was made for, so the tab bar never shows it as empty.
  const [opening, setOpening] = useState<string | null>(initial?.kind === "open" ? initial.path : null);
  const [error, setErrorState] = useState<AppError | null>(null);
  // How a merge or rebase ended, when the graph alone doesn't show it.
  const [notice, setNotice] = useState<string | null>(null);
  const setError = useCallback((e: unknown, action?: AppError["action"]) => {
    if (e === null) return setErrorState(null);
    const message = String(e);
    // A bug in NachoGit rather than a git error: point at the log to report it with.
    if (!action && message.startsWith(INTERNAL_ERROR))
      action = {
        label: "Open log folder",
        run: () => void openLogFolder().catch((err) => logError(`Couldn't open the log folder: ${err}`)),
      };
    setErrorState({ message, action });
  }, []);
  const [busy, setBusy] = useState<string | null>(null);
  // The running git operation, read live: callbacks kept from an earlier
  // render (a dialog's confirm, an error's follow-up) see a stale `busy`.
  const operation = useRef<symbol | null>(null);
  // When this session last fetched or pulled, for the status bar.
  const [lastFetch, setLastFetch] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  const [matchPos, setMatchPos] = useState(-1);
  const [dialog, setDialog] = useState<DialogSpec | null>(null);
  const [menu, setMenu] = useState<MenuSpec | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [pullMode, setPullMode] = useState<PullMode>(savedPullMode);
  const [recent, setRecent] = useState<string[]>(recentRepos);
  const [cloneDialog, setCloneDialog] = useState<Partial<CloneJob> | null>(null);
  const [worktreeDialog, setWorktreeDialog] = useState<WorktreeDialogInitial | null>(null);
  const [submoduleDialog, setSubmoduleDialog] = useState(false);
  // The repository whose Git LFS warning was dismissed.
  const [lfsDismissed, setLfsDismissed] = useState<string | null>(null);
  // The interactive rebase being set up, for the repository at `path`.
  const [rebasing, setRebasing] = useState<{ path: string; plan: RebasePlan } | null>(null);
  const planRequest = useRef(0);
  const [cloning, setCloning] = useState<{
    job: CloneJob;
    progress: CloneProgress | null;
    cancel: () => void;
  } | null>(() => (initial?.kind === "clone" ? { job: initial.job, progress: null, cancel: () => {} } : null));

  // Selected commit index (-1 for none), or the WIP row when `wipSelected`.
  const [selected, setSelected] = useState(-1);
  const [wipSelected, setWipSelected] = useState(false);
  // Commit index to scroll to; -1 means the WIP row.
  // `focus: false` scrolls without moving keyboard focus to the graph (commit search keeps it).
  const [scrollRequest, setScrollRequest] = useState<{ index: number; nonce: number; focus?: boolean } | null>(null);
  const [status, setStatus] = useState<WorkingStatus | null>(null);
  const [diffTarget, setDiffTarget] = useState<DiffTarget | null>(null);
  /** A file's history or blame, shown in place of the graph when no diff is open. */
  const [fileView, setFileView] = useState<FileView | null>(null);
  const [draft, setDraft] = useState<CommitDraft>(EMPTY_DRAFT);
  const [details, setDetails] = useState<CommitDetails | null>(null);
  const [detailsLoading, setDetailsLoading] = useState(false);
  const [detailsError, setDetailsError] = useState<string | null>(null);

  const rowById = useMemo(() => {
    const map = new Map<string, number>();
    repo?.commits.forEach((c, i) => map.set(c.id, i));
    return map;
  }, [repo]);

  // Read inside `load` without making it depend on the current repo and selection.
  const repoRef = useRef(repo);
  repoRef.current = repo;
  const cloningRef = useRef(cloning);
  cloningRef.current = cloning;
  const selectedRef = useRef(selected);
  selectedRef.current = selected;

  // Only the newest `load` may apply its result, so a slow open can't replace
  // a repository chosen after it.
  const loadSeq = useRef(0);
  // The repository the user last chose to open. An operation that finishes
  // after they've moved on mustn't reload or report on its old repository.
  const activePath = useRef<string | null>(null);

  // `quiet` reloads after an operation: no "Opening…" overlay, and the
  // operation's own error, if any, stays up.
  const load = useCallback(
    async (path: string, keepSelection = false, quiet = false) => {
      if (quiet && path !== activePath.current) return;
      if (!quiet) activePath.current = path;
      const seq = ++loadSeq.current;
      if (!quiet) {
        setOpening(path);
        setError(null);
      }
      try {
        const snap = await openRepo(path);
        if (seq !== loadSeq.current) return;
        const prev = repoRef.current;
        const keepId = keepSelection && prev ? prev.commits[selectedRef.current]?.id : undefined;
        const keep = keepId ? snap.commits.findIndex((c) => c.id === keepId) : -1;
        const headRow = snap.headId ? snap.commits.findIndex((c) => c.id === snap.headId) : -1;
        const next = keep >= 0 ? keep : headRow >= 0 ? headRow : snap.commits.length > 0 ? 0 : -1;

        const snapStatus = await workingStatus(snap.path).catch(() => null);
        if (seq !== loadSeq.current) return;

        if (prev?.path !== snap.path) {
          setDraft(EMPTY_DRAFT);
        } else if (prev.headId !== snap.headId) {
          // An amend draft was made for the old HEAD and may hold its message.
          setDraft((d) => (d.amend ? withoutAmend(d) : d));
        }
        // The backend resolves subfolders and symlinks to the repository root,
        // which is the path operations will report under.
        if (!quiet) activePath.current = snap.path;
        setRecent(rememberRepo(snap.path));
        setRepo(snap);
        setStatus(snapStatus);
        setSelected(next);
        setWipSelected(false);
        setDiffTarget(null);
        setFileView(null);
        if (next >= 0) setScrollRequest({ index: next, nonce: Date.now() });
      } catch (e) {
        if (seq === loadSeq.current) {
          setError(e);
          // The open failed, so the repository on screen is still the active one.
          if (!quiet) activePath.current = repoRef.current?.path ?? null;
        }
      } finally {
        if (seq === loadSeq.current) setOpening(null);
      }
    },
    [setError],
  );

  // Open or clone what the tab was made for. Runs once, even under StrictMode.
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (initial?.kind === "open") void load(initial.path);
    else if (initial?.kind === "clone") void runClone(initial.job);
    // Only what the tab started with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Another repository's details would show stale parents until the fetch lands.
  const repoPath = repo?.path;
  useEffect(() => setDetails(null), [repoPath]);

  // Undo and redo stacks for the repository open here. Opening another
  // repository starts them over.
  const [history, setHistory] = useState<UndoHistory>(EMPTY_HISTORY);
  // Read live by a confirmation's callback, which a later render may have outdated.
  const historyRef = useRef(history);
  historyRef.current = history;
  useEffect(() => setHistory(EMPTY_HISTORY), [repoPath]);
  /** Notes a change made in `path` so it can be undone, unless the user has moved on to another repository. */
  const record = useCallback((path: string, step: UndoStep | null | void) => {
    if (step && path === activePath.current) setHistory((h) => recordStep(h, path, step));
  }, []);

  // Re-read working tree status. Cheap, so it runs after every staging
  // action and whenever the window regains focus. If HEAD moved meanwhile
  // (a commit or checkout made outside the app), reload everything so the
  // branch, graph and amend target are current.
  const refreshStatus = useCallback(async () => {
    const path = repoRef.current?.path;
    if (!path) return;
    try {
      const s = await workingStatus(path);
      const current = repoRef.current;
      if (current?.path !== path) return;
      if (s.headId !== current.headId || s.headBranch !== current.headBranch) {
        await load(path, true);
      } else {
        setStatus(s);
      }
    } catch (e) {
      setError(e);
    }
  }, [load, setError]);

  // Another tab (or a terminal) may have added, removed or switched a
  // worktree, or moved a submodule, meanwhile; neither moves this one's HEAD.
  const refreshLists = useCallback(async () => {
    const path = repoRef.current?.path;
    if (!path) return;
    const read = async <T,>(what: string, list: () => Promise<T>): Promise<T | null> => {
      try {
        return await list();
      } catch (e) {
        logError(`Couldn't re-read the ${what}: ${e}`);
        return null;
      }
    };
    const seq = loadSeq.current;
    const [worktrees, submodules, lfs] = await Promise.all([
      read("worktrees", () => listWorktrees(path)),
      read("submodules", () => listSubmodules(path)),
      read("Git LFS state", () => lfsInfo(path)),
    ]);
    // A load since then read newer lists than these.
    const current = repoRef.current;
    if (seq !== loadSeq.current || current?.path !== path) return;
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    // A commit made in another worktree may be one history doesn't have yet.
    const heads = (list: WorktreeInfo[]) => list.map((w) => w.head);
    if (
      worktrees &&
      !same(heads(worktrees), heads(current.worktrees)) &&
      worktrees.some((w) => w.head && !current.commits.some((c) => c.id === w.head))
    ) {
      await load(path, true, true);
      return;
    }
    setRepo((r) => {
      if (r?.path !== path) return r;
      let next = r;
      if (worktrees && !same(r.worktrees, worktrees)) next = { ...next, worktrees };
      if (submodules && !same(r.submodules, submodules)) next = { ...next, submodules };
      if (lfs && !same(r.lfs, lfs)) next = { ...next, lfs };
      return next;
    });
  }, [load]);

  /** Catches up with changes made outside this tab. */
  const catchUp = useCallback(() => {
    void refreshStatus();
    void refreshLists();
  }, [refreshStatus, refreshLists]);

  useEffect(() => {
    if (!active) return;
    window.addEventListener("focus", catchUp);
    return () => window.removeEventListener("focus", catchUp);
  }, [catchUp, active]);

  // Back on this tab, catch up with what changed meanwhile; leaving it closes
  // its menu, which would otherwise answer keys from the tab on screen.
  const wasActive = useRef(active);
  useEffect(() => {
    if (active && !wasActive.current) {
      setRecent(recentRepos());
      catchUp();
    }
    if (!active) setMenu(null);
    wasActive.current = active;
  }, [active, catchUp]);

  // Tell the tab bar what this tab shows. Through a ref, so a new callback
  // from the host on each render doesn't report again.
  const onInfoRef = useRef(onInfo);
  onInfoRef.current = onInfo;
  const label = cloning
    ? `Cloning ${cloning.job.name}…`
    : opening
      ? baseName(opening)
      : repo
        ? baseName(repo.path)
        : "New tab";
  const tabBusy = cloning ? "Cloning…" : busy;
  const shownPath = opening ?? repo?.path ?? null;
  useEffect(() => onInfoRef.current({ path: shownPath, label, busy: tabBusy }), [shownPath, label, tabBusy]);

  const dirty = changeCount(status) > 0;
  // Once everything is committed or discarded, the WIP row goes away.
  useEffect(() => {
    if (!dirty && wipSelected) {
      setWipSelected(false);
      setDiffTarget((t) => (t?.kind === "working" ? null : t));
    }
  }, [dirty, wipSelected]);

  // Fetch details for the selected commit, ignoring responses that arrive
  // after the selection has moved on.
  const selectedId = repo && !wipSelected && selected >= 0 ? repo.commits[selected]?.id : undefined;
  useEffect(() => {
    if (!repo || !selectedId) {
      setDetails(null);
      setDetailsLoading(false);
      setDetailsError(null);
      return;
    }
    let current = true;
    setDetailsLoading(true);
    setDetailsError(null);
    const timer = setTimeout(() => {
      commitDetails(repo.path, selectedId)
        .then((d) => current && setDetails(d))
        .catch((e) => current && setDetailsError(String(e)))
        .finally(() => current && setDetailsLoading(false));
    }, 60); // Holding an arrow key shouldn't fire a request per row.
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [repo, selectedId]);

  const jumpTo = useCallback(
    (commitId: string, focus = true) => {
      const row = rowById.get(commitId);
      if (row === undefined) return;
      setSelected(row);
      setWipSelected(false);
      setDiffTarget(null);
      setFileView(null);
      setScrollRequest({ index: row, nonce: Date.now(), focus });
    },
    [rowById],
  );

  // Commit search: matches a message or author, or the start of an id.
  const matches = useMemo(() => (repo ? findCommits(repo.commits, query) : []), [repo, query]);

  function searchFor(q: string) {
    setQuery(q);
    setMatchPos(-1);
  }

  function stepToMatch(direction: 1 | -1) {
    const next = stepMatch(matchPos, direction, matches.length);
    if (!repo || next < 0) return;
    setMatchPos(next);
    jumpTo(repo.commits[matches[next]].id, false);
  }

  useEffect(() => searchFor(""), [repoPath]);

  const offset = dirty ? 1 : 0;
  const displaySelected = wipSelected ? 0 : selected >= 0 ? selected + offset : -1;

  function selectDisplayRow(row: number) {
    const toWip = offset === 1 && row === 0;
    const commitIndex = row - offset;
    if (toWip === wipSelected && (toWip || commitIndex === selected)) return;
    setWipSelected(toWip);
    if (!toWip) setSelected(commitIndex);
    setDiffTarget(null);
  }

  // Bumped to put the cursor in the commit summary once the staging panel shows.
  const [summaryFocus, setSummaryFocus] = useState(0);
  useEffect(() => {
    if (summaryFocus === 0) return;
    // Hidden tabs keep their panels, so look only in the tab on screen.
    document.querySelector<HTMLInputElement>(".shell:not([hidden]) .summary-field input")?.focus();
  }, [summaryFocus]);

  /** Selects the WIP row and gets ready to commit: from the row, the status bar or the sidebar. */
  function showChanges() {
    if (!dirty) return;
    if (!wipSelected) {
      setWipSelected(true);
      setDiffTarget(null);
    }
    setScrollRequest({ index: -1, nonce: Date.now(), focus: false });
    setSummaryFocus((n) => n + 1);
  }

  /** Opens `path` here if this tab has nothing open, else in a tab of its own. */
  const openSeq = useRef(0);
  async function openPath(path: string) {
    const seq = ++openSeq.current;
    // Tabs hold repository roots, so a subfolder finds its repository's tab.
    // If it isn't in a repository, opening it says so.
    const root = await repoRoot(path).catch(() => path);
    // A later pick replaces this one.
    if (seq !== openSeq.current) return;
    if (route({ kind: "open", path: root }, !repoRef.current && !cloningRef.current)) void load(root);
  }

  async function chooseRepo() {
    const path = await pickRepoFolder();
    if (path) void openPath(path);
  }

  // ---------- Cloning ----------

  // Closing the tab stops its clone. StrictMode replays effects in
  // development (cleanup, then setup again), so only cancel once the tab is
  // still unmounted after that.
  const cancelClone = useRef<(() => void) | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      setTimeout(() => {
        if (!mounted.current) cancelClone.current?.();
      });
    };
  }, []);

  function startClone(job: CloneJob) {
    if (route({ kind: "clone", job }, !repo && !cloning)) void runClone(job);
  }

  async function runClone(job: CloneJob) {
    let cancelled = false;
    const handle = cloneRepo(job.url, job.parent, job.name, (progress) => setCloning((c) => c && { ...c, progress }));
    cancelClone.current = handle.cancel;
    setCloning({
      job,
      progress: null,
      cancel: () => {
        cancelled = true;
        handle.cancel();
      },
    });
    setError(null);
    try {
      const path = await handle.done;
      setCloning(null);
      // A cancel that came too late to stop git still means don't open it.
      if (!cancelled) await load(path);
    } catch (e) {
      setCloning(null);
      if (!cancelled) setError(e, { label: "Try again…", run: () => openCloneDialog(job) });
    } finally {
      cancelClone.current = null;
    }
  }

  // ---------- Branches, fetch, pull and push ----------

  /**
   * Runs a git operation with a busy label, then reloads the repository,
   * even after a failure: a failed pull can still leave new commits or
   * conflicts behind. `followUp` can offer a next step for the error.
   */
  async function runGit(
    label: string,
    op: (path: string) => Promise<UndoStep | null | void>,
    opts: {
      selectHead?: boolean;
      followUp?: (message: string) => AppError["action"];
      onSuccess?: () => void;
      onError?: (message: string) => void;
    } = {},
  ) {
    const path = repo?.path;
    if (!path || operation.current) return;
    const token = Symbol(label);
    operation.current = token;
    setBusy(label);
    setError(null);
    try {
      record(path, await op(path));
      opts.onSuccess?.();
    } catch (e) {
      opts.onError?.(String(e));
      if (path === activePath.current) setError(e, opts.followUp?.(String(e)));
    } finally {
      // Stay busy through the reload, so nothing acts on the old state.
      try {
        await load(path, !opts.selectHead, true);
      } finally {
        if (operation.current === token) {
          operation.current = null;
          setBusy(null);
        }
      }
    }
  }

  /**
   * Runs a dialog's git change under the same lock as runGit, held through
   * its reload. Returns the dialog's error, or a note that another operation
   * is still running.
   */
  async function withLock(label: string, change: () => Promise<string | void>): Promise<string | void> {
    if (operation.current) return BUSY_MESSAGE;
    const token = Symbol(label);
    operation.current = token;
    setBusy(label);
    try {
      return await change();
    } finally {
      if (operation.current === token) {
        operation.current = null;
        setBusy(null);
      }
    }
  }

  function openCloneDialog(prefill: Partial<CloneJob> = {}) {
    setMenu(null);
    setCloneDialog(prefill);
  }

  /** Closes `spec` only if it's still the open dialog, so a dialog can open the next one. */
  const closeDialog = (spec: DialogSpec) => setDialog((d) => (d === spec ? null : d));

  function openDialog(spec: DialogSpec) {
    setMenu(null);
    setDialog(spec);
  }

  function checkoutRef(ref: RefInfo) {
    const headBranch = status?.headBranch ?? repo?.headBranch;
    if (ref.kind === "local" && ref.short === headBranch) return;
    void runGit(`Checking out ${ref.short}…`, (path) => checkout(path, checkoutTarget(ref)), { selectHead: true });
  }

  function checkoutCommit(c: CommitRow) {
    void runGit(`Checking out ${shortId(c.id)}…`, (path) => checkout(path, { kind: "detached", target: c.id }), {
      selectHead: true,
    });
  }

  /** Asks for a name and creates a branch at `start`: the selected commit by default, else HEAD. */
  function newBranch(start?: { id: string; label: string }) {
    if (!repo) return;
    const at =
      start ??
      (!wipSelected && selected >= 0 && repo.commits[selected]
        ? { id: repo.commits[selected].id, label: shortId(repo.commits[selected].id) }
        : repo.headId
          ? { id: repo.headId, label: repo.headBranch ?? shortId(repo.headId) }
          : null);
    if (!at) return;
    const path = repo.path;
    openDialog({
      title: "Create branch",
      message: (
        <>
          Starting at <code>{at.label}</code>
        </>
      ),
      input: { value: "", placeholder: "Branch name" },
      checkbox: { label: "Check out the new branch", checked: true },
      confirmLabel: "Create",
      onConfirm: (name, checked) =>
        withLock("Creating branch…", async () => {
          try {
            record(path, await createBranch(path, name, at.id, checked));
          } catch (e) {
            return String(e);
          }
          await load(path, !checked, true);
        }),
    });
  }

  function renameRef(ref: RefInfo) {
    if (!repo) return;
    const path = repo.path;
    openDialog({
      title: `Rename ${ref.short}`,
      input: { value: ref.short },
      confirmLabel: "Rename",
      onConfirm: async (name) => {
        if (name === ref.short) return;
        return withLock("Renaming branch…", async () => {
          try {
            record(path, await renameBranch(path, ref.short, name));
          } catch (e) {
            return String(e);
          }
          await load(path, true, true);
        });
      },
    });
  }

  function deleteRef(ref: RefInfo) {
    if (!repo) return;
    const path = repo.path;
    const spec: DialogSpec = {
      title: `Delete ${ref.short}?`,
      message: "Deletes the local branch only. Branches on remotes stay as they are.",
      confirmLabel: "Delete",
      danger: true,
      onConfirm: () =>
        withLock("Deleting branch…", async () => {
          try {
            record(path, await deleteBranch(path, ref.short, false));
          } catch (e) {
            // Usually unmerged commits. Show git's reason and offer to force it.
            openDialog({
              title: `${ref.short} wasn't deleted`,
              message: <pre className="git-output">{String(e)}</pre>,
              confirmLabel: "Delete anyway",
              danger: true,
              onConfirm: () =>
                withLock("Deleting branch…", async () => {
                  try {
                    record(path, await deleteBranch(path, ref.short, true));
                  } catch (e2) {
                    return String(e2);
                  }
                  await load(path, true, true);
                }),
            });
            return;
          }
          await load(path, true, true);
        }),
    };
    openDialog(spec);
  }

  function doFetch() {
    void runGit("Fetching…", fetchAll, { onSuccess: () => setLastFetch(Date.now()) });
  }

  function doPull(mode: PullMode) {
    void runGit("Pulling…", (path) => pull(path, mode), { onSuccess: () => setLastFetch(Date.now()) });
  }

  function changePullMode(mode: PullMode) {
    setPullMode(mode);
    try {
      localStorage.setItem(PULL_MODE_KEY, mode);
    } catch {
      // Not remembered; fine.
    }
  }

  function doPush() {
    void runGit("Pushing…", (path) => push(path, false, null), {
      followUp: (message) => (looksRejected(message) ? { label: "Force push…", run: confirmForcePush } : undefined),
    });
  }

  function confirmForcePush() {
    const branch = status?.headBranch ?? repo?.headBranch;
    if (!branch) return;
    openDialog({
      title: `Force push ${branch}?`,
      message: (
        <>
          Replaces the branch that <code>{branch}</code> pushes to with your local one, dropping commits there that
          aren't in yours. It uses <code>--force-with-lease</code>, so it still refuses if the remote has commits you
          haven't fetched.
        </>
      ),
      confirmLabel: "Force push",
      danger: true,
      onConfirm: () => {
        if (operation.current) return BUSY_MESSAGE;
        // Pushes only if this is still the checked-out branch.
        void runGit("Force pushing…", (path) => push(path, true, branch));
      },
    });
  }

  // ---------- Merge and rebase ----------

  /** Why merging or rebasing can't start now, or null if it can. */
  function integrationBlocked(): string | null {
    if (busy !== null) return "Another git operation is running";
    const op = status?.operation;
    if (op) return `Finish or abort the ${op.kind} in progress first`;
    return null;
  }

  /** Shows "nothing to do" when that's what happened, and passes on how to undo it. */
  function reportOutcome({ outcome, step }: Integration, upToDate: string): UndoStep | null {
    // Conflicts show in their own banner once the status reloads.
    setNotice(outcome.kind === "up-to-date" ? upToDate : null);
    return step;
  }

  function runRefAction(action: RefAction) {
    setNotice(null);
    // Git refuses with uncommitted changes; offer to stash them.
    const followUp = (message: string) =>
      /uncommitted changes/.test(message) ? { label: "Stash changes…", run: stashChanges } : undefined;
    if (action.op === "merge") {
      const source = repoRef.current?.refs.find((r) => r.name === action.source)?.short ?? action.source;
      void runGit(
        `Merging ${source} into ${action.into}…`,
        async (path) =>
          reportOutcome(
            await mergeBranch(path, action.source, action.into, action.noFf),
            `${action.into} already has every commit in ${source}.`,
          ),
        { selectHead: true, followUp },
      );
    } else {
      const onto = repoRef.current?.refs.find((r) => r.name === action.onto)?.short ?? action.onto;
      void runGit(
        `Rebasing ${action.branch} onto ${onto}…`,
        async (path) =>
          reportOutcome(
            await rebaseBranch(path, action.branch, action.onto),
            `${action.branch} is already on top of ${onto}.`,
          ),
        { selectHead: true, followUp },
      );
    }
  }

  function refActionItems(actions: RefAction[]): MenuItem[] {
    const blocked = integrationBlocked();
    return actions.map((a) => ({
      label: a.label,
      title: blocked ?? a.title,
      disabled: blocked !== null,
      onSelect: () => runRefAction(a),
    }));
  }

  /** A branch or tag was dragged onto another: offer to merge or rebase. */
  function dropRef(source: RefInfo, targetName: string, at: { x: number; y: number }) {
    const current = repoRef.current;
    const target = current?.refs.find((r) => r.name === targetName);
    if (!current || !target) return;
    const actions = dropActions(source, target, status?.headBranch ?? current.headBranch);
    setMenu({
      x: at.x,
      y: at.y,
      items:
        actions.length > 0
          ? refActionItems(actions)
          : [
              {
                label: `Drop ${source.short} on a local branch to merge it`,
                disabled: true,
                onSelect: () => {},
              },
            ],
    });
  }

  function startDrag(e: React.PointerEvent, ref: RefInfo) {
    startRefDrag(e, ref.name, ref.short, (target, at) => dropRef(ref, target, at));
  }

  /** Continues, skips a commit of, or (after asking) aborts the stopped merge or rebase. */
  function stepOperation(step: OperationStep) {
    const op = status?.operation;
    if (!op) return;
    setNotice(null);
    const labels = { continue: "Continuing", skip: "Skipping commit", abort: "Aborting" };
    const run = () =>
      runGit(`${labels[step]} ${op.kind}…`, (path) => resolveOperation(path, op.kind, step).then((r) => r.step), {
        selectHead: true,
      });
    if (step !== "abort") return void run();
    openDialog({
      title: `Abort the ${op.kind}?`,
      message:
        op.kind === "merge"
          ? "Puts the branch and your files back as they were before the merge. Conflicts you've resolved are lost."
          : "Puts the branch back where it was before the rebase. Commits already replayed and conflicts you've resolved are lost.",
      confirmLabel: `Abort ${op.kind}`,
      danger: true,
      onConfirm: () => {
        if (operation.current) return BUSY_MESSAGE;
        void run();
      },
    });
  }

  // ---------- Undo and redo ----------

  /**
   * Undoes the last change, or redoes the last undone one. With `expected`,
   * only if that's still the step next in line (a confirmation may have sat
   * open meanwhile). `force` discards uncommitted changes in the way.
   */
  function undoOrRedo(direction: "undo" | "redo", force = false, expected?: UndoStep) {
    const path = repo?.path ?? null;
    const step = nextStep(historyRef.current, path, direction);
    if (!path || !step || (expected && step !== expected)) return;
    const what = describeStep(step);
    const run = direction === "undo" ? undoStep : redoStep;
    void runGit(`${direction === "undo" ? "Undoing" : "Redoing"} ${what}…`, (p) => run(p, step, force), {
      selectHead: true,
      onSuccess: () => setHistory((h) => (direction === "undo" ? afterUndo : afterRedo)(h, path, step)),
      onError: (message) => {
        // The repository moved on outside the app: the other steps were
        // recorded against the old state too.
        if (message.startsWith(STALE_UNDO)) setHistory(EMPTY_HISTORY);
      },
      followUp: (message) =>
        message.startsWith(UNDO_LOCAL_CHANGES)
          ? { label: `Discard changes and ${direction}…`, run: () => confirmForced(direction, step) }
          : undefined,
    });
  }

  function confirmForced(direction: "undo" | "redo", step: UndoStep) {
    const verb = direction === "undo" ? "Undo" : "Redo";
    openDialog({
      title: `${verb} ${describeStep(step)} and discard changes?`,
      message:
        "Your uncommitted changes to tracked files are thrown away, and untracked files in the way are " +
        "overwritten. This can't be undone.",
      confirmLabel: `Discard and ${direction}`,
      danger: true,
      onConfirm: () => {
        if (operation.current) return BUSY_MESSAGE;
        undoOrRedo(direction, true, step);
      },
    });
  }

  /** Whether the conflict editor on screen has choices not saved yet. */
  const conflictEdited = useRef(false);
  const setConflictEdited = useCallback((edited: boolean) => {
    conflictEdited.current = edited;
  }, []);

  /** Runs `go`, which leaves the conflict editor, asking first if that would lose unsaved choices. */
  function leaveConflict(go: () => void) {
    if (!conflictEdited.current) return go();
    openDialog({
      title: "Leave without saving?",
      message: "Your choices in the conflict editor aren't saved yet.",
      confirmLabel: "Leave",
      danger: true,
      onConfirm: () => go(),
    });
  }

  /** Opens a file in the diff view or the conflict editor, asking first if that loses unsaved choices. */
  function openWorkingFile(target: DiffTarget) {
    const same = diffTarget?.kind === "working" && target.kind === "working" && diffTarget.file === target.file;
    if (same) openDiff(target);
    else leaveConflict(() => openDiff(target));
  }

  /** Opens a conflicted file in the conflict editor, with the working changes alongside. */
  function showConflict(file: string) {
    openWorkingFile({ kind: "working", file, oldFile: null, source: "unstaged" });
    setWipSelected(true);
  }

  /**
   * After `resolved` is saved: opens the next file still in conflict, or goes
   * back to the graph. Only if its editor is still open; a save that finishes
   * after the user went elsewhere leaves them there.
   */
  function showNextConflict(resolved: string) {
    conflictEdited.current = false;
    const left = status?.conflicted.map((e) => e.path).filter((p) => p !== resolved) ?? [];
    const after = left.find((p) => p > resolved) ?? left[0];
    setDiffTarget((t) =>
      t?.kind === "working" && t.file === resolved
        ? after
          ? { kind: "working", file: after, oldFile: null, source: "unstaged" }
          : null
        : t,
    );
  }

  // ---------- Stashes ----------

  function stashChanges() {
    if (!repo) return;
    const path = repo.path;
    openDialog({
      title: "Stash changes",
      message: "Saves your staged and unstaged changes, then resets the working tree to the last commit.",
      input: { value: "", placeholder: "Message (optional)", optional: true },
      checkbox: { label: "Include untracked files", checked: true },
      confirmLabel: "Stash",
      onConfirm: (message, untracked) =>
        withLock("Stashing…", async () => {
          try {
            await stashPush(path, message, untracked);
          } catch (e) {
            // Git may have changed something before it failed.
            await load(path, true, true);
            return String(e);
          }
          await load(path, true, true);
        }),
    });
  }

  function applyStash(stash: StashInfo, pop: boolean) {
    void runGit(pop ? "Popping stash…" : "Applying stash…", (path) => stashApply(path, stash.name, stash.id, pop));
  }

  function dropStash(stash: StashInfo) {
    if (!repo) return;
    const path = repo.path;
    openDialog({
      title: `Drop ${stash.name}?`,
      message: (
        <>
          Deletes the stash <q>{stash.message}</q> and the changes in it. This can't be undone.
        </>
      ),
      confirmLabel: "Drop",
      danger: true,
      onConfirm: () =>
        withLock("Dropping stash…", async () => {
          try {
            await stashDrop(path, stash.name, stash.id);
          } catch (e) {
            return String(e);
          }
          await load(path, true, true);
        }),
    });
  }

  function stashMenu(e: React.MouseEvent, stash: StashInfo) {
    e.preventDefault();
    const idle = busy === null;
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        { label: "Apply", disabled: !idle, onSelect: () => applyStash(stash, false) },
        { label: "Pop (apply, then drop)", disabled: !idle, onSelect: () => applyStash(stash, true) },
        "separator",
        { label: "Drop…", danger: true, disabled: !idle, onSelect: () => dropStash(stash) },
      ],
    });
  }

  // ---------- Worktrees ----------

  function openWorktreeDialog(initial: WorktreeDialogInitial = {}) {
    if (!repo || repo.commits.length === 0) return;
    setMenu(null);
    setWorktreeDialog(initial);
  }

  /** Makes the worktree the dialog asked for. Resolves with an error to show in the dialog. */
  function createWorktree(job: NewWorktree): Promise<string | void> {
    const path = repo?.path;
    if (!path) return Promise.resolve();
    return withLock("Adding worktree…", async () => {
      let dest: string;
      try {
        dest = await addWorktree(path, job);
      } catch (e) {
        // A failing hook can leave the worktree made; show it if so.
        await load(path, true, true);
        return String(e);
      }
      await load(path, true, true);
      if (job.open) void openPath(dest);
    });
  }

  function openWorktree(worktree: WorktreeInfo) {
    if (cantOpen(worktree) === null) void openPath(worktree.path);
  }

  function worktreeMenu(e: React.MouseEvent, worktree: WorktreeInfo) {
    e.preventDefault();
    const idle = busy === null;
    const name = folderName(worktree.path);
    const items: MenuItem[] = [
      {
        label: "Open in a new tab",
        disabled: cantOpen(worktree) !== null,
        title: cantOpen(worktree) ?? undefined,
        onSelect: () => openWorktree(worktree),
      },
    ];
    if (!worktree.main) {
      items.push(
        "separator",
        worktree.locked !== null
          ? {
              label: "Unlock",
              disabled: !idle,
              onSelect: () => void runGit(`Unlocking ${name}…`, (path) => unlockWorktree(path, worktree.path)),
            }
          : { label: "Lock…", disabled: !idle, onSelect: () => lockWorktreeDialog(worktree) },
        {
          label: "Remove…",
          danger: true,
          disabled: !idle || cantRemove(worktree) !== null,
          title: cantRemove(worktree) ?? undefined,
          onSelect: () => removeWorktreeDialog(worktree),
        },
      );
    }
    if (repo?.worktrees.some((w) => w.prunable !== null && w.locked === null)) {
      items.push("separator", {
        label: "Clean up missing worktrees",
        disabled: !idle,
        title: "Forgets worktrees whose folders are gone. Locked ones are kept.",
        onSelect: () => void runGit("Cleaning up worktrees…", pruneWorktrees),
      });
    }
    setMenu({ x: e.clientX, y: e.clientY, items });
  }

  function lockWorktreeDialog(worktree: WorktreeInfo) {
    if (!repo) return;
    const path = repo.path;
    openDialog({
      title: `Lock ${folderName(worktree.path)}`,
      message:
        "A locked worktree isn't cleaned up when its folder goes missing, as on a drive that isn't always connected.",
      input: { value: "", placeholder: "Reason (optional)", optional: true },
      confirmLabel: "Lock",
      onConfirm: (reason) =>
        withLock("Locking worktree…", async () => {
          try {
            await lockWorktree(path, worktree.path, reason);
          } catch (e) {
            return String(e);
          }
          await load(path, true, true);
        }),
    });
  }

  function removeWorktreeDialog(worktree: WorktreeInfo) {
    if (!repo) return;
    const path = repo.path;
    const name = folderName(worktree.path);
    const remove = (force: boolean) =>
      withLock("Removing worktree…", async () => {
        try {
          await removeWorktree(path, worktree.path, force);
        } catch (e) {
          if (force) return String(e);
          // Usually uncommitted changes. Show git's reason and offer to force it.
          openDialog({
            title: `${name} wasn't removed`,
            message: (
              <>
                <pre className="git-output">{String(e)}</pre>
                Removing it anyway deletes its uncommitted changes and untracked files.
              </>
            ),
            confirmLabel: "Remove anyway",
            danger: true,
            onConfirm: () => remove(true),
          });
          return;
        }
        await load(path, true, true);
      });
    openDialog({
      title: `Remove worktree ${name}?`,
      message: (
        <>
          Deletes the folder <code>{worktree.path}</code>.
          {worktree.branch ? (
            <>
              {" "}
              The branch <code>{worktree.branch}</code> stays.
            </>
          ) : null}
        </>
      ),
      confirmLabel: "Remove",
      danger: true,
      onConfirm: () => remove(false),
    });
  }

  // ---------- Submodules ----------

  function openSubmodule(sub: SubmoduleInfo) {
    if (repo && sub.checkedOut) void openPath(submoduleFolder(repo.path, sub));
  }

  /** Sets up the submodules at `paths` if needed and checks out their recorded commits. */
  function updateSubs(subs: SubmoduleInfo[]) {
    if (subs.length === 0) return;
    const label = subs.length === 1 ? `Updating ${subs[0].path}…` : "Updating submodules…";
    void runGit(label, (path) =>
      updateSubmodules(
        path,
        subs.map((s) => s.path),
      ),
    );
  }

  function submoduleMenu(e: React.MouseEvent, sub: SubmoduleInfo) {
    e.preventDefault();
    const idle = busy === null;
    const behind = outOfStep(repo?.submodules ?? []);
    const items: MenuItem[] = [
      {
        label: "Open in a new tab",
        disabled: !sub.checkedOut,
        title: sub.checkedOut ? undefined : "Set it up first",
        onSelect: () => openSubmodule(sub),
      },
      "separator",
      sub.state === "notSetUp"
        ? {
            label: "Set up",
            disabled: !idle || !sub.recorded,
            title: sub.recorded ? "Clones it and checks out the recorded commit" : "No commit is recorded for it",
            onSelect: () => updateSubs([sub]),
          }
        : {
            label: "Check out the recorded commit",
            disabled: !idle || sub.state !== "moved",
            title:
              sub.state === "moved"
                ? "Puts it back at the commit this repository records. Commits made inside it stay there."
                : sub.state === "conflicted"
                  ? "Check out the commit you want inside it, then stage it"
                  : "It's at the recorded commit already",
            onSelect: () => updateSubs([sub]),
          },
    ];
    if (behind.length > 1) {
      items.push({
        label: `Set up and update all ${behind.length}`,
        disabled: !idle,
        onSelect: () => updateSubs(behind),
      });
    }
    items.push("separator", {
      label: "Sync URLs from .gitmodules",
      disabled: !idle,
      title: "Copies each submodule's URL from .gitmodules into this repository's settings",
      onSelect: () => void runGit("Syncing submodule URLs…", syncSubmodules),
    });
    setMenu({ x: e.clientX, y: e.clientY, items });
  }

  function openSubmoduleDialog() {
    setMenu(null);
    setSubmoduleDialog(true);
  }

  function createSubmodule(url: string, folder: string): Promise<string | void> {
    const path = repo?.path;
    if (!path) return Promise.resolve();
    return withLock("Adding submodule…", async () => {
      try {
        await addSubmodule(path, url, folder);
      } catch (e) {
        return String(e);
      }
      await load(path, true, true);
    });
  }

  // ---------- File history and blame ----------

  function showFileView(view: FileView) {
    leaveConflict(() => {
      setDiffTarget(null);
      setFileView(view);
    });
  }

  /** Opens a file's diff from a panel, leaving any history or blame behind. */
  function openDiff(target: DiffTarget) {
    setFileView(null);
    setDiffTarget(target);
  }

  /** Shows a commit from a file's history or blame in the graph, if the graph has it. */
  function jumpFromFileView(id: string) {
    if (rowById.has(id)) jumpTo(id);
    else setNotice(`Commit ${shortId(id)} isn't among the commits loaded in the graph.`);
  }

  /**
   * A file row's right-click menu. `file` names the file, with its name in
   * HEAD if that differs; `rev` is the commit to blame in, or null for the
   * working folder.
   */
  function fileMenu(
    e: React.MouseEvent,
    file: Pick<FileView, "file" | "historyFile">,
    rev: string | null,
    canBlame: boolean,
    hasHistory = true,
  ) {
    e.preventDefault();
    const pattern = suggestedPattern(file.file);
    const trackedWith = trackedBy(repo?.lfs.patterns ?? [], file.file);
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        {
          label: "File history",
          disabled: !hasHistory,
          onSelect: () => showFileView({ ...file, mode: "history", rev: null }),
        },
        {
          label: rev ? "Blame this version" : "Blame",
          disabled: !canBlame,
          title: canBlame ? undefined : "This version has no committed lines to blame",
          onSelect: () => showFileView({ ...file, mode: "blame", rev }),
        },
        "separator",
        {
          label: `Track ${pattern} with Git LFS…`,
          disabled: trackedWith !== undefined,
          title: trackedWith ? `Already stored with Git LFS (${trackedWith})` : undefined,
          onSelect: () => trackWithLfs(pattern),
        },
      ],
    });
  }

  // ---------- Git LFS ----------

  /** Asks for a pattern to store with Git LFS, starting from `pattern`. */
  function trackWithLfs(pattern = "") {
    if (!repo) return;
    const path = repo.path;
    openDialog({
      title: "Track with Git LFS",
      message: (
        <>
          Files matching the pattern are stored with Git LFS from their next commit. NachoGit adds it to{" "}
          <code>.gitattributes</code>, which you then commit. Files already committed stay in the history as they are.
        </>
      ),
      input: { value: pattern, placeholder: "*.psd" },
      confirmLabel: "Track",
      onConfirm: (value) =>
        withLock("Tracking with Git LFS…", async () => {
          try {
            await lfsTrack(path, value);
          } catch (e) {
            return String(e);
          }
          await load(path, true, true);
        }),
    });
  }

  function setUpLfs() {
    void runGit("Setting up Git LFS…", lfsSetUp);
  }

  function refMenu(e: React.MouseEvent, ref: RefInfo) {
    e.preventDefault();
    const headBranch = status?.headBranch ?? repo?.headBranch;
    const isHead = ref.kind === "local" && ref.short === headBranch;
    // Checked out in another worktree, so git won't check it out here too.
    const elsewhere =
      ref.kind === "local" && !isHead ? worktreeWithBranch(repo?.worktrees ?? [], ref.short) : undefined;
    const items: MenuItem[] = [
      {
        label:
          ref.kind === "remote"
            ? `Check out ${remoteBranchName(ref)}`
            : ref.kind === "tag"
              ? "Check out (detached HEAD)"
              : "Check out",
        disabled: isHead || elsewhere !== undefined,
        title: elsewhere ? `Checked out in ${elsewhere.path}` : undefined,
        onSelect: () => checkoutRef(ref),
      },
      elsewhere
        ? {
            label: `Open worktree ${folderName(elsewhere.path)}`,
            disabled: cantOpen(elsewhere) !== null,
            title: cantOpen(elsewhere) ?? elsewhere.path,
            onSelect: () => openWorktree(elsewhere),
          }
        : {
            label: ref.kind === "tag" ? "New worktree here…" : "Check out in a new worktree…",
            disabled: isHead,
            title: isHead ? "It's checked out here" : undefined,
            onSelect: () =>
              openWorktreeDialog(
                ref.kind === "local"
                  ? { branch: ref.short }
                  : {
                      // A new branch named after a remote branch tracks it; a tag only gives the start.
                      branch: ref.kind === "remote" ? remoteBranchName(ref) : undefined,
                      start: { rev: ref.name, label: ref.short },
                    },
              ),
          },
      { label: "Create branch here…", onSelect: () => newBranch({ id: ref.target, label: ref.short }) },
    ];
    const integrate = branchActions(ref, headBranch ?? null);
    if (integrate.length > 0) items.push("separator", ...refActionItems(integrate));
    if (ref.kind === "local") {
      items.push({ label: "Rename…", onSelect: () => renameRef(ref) }, "separator", {
        label: "Delete…",
        danger: true,
        disabled: isHead,
        title: isHead ? "Check out another branch first" : undefined,
        onSelect: () => deleteRef(ref),
      });
    }
    setMenu({ x: e.clientX, y: e.clientY, items });
  }

  /** Why the commits after `id` can't be edited now, or null if they can. */
  function editCommitsBlocked(id: string): string | null {
    if (!repo) return "No repository is open";
    const blocked = integrationBlocked();
    if (blocked) return blocked;
    if (!(status?.headBranch ?? repo.headBranch)) return "Check out a branch first";
    if (id === repo.headId) return "There are no commits after this one on the branch";
    return null;
  }

  /** Opens the rebase editor for the commits after `id` on the branch checked out. */
  async function editCommitsAfter(id: string) {
    const path = repo?.path;
    if (!path || editCommitsBlocked(id)) return;
    setNotice(null);
    const st = status;
    const tracked =
      st && (st.staged.length > 0 || st.conflicted.length > 0 || st.unstaged.some((f) => f.status !== "untracked"));
    if (tracked) {
      setError("You have uncommitted changes. Commit or stash them first, then edit commits.", {
        label: "Stash changes…",
        run: stashChanges,
      });
      return;
    }
    // Only the latest request counts, so the list and its base come from one plan.
    const request = ++planRequest.current;
    try {
      const plan = await rebasePlan(path, id);
      if (request === planRequest.current && path === activePath.current) setRebasing({ path, plan });
    } catch (e) {
      if (request === planRequest.current && path === activePath.current) setError(e);
    }
  }

  function startRebase(todo: TodoItem[]) {
    const current = rebasing;
    setRebasing(null);
    if (!current || current.path !== repo?.path) return;
    const { branch, base } = current.plan;
    void runGit(
      `Rebasing ${branch}…`,
      async (path) => reportOutcome(await rebaseInteractive(path, branch, base, todo), `${branch} is unchanged.`),
      {
        selectHead: true,
        followUp: (message) =>
          /uncommitted changes/.test(message) ? { label: "Stash changes…", run: stashChanges } : undefined,
      },
    );
  }

  function commitMenu(e: React.MouseEvent, index: number) {
    e.preventDefault();
    const c = repo?.commits[index];
    if (!repo || !c) return;
    const headBranch = status?.headBranch ?? repo.headBranch;
    const here = repo.refs.filter((r) => r.target === c.id && r.kind !== "tag");
    const localNames = new Set(here.filter((r) => r.kind === "local").map((r) => r.short));
    // A remote branch with a local branch of the same name here would just
    // switch to that local branch, so list it once.
    const refs = here.filter((r) => r.kind === "local" || !localNames.has(remoteBranchName(r)));
    const items: MenuItem[] = [
      { label: "Create branch here…", onSelect: () => newBranch({ id: c.id, label: shortId(c.id) }) },
      {
        label: "New worktree here…",
        onSelect: () => openWorktreeDialog({ start: { rev: c.id, label: shortId(c.id) } }),
      },
      ...refs
        .filter((r) => !(r.kind === "local" && r.short === headBranch))
        .map((r) => ({ label: `Check out ${r.short}`, onSelect: () => checkoutRef(r) })),
      {
        label: "Check out this commit (detached HEAD)",
        disabled: c.id === repo.headId && !headBranch,
        onSelect: () => checkoutCommit(c),
      },
      "separator",
      {
        label: "Edit commits after this one…",
        title: editCommitsBlocked(c.id) ?? "Reorder, reword, squash or drop the commits after this one",
        disabled: editCommitsBlocked(c.id) !== null,
        onSelect: () => void editCommitsAfter(c.id),
      },
    ];
    setMenu({ x: e.clientX, y: e.clientY, items });
  }

  // ---------- Command palette ----------

  // What the palette chose, run once it has closed and handed focus back.
  const paletteRun = useRef<(() => void) | null>(null);
  const closePalette = useCallback((run?: () => void) => {
    paletteRun.current = run ?? null;
    setPaletteOpen(false);
  }, []);
  useEffect(() => {
    if (paletteOpen) return;
    const run = paletteRun.current;
    paletteRun.current = null;
    run?.();
  }, [paletteOpen]);

  function openPalette() {
    if (opening || document.querySelector('[aria-modal="true"]')) return;
    setMenu(null);
    setPaletteOpen(true);
  }

  // ⌘K (Ctrl+K elsewhere) in the tab on screen.
  useEffect(() => {
    if (!active || opening) return;
    const onKey = (e: KeyboardEvent) => {
      const mod = IS_MAC ? e.metaKey : e.ctrlKey;
      if (!mod || e.altKey || e.shiftKey || e.key.toLowerCase() !== "k") return;
      if (document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      setMenu(null);
      setPaletteOpen(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, opening]);

  const themeState = useContext(ThemeContext);
  const paletteContext: CommandContext | null = paletteOpen
    ? {
        repo,
        status,
        idle: repo !== null && busy === null && opening === null,
        pullMode,
        recent,
        nextUndo: nextStep(history, repo?.path ?? null, "undo"),
        nextRedo: nextStep(history, repo?.path ?? null, "redo"),
        fetch: doFetch,
        pull: (mode) => {
          changePullMode(mode);
          doPull(mode);
        },
        push: doPush,
        newBranch: () => newBranch(),
        newWorktree: () => openWorktreeDialog(),
        updateSubmodules: updateSubs,
        addSubmodule: openSubmoduleDialog,
        trackWithLfs: () => trackWithLfs(),
        pullLfs: () => void runGit("Downloading Git LFS files…", lfsPull),
        stash: stashChanges,
        applyStash,
        undo: () => undoOrRedo("undo"),
        redo: () => undoOrRedo("redo"),
        showChanges,
        searchCommits: () => {
          const input = document.querySelector<HTMLInputElement>(".shell:not([hidden]) .search input");
          input?.focus();
          input?.select();
        },
        reload: () => repo && void load(repo.path, true),
        open: chooseRepo,
        openPath: (p) => void openPath(p),
        clone: () => openCloneDialog(),
        checkout: checkoutRef,
        theme: themeState.choice,
        setTheme: themeState.setChoice,
      }
    : null;

  /** Opens a file's history or blame from the palette, as it is in the working folder. */
  function fileFromPalette(file: string, blame: boolean) {
    setDiffTarget(null);
    setFileView({ file, mode: blame ? "blame" : "history", rev: null });
  }

  return (
    <TabActive.Provider value={active}>
      <div className={`shell${repo ? "" : " no-repo"}`} hidden={!active}>
        <Toolbar
          repo={repo}
          status={status}
          busy={busy}
          opening={opening !== null}
          pullMode={pullMode}
          recent={recent}
          search={{ query, onQuery: searchFor, onStep: stepToMatch, matches: matches.length, current: matchPos }}
          nextUndo={nextStep(history, repo?.path ?? null, "undo")}
          nextRedo={nextStep(history, repo?.path ?? null, "redo")}
          onUndo={() => undoOrRedo("undo")}
          onRedo={() => undoOrRedo("redo")}
          onOpen={chooseRepo}
          onOpenPath={openPath}
          onClone={() => openCloneDialog()}
          onCheckoutBranch={(name) => {
            const ref = repo?.refs.find((r) => r.kind === "local" && r.short === name);
            if (ref) checkoutRef(ref);
          }}
          onRefresh={() => repo && void load(repo.path, true)}
          onPull={doPull}
          onPullModeChange={changePullMode}
          onFetch={doFetch}
          onPush={doPush}
          onBranch={() => newBranch()}
          onStash={stashChanges}
          onApplyStash={applyStash}
          onMenu={setMenu}
          onPalette={openPalette}
        />

        <div className="banners">
          {status?.operation && (
            <OperationBanner
              operation={status.operation}
              conflicted={status.conflicted.map((e) => e.path)}
              busy={busy !== null}
              onStep={stepOperation}
              onShowFile={showConflict}
            />
          )}
          {repo &&
            (repo.lfs.state === "notInstalled" || repo.lfs.state === "notSetUp") &&
            lfsDismissed !== repo.path && (
              <LfsBanner
                state={repo.lfs.state}
                busy={busy !== null}
                onSetUp={setUpLfs}
                onDismiss={() => setLfsDismissed(repo.path)}
              />
            )}
          {notice && (
            <div className="notice-banner" role="status">
              <span>{notice}</span>
              <div className="banner-actions">
                <button className="link" onClick={() => setNotice(null)}>
                  Dismiss
                </button>
              </div>
            </div>
          )}
          {error && (
            <div className="error-banner" role="alert">
              <pre className="git-output">{error.message}</pre>
              <div className="banner-actions">
                {error.action && (
                  <button
                    className="link"
                    disabled={busy !== null}
                    onClick={() => {
                      const run = error.action?.run;
                      setError(null);
                      run?.();
                    }}
                  >
                    {error.action.label}
                  </button>
                )}
                <button className="link" onClick={() => setError(null)}>
                  Dismiss
                </button>
              </div>
            </div>
          )}
        </div>

        {repo ? (
          <>
            <Sidebar
              repo={repo}
              headBranch={status?.headBranch ?? repo.headBranch}
              ahead={status?.ahead ?? 0}
              onJump={(id) => leaveConflict(() => jumpTo(id))}
              onCheckout={checkoutRef}
              onRefMenu={refMenu}
              onStashMenu={stashMenu}
              onRefDragStart={startDrag}
              onNewBranch={() => newBranch()}
              onStash={dirty && busy === null && repo.headId !== null ? stashChanges : undefined}
              onOpenWorktree={openWorktree}
              onWorktreeMenu={worktreeMenu}
              onNewWorktree={repo.commits.length > 0 ? () => openWorktreeDialog() : undefined}
              onSubmoduleMenu={submoduleMenu}
              onAddSubmodule={repo.headId !== null ? openSubmoduleDialog : undefined}
            />
            <main className="graph">
              {diffTarget?.kind === "working" && status?.conflicted.some((e) => e.path === diffTarget.file) ? (
                <ConflictView
                  key={diffTarget.file}
                  repoPath={repo.path}
                  file={diffTarget.file}
                  operation={status.operation?.kind ?? null}
                  onClose={() => setDiffTarget(null)}
                  onResolved={showNextConflict}
                  onChanged={refreshStatus}
                  gitBusy={busy !== null}
                  withLock={withLock}
                  onConfirm={openDialog}
                  onEditedChange={setConflictEdited}
                />
              ) : diffTarget ? (
                <DiffView
                  repoPath={repo.path}
                  target={diffTarget}
                  onClose={() => setDiffTarget(null)}
                  onChanged={refreshStatus}
                  gitBusy={busy !== null}
                  withLock={withLock}
                  onConfirm={openDialog}
                  onFileView={showFileView}
                  onOpenSubmodule={
                    // Only one that's set up has a folder to open.
                    repo.submodules.some((s) => s.path === diffTarget.file && s.checkedOut)
                      ? (file) => {
                          const sub = repo.submodules.find((s) => s.path === file);
                          if (sub) openSubmodule(sub);
                        }
                      : undefined
                  }
                />
              ) : fileView ? (
                <FileHistoryView
                  repoPath={repo.path}
                  view={fileView}
                  onChange={setFileView}
                  onClose={() => setFileView(null)}
                  onJump={jumpFromFileView}
                  onChanged={refreshStatus}
                  gitBusy={busy !== null}
                  withLock={withLock}
                  onConfirm={openDialog}
                />
              ) : repo.commits.length === 0 && !dirty ? (
                <p className="empty muted">This repository has no commits yet.</p>
              ) : (
                <CommitGraph
                  repo={repo}
                  wip={dirty && status ? changeKinds(status) : null}
                  selected={displaySelected}
                  onSelect={selectDisplayRow}
                  scrollRequest={scrollRequest && { ...scrollRequest, index: scrollRequest.index + offset }}
                  onCheckoutRef={checkoutRef}
                  onRefMenu={refMenu}
                  onCommitMenu={commitMenu}
                  onRefDragStart={startDrag}
                  onOpenChanges={showChanges}
                />
              )}
            </main>
            {wipSelected && status ? (
              <StagingPanel
                repoPath={repo.path}
                headId={repo.headId}
                headBranch={repo.headBranch}
                status={status}
                openFile={diffTarget}
                onOpenFile={openWorkingFile}
                onFileMenu={(e, entry) => {
                  const renamed = entry.status === "renamed" || entry.status === "copied";
                  fileMenu(
                    e,
                    { file: entry.path, historyFile: renamed ? entry.oldPath : null },
                    null,
                    !["untracked", "added", "deleted", "conflicted", "renamed", "copied"].includes(entry.status),
                    entry.status !== "untracked" && entry.status !== "added",
                  );
                }}
                onChanged={refreshStatus}
                onCommitted={(step) => {
                  record(repo.path, step);
                  return load(repo.path);
                }}
                gitBusy={busy !== null}
                withLock={withLock}
                onConfirm={openDialog}
                onDiscarded={(files) =>
                  setDiffTarget((t) => (t?.kind === "working" && files.includes(t.file) ? null : t))
                }
                draft={draft}
                onDraftChange={setDraft}
              />
            ) : (
              <DetailsPanel
                details={details}
                loading={detailsLoading}
                error={detailsError}
                onJump={jumpTo}
                openPath={diffTarget?.kind === "commit" ? diffTarget.file : null}
                onOpenFile={(f) =>
                  details && openDiff({ kind: "commit", id: details.id, file: f.path, oldFile: f.oldPath })
                }
                // The commit whose files are listed, which may not be the one just selected.
                onFileMenu={(e, f) => details && fileMenu(e, { file: f.path }, details.id, f.status !== "deleted")}
              />
            )}
            <PanelResizer />
            <StatusBar repo={repo} status={status} lastFetch={lastFetch} onShowChanges={showChanges} />
          </>
        ) : (
          <main className="welcome">
            <h1>
              Nacho <span className="brand">average</span> Git client.
            </h1>
            {cloning ? (
              <div className="clone-progress" role="status">
                <div>
                  Cloning <strong>{cloning.job.name}</strong> <span className="muted">into {cloning.job.parent}</span>
                </div>
                <progress max={100} value={cloning.progress?.percent ?? undefined} aria-label="Clone progress" />
                <div className="muted clone-line">{cloning.progress?.text ?? "Starting…"}</div>
                <button className="secondary" onClick={cloning.cancel}>
                  Cancel
                </button>
              </div>
            ) : (
              <>
                <div className="welcome-actions">
                  <button className="primary" onClick={chooseRepo} disabled={opening !== null}>
                    Open a repository
                  </button>
                  <button className="secondary" onClick={() => openCloneDialog()} disabled={opening !== null}>
                    Clone a repository
                  </button>
                </div>
                {recent.length > 0 && (
                  <div className="recent">
                    <h2>Recent</h2>
                    <ul>
                      {recent.map((p) => (
                        <li key={p}>
                          <button className="recent-open" onClick={() => openPath(p)} disabled={opening !== null}>
                            <span className="recent-name">{p.split(/[\\/]/).pop()}</span>
                            <span className="muted">{p}</span>
                          </button>
                          <button className="link" onClick={() => setRecent(forgetRepo(p))} title="Remove from list">
                            ✕
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </>
            )}
          </main>
        )}

        {dialog && <Dialog key={dialog.title} spec={dialog} onClose={() => closeDialog(dialog)} />}
        {rebasing && rebasing.path === repo?.path && (
          <RebaseEditor
            key={`${rebasing.plan.branch} ${rebasing.plan.base}`}
            plan={rebasing.plan}
            onStart={startRebase}
            onClose={() => setRebasing(null)}
          />
        )}
        {worktreeDialog && repo && (
          <WorktreeDialog
            repo={repo}
            initial={worktreeDialog}
            onCreate={createWorktree}
            onClose={() => setWorktreeDialog(null)}
          />
        )}
        {submoduleDialog && <SubmoduleDialog onAdd={createSubmodule} onClose={() => setSubmoduleDialog(false)} />}
        {cloneDialog && <CloneDialog initial={cloneDialog} onClone={startClone} onClose={() => setCloneDialog(null)} />}
        {menu && <ContextMenu spec={menu} onClose={() => setMenu(null)} />}
        {paletteContext && (
          <CommandPalette
            repoPath={repo?.path ?? null}
            context={paletteContext}
            commits={repo?.commits ?? EMPTY_COMMITS}
            onCommit={jumpTo}
            onFile={fileFromPalette}
            onClose={closePalette}
          />
        )}

        {opening && (
          <div className="loading-overlay">
            <div className="loading-card">Opening {opening.split(/[\\/]/).pop()}…</div>
          </div>
        )}
      </div>
    </TabActive.Provider>
  );
}
