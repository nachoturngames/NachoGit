import { openUrl } from "@tauri-apps/plugin-opener";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  ALREADY_REPO,
  addRemote,
  addWorktree,
  checkNewRepo,
  listRefs,
  listSubmodules,
  listWorktrees,
  addSubmodule,
  checkout,
  checkoutPull,
  checkoutRemote,
  cherryPick,
  applyPatch,
  disableSparse,
  exportPatch,
  pickPatchFile,
  setSparse,
  setUpEngine,
  cloneRepo,
  commitDetails,
  compare,
  fixupCommit,
  createBranch,
  createPull,
  createRepo,
  createTag,
  deepen,
  deleteBranch,
  fetchAll,
  INTERNAL_ERROR,
  lfsInfo,
  lfsPull,
  lfsSetUp,
  lfsTrack,
  listLocks,
  lockableFiles,
  lockFile,
  logError,
  markBisect,
  mergeBranch,
  openLogFolder,
  openRepo,
  pickNewRepoFolder,
  pickRepoFolder,
  pruneWorktrees,
  pull,
  pullBranch,
  pullDraft,
  pullPage,
  push,
  rebaseBranch,
  rebaseInteractive,
  rebasePlan,
  redoStep,
  removeWorktree,
  renameBranch,
  repoRoot,
  readIdentity,
  resetBranch,
  restoreStash,
  setIdentity,
  mergePull,
  setUnityMerge,
  startBisect,
  stopBisect,
  resolveOperation,
  revertCommit,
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
  watchRepo,
  workingStatus,
} from "./api";
import { BisectBanner } from "./components/BisectBanner";
import { CloneDialog } from "./components/CloneDialog";
import { CommandPalette } from "./components/CommandPalette";
import { CommitGraph } from "./components/CommitGraph";
import { ContextMenu, type MenuItem, type MenuSpec } from "./components/ContextMenu";
import { DetailsPanel } from "./components/DetailsPanel";
import { Dialog, type DialogSpec } from "./components/Dialog";
import { ComparePanel } from "./components/ComparePanel";
import { PullPanel } from "./components/PullPanel";
import { ConflictResolver, type ResolveRequest } from "./components/ConflictResolver";
import { DiffView } from "./components/DiffView";
import { FileHistoryView } from "./components/FileHistoryView";
import { LfsBanner } from "./components/LfsBanner";
import { NewRepoMessage } from "./components/NewRepoMessage";
import { IdentityDialog } from "./components/IdentityDialog";
import { SparseDialog } from "./components/SparseDialog";
import { EngineBanner } from "./components/EngineBanner";
import { LostCommitsView } from "./components/LostCommitsView";
import { OperationBanner } from "./components/OperationBanner";
import { PanelResizer } from "./components/PanelResizer";
import { PullRequestDialog } from "./components/PullRequestDialog";
import { RebaseEditor } from "./components/RebaseEditor";
import { RemoteDialog } from "./components/RemoteDialog";
import { Sidebar } from "./components/Sidebar";
import { StatusBar } from "./components/StatusBar";
import { SearchStrip } from "./components/SearchStrip";
import { StagingPanel } from "./components/StagingPanel";
import { SubmoduleDialog } from "./components/SubmoduleDialog";
import { TabActive } from "./components/TabActive";
import { TerminalPanel } from "./components/TerminalPanel";
import { TerminalStatus } from "./components/TerminalStatus";
import { Toolbar } from "./components/Toolbar";
import { UnityBanner } from "./components/UnityBanner";
import { WorktreeDialog, type WorktreeDialogInitial } from "./components/WorktreeDialog";
import { AUTO_FETCH_CHOICES, setAutoFetchMinutes, useAutoFetchMinutes } from "./lib/autoFetch";
import { EMPTY_DRAFT, withoutAmend, type CommitDraft } from "./lib/draft";
import { usesConventionalCommits } from "./lib/conventional";
import { useUnity } from "./lib/unity";
import { ENGINE_NAMES, needsSetUp, touchesEngineSettings, useEngines } from "./lib/engines";
import { remoteBranchName, shortId } from "./lib/format";
import { followRange } from "./lib/range";
import { suggestedPattern, trackedBy } from "./lib/lfs";
import { MERGE_LABEL, newPullBlocked, PULL_WORDS, pullNumber, pullsByRef } from "./lib/pulls";
import { forgetRepo, recentRepos, rememberRepo } from "./lib/recent";
import { branchActions, dropActions, type RefAction } from "./lib/refActions";
import { startRefDrag } from "./lib/refDrag";
import type { CommandContext } from "./lib/palette";
import { IS_MAC } from "./lib/platform";
import { SettingsContext } from "./lib/settings";
import { commandsKey } from "./lib/runCommands";
import { stepMatch } from "./lib/search";
import { ThemeContext } from "./lib/theme";
import { changeCount, changeKinds } from "./lib/status";
import { cantOpen, cantRemove, folderName, worktreeWithBranch } from "./lib/worktree";
import { outOfStep, submoduleFolder } from "./lib/submodule";
import { afterRedo, afterUndo, describeStep, EMPTY_HISTORY, nextStep, recordStep, type UndoHistory } from "./lib/undo";
import { changedFileItems, outsideItems } from "./fileActions";
import { lockItems, otherHolder } from "./lockActions";
import { useEditors } from "./lib/editor";
import { remoteItems, tagItems, type ActionHost } from "./remoteActions";
import { useAutoFetch } from "./useAutoFetch";
import { useCi } from "./useCi";
import { useCommitSearch } from "./useCommitSearch";
import { useIssues, usePulls } from "./usePulls";
import { issueBranchName, issueOfBranch } from "./lib/issues";
import { useMenuCommands } from "./useMenuCommands";
import { useTerminals, type ServicesState } from "./useTerminals";
import type {
  CheckoutTarget,
  CloneJob,
  CloneProgress,
  CommitDetails,
  CompareSide,
  CompareSpec,
  CommitRow,
  DiffTarget,
  EngineProject,
  Issue,
  FileView,
  Integration,
  NewPull,
  NewRepo,
  NewWorktree,
  OperationStep,
  PullDraft,
  PullMode,
  FileLock,
  Identity,
  LostCommit,
  MergeMethod,
  PullDetails,
  PullRequest,
  RebasePlan,
  RefInfo,
  RemoteInfo,
  RepoSnapshot,
  ResetMode,
  StashInfo,
  StatusEntry,
  SubmoduleInfo,
  TabTarget,
  TodoItem,
  UndoStep,
  Verdict,
  UpdatedBranch,
  WorkingStatus,
  WorktreeInfo,
} from "./types";

interface Action {
  label: string;
  run: () => void;
}

/** An error to show in the banner, with an optional follow-up such as "Force push…". */
interface AppError {
  message: string;
  action?: Action;
}

/** Something worth saying that isn't an error, with the next steps there are. */
interface Notice {
  message: string;
  actions: Action[];
}

/** Whether a pull only failed because git wants to be told to merge or rebase. */
function wantsMergeOrRebase(message: string): boolean {
  return message.includes("Need to specify how to reconcile divergent branches");
}

/** Whether a fast-forward-only pull failed because both sides have new commits. */
function cantFastForward(message: string): boolean {
  return message.includes("Not possible to fast-forward");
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

/** What to check out for a local branch or a tag. A remote branch is also brought up to date; see checkoutRemote. */
function checkoutTarget(ref: RefInfo): CheckoutTarget {
  if (ref.kind === "local") return { kind: "local", name: ref.short };
  return { kind: "detached", target: ref.name };
}

/** Whether two values read from the backend say the same. */
function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function commitCount(n: number): string {
  return `${n} commit${n === 1 ? "" : "s"}`;
}

const EMPTY_COMMITS: CommitRow[] = [];

const NO_LOCKS: FileLock[] = [];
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
  services: ServicesState;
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
  // How an operation ended, when the graph alone doesn't show it.
  const [notice, setNoticeState] = useState<Notice | null>(null);
  const setNotice = useCallback(
    (message: string | null, ...actions: Action[]) => setNoticeState(message === null ? null : { message, actions }),
    [],
  );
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
  /** The commit the search last stepped to. */
  const [matchId, setMatchId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogSpec | null>(null);
  const [menu, setMenu] = useState<MenuSpec | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [pullMode, setPullMode] = useState<PullMode>(savedPullMode);
  const [recent, setRecent] = useState<string[]>(recentRepos);
  const openSettings = useContext(SettingsContext);
  const [cloneDialog, setCloneDialog] = useState<Partial<CloneJob> | null>(null);
  const [worktreeDialog, setWorktreeDialog] = useState<WorktreeDialogInitial | null>(null);
  const [submoduleDialog, setSubmoduleDialog] = useState(false);
  const [remoteDialog, setRemoteDialog] = useState(false);
  const [identity, setIdentityShown] = useState<{ path: string; now: Identity } | null>(null);
  const [locks, setLocks] = useState<{ path: string; remote: string; list: FileLock[] } | null>(null);
  const [lfsFiles, setLfsFiles] = useState<Set<string> | null>(null);
  const [identityDialog, setIdentityDialog] = useState(false);
  const [sparseDialog, setSparseDialog] = useState(false);
  // A clone of only the files at the top, whose folders are to be picked
  // once its tab is the one shown.
  const [sparsePending, setSparsePending] = useState<string | null>(null);
  const [pullDialog, setPullDialog] = useState<PullDraft | null>(null);
  // The repository whose Git LFS warning was dismissed.
  const [lfsDismissed, setLfsDismissed] = useState<string | null>(null);
  // The interactive rebase being set up, for the repository at `path`.
  const [rebasing, setRebasing] = useState<{ path: string; plan: RebasePlan } | null>(null);
  const planRequest = useRef(0);
  const draftRequest = useRef(0);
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
  // Counts the times files may have changed, so an open diff is read again.
  const [filesVersion, setFilesVersion] = useState(0);
  const [diffTarget, setDiffTarget] = useState<DiffTarget | null>(null);
  /** The conflict resolver's file, while it's open in place of everything else. */
  const [resolving, setResolving] = useState<ResolveRequest | null>(null);
  /** A file's history or blame, shown in place of the graph when no diff is open. */
  const [fileView, setFileView] = useState<FileView | null>(null);
  /** The comparison shown in the side panel, in place of a commit's details. */
  const [comparing, setComparing] = useState<CompareSpec | null>(null);
  /** The pull request shown in the side panel, as it was when it was opened. */
  const [reviewing, setReviewing] = useState<PullRequest | null>(null);
  /** Closes whichever of those two is in the side panel. */
  const closeSide = useCallback(() => {
    setComparing(null);
    setReviewing(null);
  }, []);
  /** The lost commit picked in the list of them, while that's open in place of the graph. */
  const [recovering, setRecovering] = useState<{ id: string | null } | null>(null);
  const pickLost = useCallback((id: string | null) => setRecovering((r) => (r && r.id !== id ? { id } : r)), []);
  const [draft, setDraft] = useState<CommitDraft>(EMPTY_DRAFT);
  const conventional = useMemo(
    () => usesConventionalCommits((repo?.commits ?? []).filter((c) => !c.stash).map((c) => c.summary)),
    [repo?.commits],
  );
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

  // How many loads the user is waiting for, which a reload in place mustn't replace.
  const loading = useRef(0);
  // Something changed while catching up had to wait.
  const missedChange = useRef(false);
  const catchUpRef = useRef(() => {});
  /** Once nothing is in the way any more, catches up with what changed meanwhile. */
  const catchUpIfMissed = useCallback(() => {
    if (missedChange.current && operation.current === null && loading.current === 0) catchUpRef.current();
  }, []);

  // `quiet` reloads after an operation: no "Opening…" overlay, and the
  // operation's own error, if any, stays up. Resolves to the repository's
  // path once it's on screen, or null if it isn't.
  const load = useCallback(
    async (path: string, keepSelection = false, quiet = false): Promise<string | null> => {
      if (quiet && path !== activePath.current) return null;
      if (!quiet) activePath.current = path;
      const seq = ++loadSeq.current;
      loading.current += 1;
      if (!quiet) {
        setOpening(path);
        setError(null);
      }
      try {
        const snap = await openRepo(path);
        if (seq !== loadSeq.current) return null;
        const prev = repoRef.current;
        const keepId = keepSelection && prev ? prev.commits[selectedRef.current]?.id : undefined;
        const keep = keepId ? snap.commits.findIndex((c) => c.id === keepId) : -1;
        const headRow = snap.headId ? snap.commits.findIndex((c) => c.id === snap.headId) : -1;
        const next = keep >= 0 ? keep : headRow >= 0 ? headRow : snap.commits.length > 0 ? 0 : -1;

        const snapStatus = await workingStatus(snap.path).catch(() => null);
        if (seq !== loadSeq.current) return null;

        if (prev?.path !== snap.path) {
          setDraft(EMPTY_DRAFT);
          closeSide();
          setRecovering(null);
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
        return snap.path;
      } catch (e) {
        if (seq === loadSeq.current) {
          setError(e);
          // The open failed, so the repository on screen is still the active one.
          if (!quiet) activePath.current = repoRef.current?.path ?? null;
        }
        return null;
      } finally {
        loading.current -= 1;
        if (seq === loadSeq.current) setOpening(null);
        catchUpIfMissed();
      }
    },
    [setError, catchUpIfMissed, closeSide],
  );

  /**
   * Reads the repository again because something else changed it. The user
   * didn't ask, so everything they're looking at stays: the selected commit
   * or changes, an open diff, the scroll position, and any error.
   */
  const reloadInPlace = useCallback(async (path: string) => {
    if (path !== activePath.current) return;
    if (loading.current > 0) {
      missedChange.current = true;
      return;
    }
    const seq = ++loadSeq.current;
    try {
      const snap = await openRepo(path);
      const snapStatus = await workingStatus(snap.path);
      const prev = repoRef.current;
      if (seq !== loadSeq.current || prev?.path !== snap.path) return;
      // An amend draft was made for the old HEAD and may hold its message.
      if (prev.headId !== snap.headId) setDraft((d) => (d.amend ? withoutAmend(d) : d));
      const was = prev.commits[selectedRef.current]?.id;
      const row = (id: string | null | undefined) => (id ? snap.commits.findIndex((c) => c.id === id) : -1);
      const kept = row(was);
      setRepo(snap);
      setStatus(snapStatus);
      setSelected(kept >= 0 ? kept : Math.max(row(snap.headId), snap.commits.length > 0 ? 0 : -1));
      // The commit it belongs to is gone, after a rebase or an amend.
      if (was && kept < 0) setDiffTarget((t) => (t?.kind === "commit" ? null : t));
    } catch (e) {
      logError(`Couldn't re-read ${path}: ${e}`);
    }
  }, []);

  // Open or clone what the tab was made for. Runs once, even under StrictMode.
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (initial?.kind === "open") void load(initial.path);
    else if (initial?.kind === "clone") void runClone(initial.job);
    else if (initial?.kind === "ask" && initial.about === "create") void newRepo();
    else if (initial?.kind === "ask") openCloneDialog();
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
  // action and whenever something changes the files. If HEAD moved meanwhile
  // (a commit or checkout made outside the app), reload everything so the
  // branch, graph and amend target are current. `unasked` keeps a failure to
  // the log.
  const statusSeq = useRef(0);
  // Reads of a status with a change to .gitignore and the like, which may be another edit to it.
  const [settingsReads, setSettingsReads] = useState(0);
  const refreshStatus = useCallback(
    async (unasked = false) => {
      const path = repoRef.current?.path;
      if (!path) return;
      const seq = ++statusSeq.current;
      const loadedAt = loadSeq.current;
      try {
        const s = await workingStatus(path);
        const current = repoRef.current;
        // Something read it again since, or moved on to another repository.
        if (current?.path !== path || seq !== statusSeq.current || loadedAt !== loadSeq.current) return;
        if (s.headId !== current.headId || s.headBranch !== current.headBranch) {
          await reloadInPlace(path);
        } else {
          setStatus((shown) => (same(shown, s) ? shown : s));
          if (touchesEngineSettings(s)) setSettingsReads((n) => n + 1);
        }
      } catch (e) {
        if (unasked) logError(`Couldn't re-read the status of ${path}: ${e}`);
        else setError(e);
      }
    },
    [reloadInPlace, setError],
  );

  // Another tab (or a terminal, or a fetch) may have moved a branch, stashed
  // something, added, removed or switched a worktree, or moved a submodule,
  // meanwhile; none of these moves this one's HEAD.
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
    const [refs, worktrees, submodules, lfs] = await Promise.all([
      read("branches", () => listRefs(path)),
      read("worktrees", () => listWorktrees(path)),
      read("submodules", () => listSubmodules(path)),
      read("Git LFS state", () => lfsInfo(path)),
    ]);
    // A load since then read newer lists than these.
    const current = repoRef.current;
    if (seq !== loadSeq.current || current?.path !== path) return;
    // A commit made in another worktree may be one history doesn't have yet.
    const heads = (list: WorktreeInfo[]) => list.map((w) => w.head);
    const moved =
      refs &&
      (!same(refs.refs, current.refs) || !same(refs.stashes, current.stashes) || !same(refs.remotes, current.remotes));
    if (
      moved ||
      (worktrees &&
        !same(heads(worktrees), heads(current.worktrees)) &&
        worktrees.some((w) => w.head && !current.commits.some((c) => c.id === w.head)))
    ) {
      await reloadInPlace(path);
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
  }, [reloadInPlace]);

  /**
   * Catches up with changes made outside this tab. Changes that come while
   * it's at it are picked up by one more round, and those that come during
   * an operation once that has ended.
   */
  const catchingUp = useRef(false);
  const catchUp = useCallback(async () => {
    missedChange.current = true;
    if (catchingUp.current) return;
    catchingUp.current = true;
    try {
      while (missedChange.current && operation.current === null && loading.current === 0) {
        missedChange.current = false;
        await refreshStatus(true);
        await refreshLists();
        setFilesVersion((n) => n + 1);
      }
    } finally {
      catchingUp.current = false;
    }
  }, [refreshStatus, refreshLists]);
  catchUpRef.current = () => void catchUp();

  const autoFetch = useAutoFetch({
    path: repoPath ?? null,
    active,
    isBusy: () => operation.current !== null || loading.current > 0,
    onFetched: () => void catchUp(),
  });
  const autoFetchEvery = useAutoFetchMinutes();
  const ci = useCi(repo, active, rowById);
  const { pulls, refresh: refreshPulls } = usePulls(repo, active);
  const { issues } = useIssues(repo, active);
  const cantCreatePull = newPullBlocked(repo, pulls, status?.headBranch ?? repo?.headBranch ?? null, busy !== null);

  // Notice what a terminal or an editor changes as it happens, whether or
  // not the window has focus.
  useEffect(() => {
    if (!active || !repoPath) return;
    return watchRepo(
      repoPath,
      () => void catchUp(),
      // For what changed between reading the repository and watching it.
      () => void catchUp(),
    );
  }, [active, repoPath, catchUp]);

  useEffect(() => {
    if (!active) return;
    const onFocus = () => void catchUp();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [catchUp, active]);

  // Back on this tab, catch up with what changed meanwhile; leaving it closes
  // its menu, which would otherwise answer keys from the tab on screen.
  const wasActive = useRef(active);
  useEffect(() => {
    if (active && !wasActive.current) {
      setRecent(recentRepos());
      void catchUp();
    }
    if (!active) setMenu(null);
    wasActive.current = active;
  }, [active, catchUp]);

  const terminals = useTerminals(repoPath ?? null, repo && commandsKey(repo), active && !resolving);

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
  const services = terminals.state;
  useEffect(
    () => onInfoRef.current({ path: shownPath, label, busy: tabBusy, services }),
    [shownPath, label, tabBusy, services],
  );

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
  const selectedId = recovering
    ? (recovering.id ?? undefined)
    : repo && !wipSelected && selected >= 0
      ? repo.commits[selected]?.id
      : undefined;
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

  // Read again with each refresh while the changes are shown, as it can be set from outside.
  const committingIn = wipSelected ? repo : null;
  const loadIdentity = useCallback(async (path: string) => {
    const now = await readIdentity(path).catch(() => null);
    if (path === activePath.current) setIdentityShown(now && { path, now });
  }, []);
  useEffect(() => {
    if (committingIn) void loadIdentity(committingIn.path);
  }, [committingIn, loadIdentity]);

  // Locks live on the remote, so they're read again after each fetch. One
  // without any support for them is no error: it just has none.
  const lfsReady = repo?.lfs.state === "ready" ? repo.path : undefined;
  // Git LFS asks the remote of the branch that's checked out.
  const lfsRemote = repo?.refs.find((r) => r.kind === "local" && r.short === repo.headBranch)?.upstream?.split("/")[0];
  const locksOf = useRef("");
  locksOf.current = lfsRemote ?? "";
  const lockReads = useRef(0);
  const loadLocks = useCallback(async (path: string) => {
    const read = ++lockReads.current;
    const remote = locksOf.current;
    const list = await listLocks(path).catch(() => null);
    // Out of reach for now, so what was known still stands. An answer to an
    // earlier question may be from before something was locked.
    if (list && read === lockReads.current && path === activePath.current) setLocks({ path, remote, list });
  }, []);
  const { lastFetch } = autoFetch;
  useEffect(() => {
    if (lfsReady) void loadLocks(lfsReady);
  }, [lfsReady, lfsRemote, lastFetch, loadLocks]);
  const locksHere = locks && locks.path === lfsReady && locks.remote === (lfsRemote ?? "") ? locks.list : NO_LOCKS;

  // Which files are stored with LFS, as git sees it: a pattern can be more than `*.psd`.
  const lfsHead = repo?.headId;
  useEffect(() => {
    setLfsFiles(null);
    if (!lfsReady) return;
    let current = true;
    lockableFiles(lfsReady)
      .then((files) => current && setLfsFiles(new Set(files)))
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [lfsReady, lfsHead]);

  // Not in a tab that isn't shown: the dialog would block the one that is.
  useEffect(() => {
    if (!sparsePending || !repo) return;
    if (repo.path !== sparsePending) setSparsePending(null);
    else if (active) {
      setSparsePending(null);
      setSparseDialog(true);
    }
  }, [sparsePending, repo, active]);

  const unity = useUnity(repo?.path, repo?.headId ?? null, status);
  const engines = useEngines(repo?.path, repo?.headId ?? null, status, settingsReads);
  const companions = useMemo(
    () => (engines.missing.length === 0 ? unity.missing : [...unity.missing, ...engines.missing]),
    [unity.missing, engines.missing],
  );

  function setUpProject(project: EngineProject) {
    const name = ENGINE_NAMES[project.engine];
    const path = repo?.path;
    void runGit(`Setting up the ${name} project…`, (p) => setUpEngine(p, project.engine, project.path), {
      keepView: true,
      onSuccess: () => setNotice(`The ${name} project is set up. Commit .gitignore and .gitattributes to share it.`),
      // Some of it may be done even when the rest failed.
    }).finally(() => path && void engines.reload(path));
  }

  function mergeWithUnity(on: boolean) {
    void runGit(on ? "Setting up Unity's merge tool…" : "Updating settings…", (path) => setUnityMerge(path, on), {
      keepView: true,
      onSuccess: () => {
        if (repo) void unity.reload(repo.path);
        if (!on) unity.dismiss();
        setNotice(
          on ? "Scenes and prefabs are now merged with Unity's tool." : "Scenes and prefabs are merged as text again.",
        );
      },
    });
  }

  const jumpTo = useCallback(
    (commitId: string, focus = true) => {
      const row = rowById.get(commitId);
      if (row === undefined) {
        // The parent of a lost commit is often lost as well.
        setRecovering((r) => r && { id: commitId });
        return;
      }
      closeSide();
      setRecovering(null);
      setSelected(row);
      setWipSelected(false);
      setDiffTarget(null);
      setFileView(null);
      setScrollRequest({ index: row, nonce: Date.now(), focus });
    },
    [rowById, closeSide],
  );

  const search = useCommitSearch(repo, rowById);
  const { matches } = search;
  // By id, since matches above it can still turn up.
  const matchPos = useMemo(() => {
    const row = matchId === null ? undefined : rowById.get(matchId);
    return row === undefined ? -1 : matches.indexOf(row);
  }, [matchId, rowById, matches]);

  function searchFor(q: string) {
    search.setQuery(q);
    setMatchId(null);
  }

  function searchCode(q: string) {
    search.searchCode(q);
    setMatchId(null);
  }

  function stepToMatch(direction: 1 | -1) {
    const next = stepMatch(matchPos, direction, matches.length);
    if (!repo || next < 0) return;
    const { id } = repo.commits[matches[next]];
    setMatchId(id);
    jumpTo(id, false);
  }

  const offset = dirty ? 1 : 0;
  const displaySelected = wipSelected ? 0 : selected >= 0 ? selected + offset : -1;

  function selectDisplayRow(row: number) {
    const toWip = offset === 1 && row === 0;
    const commitIndex = row - offset;
    closeSide();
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
    closeSide();
    setRecovering(null);
    // A file of a comparison isn't one of these changes.
    setDiffTarget((t) => (wipSelected && t?.kind !== "range" ? t : null));
    setWipSelected(true);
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

  function showFolders() {
    route({ kind: "folders" }, !repo && !cloning && !opening);
  }

  /** Asks for a folder, says what will happen, and starts a repository in it. */
  async function newRepo() {
    setMenu(null);
    const path = await pickNewRepoFolder();
    if (!path) return;
    let plan: NewRepo;
    try {
      plan = await checkNewRepo(path);
    } catch (e) {
      setError(e, String(e).includes(ALREADY_REPO) ? { label: "Open it", run: () => void openPath(path) } : undefined);
      return;
    }
    openDialog({
      title: `Create a repository in ${baseName(path)}?`,
      message: <NewRepoMessage path={path} plan={plan} />,
      confirmLabel: "Create",
      onConfirm: async () => {
        await createRepo(path);
        void openPath(path);
      },
    });
  }

  useMenuCommands(active && opening === null, {
    "new-repository": () => void newRepo(),
    "open-repository": () => void chooseRepo(),
    "clone-repository": () => openCloneDialog(),
  });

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
    const handle = cloneRepo(job.url, job.parent, job.name, job.amount ?? "everything", (progress) =>
      setCloning((c) => c && { ...c, progress }),
    );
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
      if (!cancelled) {
        const opened = await load(path);
        // Only the files at the top came: the folders are picked next.
        if (opened && job.amount === "someFolders") setSparsePending(opened);
      }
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
      /** Leaves everything on screen as it is, such as a conflict being edited. */
      keepView?: boolean;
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
        await (opts.keepView ? reloadInPlace(path) : load(path, !opts.selectHead, true));
      } finally {
        if (operation.current === token) {
          operation.current = null;
          setBusy(null);
          catchUpIfMissed();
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
        catchUpIfMissed();
      }
    }
  }

  /** Makes `op`, which talks to a remote, first stop a background fetch that would get in its way. */
  function online<T>(op: (path: string) => Promise<T>): (path: string) => Promise<T> {
    return async (path) => {
      await autoFetch.stop();
      return op(path);
    };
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
    setNotice(null);
    if (ref.kind === "remote") {
      void runGit(
        `Checking out ${remoteBranchName(ref)}…`,
        online(async (path) => reportCheckout(ref, await checkoutRemote(path, ref.short))),
        { selectHead: true },
      );
      return;
    }
    void runGit(`Checking out ${ref.short}…`, (path) => checkout(path, checkoutTarget(ref)), { selectHead: true });
  }

  /** The two ways to bring together branches that went separate ways. */
  function mergeOrRebase(run: (mode: PullMode) => void): Action[] {
    return [
      { label: "Merge", run: () => run("merge") },
      { label: "Rebase", run: () => run("rebase") },
    ];
  }

  /** Says why a remote branch that was checked out isn't up to date, if it isn't, and passes on how to undo it. */
  function reportCheckout(ref: RefInfo, { branch, update, step }: UpdatedBranch): UndoStep | null {
    switch (update.kind) {
      case "diverged":
        setNotice(
          `${branch} is checked out, but not updated: it has ${commitCount(update.ahead)} that ${update.upstream} ` +
            `doesn't, and ${update.upstream} has ${commitCount(update.behind)} that it doesn't.`,
          // Not a pull: the branch may not follow the remote one, and another may be checked out by then.
          ...mergeOrRebase((mode) =>
            runRefAction(
              mode === "rebase"
                ? { op: "rebase", label: "Rebase", branch, onto: ref.name }
                : { op: "merge", label: "Merge", source: ref.name, into: branch, noFf: false },
            ),
          ),
        );
        break;
      case "blocked":
        setNotice(`${branch} is checked out, but couldn't be brought up to date.\n${update.message}`, {
          label: "Stash changes…",
          run: stashChanges,
        });
        break;
      case "fetch-failed":
        setNotice(`${branch} is checked out, but ${ref.short} couldn't be fetched.\n${update.message}`);
        break;
      case "other-upstream":
        setNotice(
          `${branch} is checked out. It follows ${update.upstream}, not ${ref.short}, so it wasn't brought up to date.`,
        );
        break;
      default:
        autoFetch.markFetched();
    }
    return step;
  }

  /** Brings a local branch up to date with its upstream, staying on the branch checked out. */
  function pullRef(ref: RefInfo) {
    const headBranch = status?.headBranch ?? repo?.headBranch;
    if (ref.short === headBranch) return doPull(pullMode);
    setNotice(null);
    void runGit(
      `Pulling ${ref.short}…`,
      online(async (path) => {
        const { update, step } = await pullBranch(path, ref.short);
        if (update.kind === "diverged")
          setNotice(
            `${ref.short} wasn't updated: it has ${commitCount(update.ahead)} that ${update.upstream} doesn't, and ` +
              `${update.upstream} has ${commitCount(update.behind)} that it doesn't. Combining them checks it out.`,
            ...mergeOrRebase((mode) => checkoutAndPull(ref, mode)),
          );
        else if (update.kind === "up-to-date") setNotice(`${ref.short} is already up to date.`);
        return step;
      }),
    );
  }

  function checkoutAndPull(ref: RefInfo, mode: PullMode) {
    void runGit(
      `Pulling ${ref.short}…`,
      online(async (path) => {
        // Two changes, so two steps to undo.
        record(path, await checkout(path, checkoutTarget(ref)));
        return pull(path, mode, ref.short);
      }),
      { selectHead: true, onSuccess: autoFetch.markFetched },
    );
  }

  function checkoutCommit(c: CommitRow) {
    void runGit(`Checking out ${shortId(c.id)}…`, (path) => checkout(path, { kind: "detached", target: c.id }), {
      selectHead: true,
    });
  }

  /** Asks for a name and creates a branch at `start`: the selected commit by default, else HEAD. */
  function newBranch(start?: { id: string; label: string; name?: string; checkout?: boolean }) {
    if (!repo) return;
    const at: typeof start | null =
      start ??
      (recovering?.id
        ? { id: recovering.id, label: shortId(recovering.id) }
        : !wipSelected && selected >= 0 && repo.commits[selected] && !repo.commits[selected].stash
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
      input: { value: at.name ?? "", placeholder: "Branch name" },
      checkbox: { label: "Check out the new branch", checked: at.checkout ?? !at.name },
      confirmLabel: "Create",
      onConfirm: (name, checked) =>
        withLock("Creating branch…", async () => {
          try {
            record(path, await createBranch(path, name, at.id, checked));
          } catch (e) {
            return String(e);
          }
          setRecovering(null);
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
    fetchRemotes(false);
  }

  function fetchRemotes(keepView: boolean) {
    void runGit("Fetching…", online(fetchAll), { keepView, onSuccess: autoFetch.markFetched });
  }

  function getFullHistory() {
    void runGit("Getting the rest of the history…", online(deepen), {
      keepView: true,
      onSuccess: () => setNotice("The whole history is here now."),
    });
  }

  /** Says both sides have new commits, and offers the two ways to pull them into `branch`. */
  function askMergeOrRebase(branch: string | null, note = "") {
    setNotice(
      `You and the remote both have new commits.${note} Merge the remote's into yours, or rebase yours onto the remote's?`,
      ...mergeOrRebase((mode) => doPull(mode, branch)),
    );
  }

  /** Pulls into the branch checked out; given a `branch`, only if that's still the one. */
  function doPull(mode: PullMode, branch: string | null = null) {
    const into = branch ?? status?.headBranch ?? repo?.headBranch ?? null;
    setNotice(null);
    void runGit(
      "Pulling…",
      online(async (path) => {
        try {
          return await pull(path, mode, branch);
        } catch (e) {
          if (!wantsMergeOrRebase(String(e))) throw e;
          askMergeOrRebase(into);
          return null;
        }
      }),
      { onSuccess: autoFetch.markFetched },
    );
  }

  /**
   * Pulls, then pushes `branch`, if it's still the one checked out. Anything
   * that needs the user ends it before the push: conflicts, or a choice
   * between merging and rebasing.
   */
  function doSync(branch = status?.headBranch) {
    if (!branch) return;
    setNotice(null);
    let pushing = false;
    void runGit(
      "Pulling 1/2…",
      online(async (path) => {
        try {
          // Recorded now, so the pull can be undone even if the push fails.
          record(path, await pull(path, pullMode, branch));
        } catch (e) {
          // Both sides have commits, so fast-forward only can't work either.
          if (!wantsMergeOrRebase(String(e)) && !cantFastForward(String(e))) throw e;
          autoFetch.markFetched();
          askMergeOrRebase(branch, " Nothing was pushed.");
          return;
        }
        autoFetch.markFetched();
        // Git calls a pull good even if changes it had set aside (rebase.autoStash)
        // conflict on their way back, or if a terminal switched branches meanwhile.
        const now = await workingStatus(path);
        if (now.headBranch !== branch) {
          setNotice(`${now.headBranch ?? "A single commit"} is checked out now, not ${branch}. Nothing was pushed.`);
          return;
        }
        if (now.conflicted.length > 0 || now.operation) {
          setNotice(`Pulled into ${branch}, but there are conflicts to resolve. Nothing was pushed.`);
          return;
        }
        pushing = true;
        setBusy("Pushing 2/2…");
        await push(path, false, branch);
      }),
      { followUp: (message) => (pushing ? afterFailedPush(branch, message) : undefined) },
    );
  }

  function changePullMode(mode: PullMode) {
    setPullMode(mode);
    try {
      localStorage.setItem(PULL_MODE_KEY, mode);
    } catch {
      // Not remembered; fine.
    }
  }

  /** Pushes a local branch, checked out or not: the current one unless another is given. */
  function doPush(branch = status?.headBranch ?? repo?.headBranch ?? null) {
    void runGit(
      branch ? `Pushing ${branch}…` : "Pushing…",
      online((path) => push(path, false, branch)),
      { followUp: (message) => (branch ? afterFailedPush(branch, message) : undefined) },
    );
  }

  /** A way on from a push the remote rejected; undefined if it failed some other way. */
  function afterFailedPush(branch: string, message: string): AppError["action"] {
    // Someone pushed since the last fetch, or at the same moment. Git won't
    // force over commits it hasn't seen, so pull them.
    if (/fetch first|cannot lock ref/.test(message) && branch === status?.headBranch)
      return { label: "Sync", run: () => doSync(branch) };
    return looksRejected(message) ? { label: "Force push…", run: () => confirmForcePush(branch) } : undefined;
  }

  function confirmForcePush(branch: string) {
    openDialog({
      title: `Force push ${branch}?`,
      message: (
        <>
          Replaces the branch that <code>{branch}</code> pushes to with your local one, dropping commits there that
          aren't in yours. With git 2.30 or newer, it still refuses if someone else has pushed commits that were never
          part of your branch.
        </>
      ),
      confirmLabel: "Force push",
      danger: true,
      onConfirm: () => {
        if (operation.current) return BUSY_MESSAGE;
        void runGit(
          `Force pushing ${branch}…`,
          online((path) => push(path, true, branch)),
        );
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

  // ---------- Cherry-pick, revert, reset and tags ----------

  /** Copies a commit onto the branch checked out, or commits its opposite there. */
  function applyCommit(c: CommitRow, how: "cherry-pick" | "revert") {
    const branch = status?.headBranch ?? repo?.headBranch ?? null;
    const where = branch ?? "HEAD";
    setNotice(null);
    void runGit(
      how === "revert" ? `Reverting ${shortId(c.id)}…` : `Cherry-picking ${shortId(c.id)}…`,
      async (path) =>
        reportOutcome(
          await (how === "revert" ? revertCommit : cherryPick)(path, c.id, branch),
          how === "revert"
            ? `${where} doesn't have the changes in ${shortId(c.id)}, so there was nothing to revert.`
            : `${where} already has the changes in ${shortId(c.id)}.`,
        ),
      {
        selectHead: true,
        followUp: (message) =>
          /uncommitted changes/.test(message) ? { label: "Stash changes…", run: stashChanges } : undefined,
      },
    );
  }

  async function savePatch(c: CommitRow) {
    const path = repo?.path;
    if (!path) return;
    const slug = c.summary
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 50);
    try {
      const saved = await exportPatch(path, c.id, `${shortId(c.id)}${slug ? `-${slug}` : ""}.patch`);
      if (saved) setNotice(`Saved ${shortId(c.id)} as ${baseName(saved)}.`);
    } catch (e) {
      setError(`Couldn't save the patch: ${e}`);
    }
  }

  async function applyPatchFile() {
    const file = await pickPatchFile();
    if (!file) return;
    const name = baseName(file);
    setNotice(null);
    void runGit(
      `Applying ${name}…`,
      async (path) => {
        const { applied, step } = await applyPatch(path, file);
        if (applied === "changes") setNotice(`The changes in ${name} are staged.`);
        if (applied === "conflicts")
          setNotice(`Some of ${name} clashed with your files: resolve the conflicts, then commit.`);
        return step;
      },
      {
        selectHead: true,
        followUp: (message) =>
          /uncommitted changes|dirty index|does not match index/i.test(message)
            ? { label: "Stash changes…", run: stashChanges }
            : undefined,
      },
    );
  }

  function resetTo(c: CommitRow, mode: ResetMode) {
    const branch = status?.headBranch ?? repo?.headBranch ?? null;
    const where = branch ?? "HEAD";
    const run = () =>
      runGit(`Resetting ${where}…`, (path) => resetBranch(path, c.id, mode, branch), { selectHead: true });
    if (mode !== "hard") return void run();
    openDialog({
      title: `Reset ${where} to ${shortId(c.id)} and discard changes?`,
      message: (
        <>
          Makes <code>{where}</code> and your files match <q>{c.summary}</q>. Undo can bring back the commits this
          leaves behind, but not uncommitted changes to tracked files: those are lost.
        </>
      ),
      confirmLabel: "Reset and discard",
      danger: true,
      onConfirm: () => {
        if (operation.current) return BUSY_MESSAGE;
        void run();
      },
    });
  }

  function newTag(c: CommitRow) {
    if (!repo) return;
    const path = repo.path;
    openDialog({
      title: "Create tag",
      message: (
        <>
          At <code>{shortId(c.id)}</code>, in this repository only
        </>
      ),
      input: { value: "", placeholder: "Tag name, such as v1.0" },
      confirmLabel: "Create",
      onConfirm: (name) =>
        withLock("Creating tag…", async () => {
          try {
            record(path, await createTag(path, name, c.id));
          } catch (e) {
            return String(e);
          }
          await load(path, true, true);
        }),
    });
  }

  /** What the menus of tags and remotes can do here; see remoteActions.tsx. */
  function actionHost(current: RepoSnapshot): ActionHost {
    return {
      repo: current,
      idle: busy === null,
      openDialog,
      change: (label, op) =>
        withLock(label, async () => {
          try {
            record(current.path, await online(op)(current.path));
          } catch (e) {
            return String(e);
          } finally {
            await reloadInPlace(current.path);
          }
        }),
      run: (label, op, done) => {
        if (operation.current) return BUSY_MESSAGE;
        setNotice(null);
        void runGit(label, online(op), { keepView: true, onSuccess: () => setNotice(done) });
      },
    };
  }

  function remoteMenu(e: React.MouseEvent, remote: RemoteInfo) {
    e.preventDefault();
    if (repo) setMenu({ x: e.clientX, y: e.clientY, items: remoteItems(actionHost(repo), remote) });
  }

  function openRemoteDialog() {
    setMenu(null);
    setRemoteDialog(true);
  }

  /** Adds a remote, then fetches so its branches show. */
  async function createRemote(name: string, url: string): Promise<string | void> {
    if (!repo) return;
    const problem = await actionHost(repo).change("Adding remote…", (path) => addRemote(path, name, url));
    if (problem) return problem;
    fetchRemotes(true);
  }

  /** Continues, skips a commit of, or (after asking) aborts the stopped operation. */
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
          : op.kind === "rebase"
            ? "Puts the branch back where it was before the rebase. Commits already replayed and conflicts you've resolved are lost."
            : `Puts the branch and your files back as they were before the ${op.kind}. Conflicts you've resolved are lost.`,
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
    // It may be about the very change this takes back.
    setNotice(null);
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

  // ---------- Conflicts ----------

  /** Opens a file in the diff view, or in the conflict resolver if it's in conflict. */
  function openWorkingFile(target: DiffTarget) {
    if (target.kind === "working" && status?.conflicted.some((e) => e.path === target.file)) {
      setResolving({ file: target.file });
    } else openDiff(target);
  }

  /** Opens the conflict resolver, with the working changes ready behind it. */
  function showConflicts(file: string | null) {
    setResolving({ file });
    setWipSelected(true);
  }

  // Each stop of an operation gets a resolver of its own.
  const stopped = status?.operation;
  const stopKey = stopped ? [repo?.path, stopped.kind, stopped.commit, stopped.step].join(" ") : (repo?.path ?? "");
  const conflicts = status?.conflicted.length ?? 0;
  /** The last stop that had conflicts; its resolver still has the files. */
  const [conflictsAt, setConflictsAt] = useState<string | null>(null);
  if (conflicts > 0 && conflictsAt !== stopKey) setConflictsAt(stopKey);
  const stoppedAt = useRef(stopKey);
  useEffect(() => {
    if (stoppedAt.current === stopKey) return;
    stoppedAt.current = stopKey;
    // Finished, aborted, or on to a commit that has no conflicts.
    if (conflicts === 0) setResolving(null);
    else setResolving((open) => open && { file: null });
  }, [stopKey, conflicts]);

  // A diff that was open when its file came into conflict has nothing to show.
  useEffect(() => {
    setDiffTarget((t) => (t?.kind === "working" && status?.conflicted.some((e) => e.path === t.file) ? null : t));
  }, [status?.conflicted]);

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

  /** Opens a stash's menu. The sidebar's also offers to go to it in the graph. */
  function stashMenu(e: React.MouseEvent, stash: StashInfo, inGraph = false) {
    e.preventDefault();
    const idle = busy === null;
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        ...(inGraph || !rowById.has(stash.id)
          ? []
          : [{ label: "Show in the graph", onSelect: () => jumpTo(stash.id) }, "separator" as const]),
        { label: "Apply", disabled: !idle, onSelect: () => applyStash(stash, false) },
        { label: "Pop (apply, then drop)", disabled: !idle, onSelect: () => applyStash(stash, true) },
        "separator",
        { label: "Drop…", danger: true, disabled: !idle, onSelect: () => dropStash(stash) },
      ],
    });
  }

  // ---------- Pull requests ----------

  const openInBrowser = (url: string) => openUrl(url).catch((e) => setError(`Couldn't open ${url}: ${e}`));

  function checkoutPullRequest(pull: PullRequest) {
    setNotice(null);
    void runGit(
      `Checking out ${pull.branch}…`,
      online(async (path) => {
        const done = await checkoutPull(path, pull);
        if (done.from === null) {
          if (done.update.kind === "blocked")
            setNotice(`${done.branch} is checked out, but couldn't be brought up to date.\n${done.update.message}`);
          return done.step;
        }
        const short = done.from.replace(/^refs\/remotes\//, "");
        if (done.added !== null)
          setNotice(`${done.branch} is checked out. It's from a fork, which is now the remote ${done.added}.`);
        // Says something else if the branch couldn't be updated.
        return reportCheckout({ name: done.from, short, kind: "remote", target: pull.head ?? "" }, done);
      }),
      { selectHead: true },
    );
  }

  const reviewingNow =
    reviewing && pulls?.list.find((p) => p.project === reviewing.project && p.number === reviewing.number);

  function showPull(pull: PullRequest) {
    setMenu(null);
    setDiffTarget(null);
    setFileView(null);
    setRecovering(null);
    setComparing(null);
    setReviewing(pull);
  }

  /** Asks whether to merge `pull`, and how that should leave its branch. `then` runs once it's done. */
  function confirmMerge(listed: PullRequest, details: PullDetails, method: MergeMethod, then: () => void) {
    if (!repo) return;
    const pull = { ...listed, base: details.base };
    const { path } = repo;
    const number = pullNumber(pull);
    const { site } = PULL_WORDS[pull.kind];
    openDialog({
      title: `Merge ${number} into ${pull.base}?`,
      message: `${MERGE_LABEL[method]}, on ${site}. Everyone who uses ${pull.project} gets it.`,
      checkbox:
        details.deleteBranch === null
          ? undefined
          : { label: `Delete ${pull.branch} on ${site} after`, checked: details.deleteBranch },
      confirmLabel: "Merge",
      onConfirm: async (_, deleteBranch) => {
        let done = false;
        let refused = false;
        const busy = await withLock(`Merging ${number}…`, async () => {
          try {
            const merged = await mergePull(path, pull, {
              head: details.head,
              base: details.base,
              method,
              deleteBranch,
            });
            done = merged.done;
            const kept = merged.branchKept ? `\n${pull.branch} wasn't deleted: ${merged.branchKept}` : "";
            setNotice(done ? `Merged ${number} into ${pull.base}.${kept}` : `${site} is merging ${number}.`);
          } catch (e) {
            // What was asked about may have changed, so this shows the pull request as it is now instead.
            refused = true;
            const why = String(e);
            setError(why.startsWith(INTERNAL_ERROR) ? why : `Couldn't merge ${number}. ${why}`);
          }
        });
        if (busy) return busy;
        then();
        if (refused) return;
        refreshPulls();
        if (done) fetchMerged();
      },
    });
  }

  /** Brings in what was merged elsewhere, unless something else is going on. */
  function fetchMerged() {
    if (operation.current === null) fetchRemotes(true);
  }

  const reviewPullItem = (pull: PullRequest): MenuItem => ({
    label: `Review ${pullNumber(pull)}`,
    onSelect: () => showPull(pull),
  });

  const openPullItem = (pull: PullRequest): MenuItem => ({
    label: `Open ${pullNumber(pull)} on ${PULL_WORDS[pull.kind].site}`,
    onSelect: () => void openInBrowser(pull.url),
  });

  function issueMenu(e: React.MouseEvent, issue: Issue) {
    e.preventDefault();
    const head = repo?.headId;
    const from = status?.headBranch ?? repo?.headBranch ?? (head ? shortId(head) : null);
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        {
          label: "Create branch for this issue…",
          disabled: !head || !from,
          title: from ? `Starts at ${from}` : "Make a first commit first",
          onSelect: () =>
            head && from && newBranch({ id: head, label: from, name: issueBranchName(issue), checkout: true }),
        },
        "separator",
        {
          label: `Open #${issue.number} on ${PULL_WORDS[issue.kind].site}`,
          onSelect: () => void openInBrowser(issue.url),
        },
        { label: "Copy link", onSelect: () => void navigator.clipboard.writeText(issue.url).catch(setError) },
      ],
    });
  }

  function pullMenu(e: React.MouseEvent, pull: PullRequest) {
    e.preventDefault();
    const headBranch = status?.headBranch ?? repo?.headBranch;
    const mine = repo?.refs.some(
      (r) => r.kind === "local" && r.short === headBranch && pullsByRef(repo.refs, [pull]).has(r.name),
    );
    const { head } = pull;
    const loaded = head !== null && rowById.has(head);
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        reviewPullItem(pull),
        {
          label: `Check out ${pull.branch}`,
          disabled: busy !== null || mine,
          title: mine ? "It's checked out" : pull.fork && pull.source ? `From ${pull.source}` : undefined,
          onSelect: () => checkoutPullRequest(pull),
        },
        {
          label: "Show in the graph",
          disabled: !loaded,
          title: loaded ? undefined : "Its newest commit isn't here. Fetch or check it out first",
          onSelect: () => head !== null && jumpTo(head),
        },
        "separator",
        openPullItem(pull),
        { label: "Copy link", onSelect: () => void navigator.clipboard.writeText(pull.url).catch(setError) },
      ],
    });
  }

  /** What a local or remote branch's menu offers about its pull request, or making one. */
  function pullItems(ref: RefInfo): MenuItem[] {
    if (!repo || !pulls?.kind || ref.kind === "tag") return [];
    const open = pullsByRef(repo.refs, pulls.list).get(ref.name);
    if (open) return ["separator", reviewPullItem(open), openPullItem(open)];
    if (ref.kind !== "local") return [];
    const blocked = newPullBlocked(repo, pulls, ref.short, busy !== null);
    return [
      "separator",
      {
        label: `Create ${PULL_WORDS[pulls.kind].one}…`,
        disabled: blocked !== undefined,
        title: blocked,
        onSelect: () => void newPull(ref.short),
      },
    ];
  }

  async function newPull(from?: string) {
    const branch = from ?? status?.headBranch ?? repo?.headBranch;
    if (!repo || !branch) return;
    setMenu(null);
    setNotice(null);
    const path = repo.path;
    // Only the latest request counts, so one that took longer doesn't replace what's being written.
    const request = ++draftRequest.current;
    const current = () => request === draftRequest.current && path === activePath.current;
    try {
      const draft = await pullDraft(path, branch);
      if (current()) setPullDialog(draft);
    } catch (e) {
      if (current()) setError(e);
    }
  }

  function makePull({ branch, kind }: PullDraft, pull: NewPull): Promise<string | void> {
    const { one, site } = PULL_WORDS[kind];
    return pushForPull(`Creating ${one}…`, async (path) => {
      const made = await createPull(path, branch, pull);
      setNotice(`Created ${one} ${pullNumber(made)}.`, {
        label: `Open on ${site}`,
        run: () => void openInBrowser(made.url),
      });
    });
  }

  /** Goes on with a new pull request in the browser. */
  function writePullInBrowser({ branch, kind }: PullDraft, target: string, base: string): Promise<string | void> {
    return pushForPull(`Opening ${PULL_WORDS[kind].site}…`, async (path) =>
      openUrl(await pullPage(path, branch, target, base)),
    );
  }

  /** Runs what may push a branch for a pull request. Resolves with what went wrong, if something did. */
  function pushForPull(label: string, work: (path: string) => Promise<void>): Promise<string | void> {
    const path = repo?.path;
    if (!path) return Promise.resolve();
    return withLock(label, async () => {
      try {
        await online(work)(path);
      } catch (e) {
        return String(e);
      } finally {
        // The branch may have been pushed either way.
        await reloadInPlace(path);
        refreshPulls();
      }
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
    void runGit(
      label,
      online((path) =>
        updateSubmodules(
          path,
          subs.map((s) => s.path),
        ),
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
        await autoFetch.stop();
        await addSubmodule(path, url, folder);
      } catch (e) {
        return String(e);
      }
      await load(path, true, true);
    });
  }

  // ---------- File history and blame ----------

  function showFileView(view: FileView) {
    setDiffTarget(null);
    setFileView(view);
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
   * working folder. `entry` is its change there, when that's what was clicked.
   */
  function fileMenu(
    e: React.MouseEvent,
    file: Pick<FileView, "file" | "historyFile">,
    rev: string | null,
    canBlame: boolean,
    hasHistory = true,
    entry?: StatusEntry,
  ) {
    e.preventDefault();
    if (!repo) return;
    const pattern = suggestedPattern(file.file);
    const trackedWith = trackedBy(repo.lfs.patterns, file.file);
    const lock = locksHere.find((l) => l.path === file.file);
    // What's unstaged comes after what's staged: a file can be back after its deletion was staged.
    const change = [...(status?.unstaged ?? []), ...(status?.staged ?? [])].find((c) => c.path === file.file);
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        ...outsideItems(
          repo.path,
          file.file,
          editors.chosen,
          change?.status === "deleted" ? "This file was deleted from the working folder" : undefined,
          setError,
          (open) => {
            if (!lock || lock.ours) return open();
            openDialog({
              title: `${otherHolder(lock)} has locked this file`,
              message: "You can't push a change to it until they unlock it, and it can't be merged with theirs.",
              confirmLabel: "Open anyway",
              onConfirm: open,
            });
          },
        ),
        "separator",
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
        ...(entry ? changedFileItems(actionHost(repo), entry) : []),
        ...(repo.lfs.state === "ready" && (trackedWith || lock || lfsFiles?.has(file.file))
          ? lockItems(actionHost(repo), file.file, lock, () => loadLocks(repo.path))
          : []),
        {
          label: `Track ${pattern} with Git LFS…`,
          disabled: trackedWith !== undefined,
          title: trackedWith ? `Already stored with Git LFS (${trackedWith})` : undefined,
          onSelect: () => trackWithLfs(pattern),
        },
      ],
    });
  }

  // ---------- Comparing ----------

  /** What's checked out, as one side of a comparison. */
  function headSide(): CompareSide {
    const branch = status?.headBranch ?? repo?.headBranch;
    return branch ? { rev: `refs/heads/${branch}`, label: branch } : { rev: "HEAD", label: "HEAD" };
  }

  /** Shows what `head` has that `base` doesn't in the side panel. */
  function showComparison(base: CompareSide, head: CompareSide) {
    setDiffTarget(null);
    setFileView(null);
    setRecovering(null);
    setReviewing(null);
    setComparing({ base, head, direct: false });
  }

  /** Asks what to compare `head` with. */
  function compareWith(head: CompareSide) {
    if (!repo) return;
    const { path, refs } = repo;
    // A branch and a tag can have the same name; those are told apart as git does.
    const count = new Map<string, number>();
    for (const r of refs) count.set(r.short, (count.get(r.short) ?? 0) + 1);
    const nameOf = (r: RefInfo) => (count.get(r.short) === 1 ? r.short : r.name.replace(/^refs\//, ""));
    openDialog({
      title: `Compare ${head.label}`,
      message: `Shows the commits and changes in ${head.label} that the other one doesn't have.`,
      input: {
        value: "",
        placeholder: "Branch, tag or commit",
        suggestions: refs.filter((r) => r.name !== head.rev).map(nameOf),
      },
      confirmLabel: "Compare",
      onConfirm: async (value) => {
        const label = value.trim();
        const ref = refs.find((r) => nameOf(r) === label) ?? refs.find((r) => r.short === label);
        const base = { rev: ref?.name ?? label, label };
        try {
          await compare(path, base.rev, head.rev, false);
        } catch (e) {
          return String(e);
        }
        if (path === activePath.current) showComparison(base, head);
      },
    });
  }

  /** Comparing a branch, tag or commit with what's checked out, or with something else. */
  function compareItems(side: CompareSide, isHead: boolean): MenuItem[] {
    const head = headSide();
    const items: MenuItem[] = [];
    if (!isHead) items.push({ label: `Compare with ${head.label}`, onSelect: () => showComparison(head, side) });
    items.push({ label: isHead ? "Compare with…" : "Compare with another…", onSelect: () => compareWith(side) });
    return items;
  }

  // ---------- Finding what broke ----------

  /** Asks for a commit that works, unless `good` is one, and looks between it and what's checked out. */
  function findBroken(good?: { id: string; label: string }) {
    if (!repo) return;
    setMenu(null);
    const { path, refs } = repo;
    const head = headSide();
    openDialog({
      title: "Find the commit that broke it",
      message: (
        <>
          {good ? (
            <>
              For something that works at <code>{good.label}</code> but not at <code>{head.label}</code>.
            </>
          ) : (
            <>
              For something that doesn't work at <code>{head.label}</code> but used to. Enter a commit, branch or tag
              where it still works.
            </>
          )}{" "}
          NachoGit checks out commits in between, one at a time, for you to try. Each one halves how many are left.
        </>
      ),
      input: good
        ? undefined
        : { value: "", placeholder: "Commit, branch or tag", suggestions: refs.map((r) => r.short) },
      confirmLabel: "Start",
      onConfirm: (value) =>
        withLock("Starting the search…", async () => {
          const typed = value.trim();
          try {
            await startBisect(path, good?.id ?? refs.find((r) => r.short === typed)?.name ?? typed, head.rev);
          } catch (e) {
            return String(e);
          } finally {
            await load(path, false, true);
          }
        }),
    });
  }

  function markCommit(verdict: Verdict, id: string | null = null) {
    setNotice(null);
    void runGit("Checking out the next commit to try…", (path) => markBisect(path, verdict, id), { selectHead: true });
  }

  // ---------- Lost commits ----------

  // What decides whether something is lost. These are made anew with every refresh, and looking again
  // can take minutes, so only when one is different.
  const lostVersion = useMemo(
    () => JSON.stringify([repo?.headId, repo?.refs.map((r) => [r.name, r.target]), repo?.stashes.map((s) => s.id)]),
    [repo],
  );

  function showLost() {
    setMenu(null);
    setDiffTarget(null);
    setFileView(null);
    closeSide();
    setRecovering({ id: null });
  }

  function bringBack(lost: LostCommit) {
    if (lost.stash)
      void runGit("Bringing the stash back…", (path) => restoreStash(path, lost.id), {
        keepView: true,
        onSuccess: () => setNotice("The stash is back, at the top of the list."),
      });
    else newBranch({ id: lost.id, label: shortId(lost.id), name: `recovered-${shortId(lost.id)}` });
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
      checkbox: { label: "Read-only until locked, for files that can't be merged", checked: false },
      confirmLabel: "Track",
      onConfirm: (value, lockable) =>
        withLock("Tracking with Git LFS…", async () => {
          try {
            await lfsTrack(path, value, lockable);
          } catch (e) {
            return String(e);
          }
          await load(path, true, true);
        }),
    });
  }

  function lockMenu(e: React.MouseEvent, lock: FileLock) {
    e.preventDefault();
    if (!repo) return;
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        { label: "File history", onSelect: () => showFileView({ file: lock.path, mode: "history", rev: null }) },
        ...lockItems(actionHost(repo), lock.path, lock, () => loadLocks(repo.path)),
      ],
    });
  }

  /** Asks for a file to lock, out of those stored with LFS. */
  async function lockAFile() {
    if (!repo) return;
    const { path } = repo;
    const files = await lockableFiles(path).catch((): string[] => []);
    if (path !== activePath.current) return;
    openDialog({
      title: "Lock a file",
      message:
        "Keeps everyone else from pushing changes to it until you unlock it. Meant for files that can't be merged, such as images and models.",
      input: { value: "", placeholder: "Path of the file", suggestions: files.slice(0, 2000) },
      confirmLabel: "Lock",
      onConfirm: (value) =>
        withLock("Locking…", async () => {
          const file = files.includes(value) ? value : value.trim();
          try {
            await online((p) => lockFile(p, file))(path);
          } catch (e) {
            return String(e);
          } finally {
            await loadLocks(path);
          }
          setNotice(`Locked ${file}. Unlock it once your changes are pushed.`);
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
    items.push("separator", ...compareItems({ rev: ref.name, label: ref.short }, isHead));
    if (ref.kind === "local") items.push("separator", ...syncItems(ref, false));
    items.push(...pullItems(ref));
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
    if (ref.kind === "tag" && repo) items.push("separator", ...tagItems(actionHost(repo), ref));
    setMenu({ x: e.clientX, y: e.clientY, items });
  }

  /** Pulling and pushing a local branch, which needn't be checked out. `named` puts its name in the labels. */
  function syncItems(ref: RefInfo, named: boolean): MenuItem[] {
    const name = named ? ` ${ref.short}` : "";
    const idle = busy === null;
    const headBranch = status?.headBranch ?? repo?.headBranch;
    const elsewhere = ref.short === headBranch ? undefined : worktreeWithBranch(repo?.worktrees ?? [], ref.short);
    const cantPull = !ref.upstream
      ? "It has no upstream branch to pull from yet"
      : elsewhere
        ? `Checked out in ${elsewhere.path}; pull it there`
        : undefined;
    return [
      {
        label: `Pull${name}`,
        disabled: !idle || cantPull !== undefined,
        title: cantPull ?? `From ${ref.upstream}`,
        onSelect: () => pullRef(ref),
      },
      { label: `Push${name}`, disabled: !idle, onSelect: () => doPush(ref.short) },
      { label: `Force push${name}…`, disabled: !idle, onSelect: () => confirmForcePush(ref.short) },
    ];
  }

  /** What a commit's menu offers for a branch on it. */
  function branchOnCommitItems(ref: RefInfo, named: boolean): MenuItem[] {
    const headBranch = status?.headBranch ?? repo?.headBranch ?? null;
    const isHead = ref.kind === "local" && ref.short === headBranch;
    const elsewhere =
      ref.kind === "local" && !isHead ? worktreeWithBranch(repo?.worktrees ?? [], ref.short) : undefined;
    const items: MenuItem[] = [];
    if (!isHead)
      items.push({
        label: named ? `Check out ${ref.short}` : "Check out",
        disabled: busy !== null || elsewhere !== undefined,
        title: elsewhere
          ? `Checked out in ${elsewhere.path}`
          : ref.kind === "remote"
            ? `Switches to ${remoteBranchName(ref)} and brings it up to date`
            : undefined,
        onSelect: () => checkoutRef(ref),
      });
    if (ref.kind === "local") items.push(...syncItems(ref, named));
    const integrate = branchActions(ref, headBranch);
    if (integrate.length > 0) items.push("separator", ...refActionItems(integrate));
    return items;
  }

  /** Fetching, and how often it happens by itself. */
  function fetchMenu(e: React.MouseEvent) {
    const { left, top } = e.currentTarget.getBoundingClientRect();
    setMenu({
      x: left,
      y: top - 4,
      above: true,
      items: [
        { label: "Fetch now", disabled: busy !== null, onSelect: doFetch },
        "separator",
        ...AUTO_FETCH_CHOICES.map(({ minutes, label }) => ({
          label: minutes === 0 ? "Don't fetch in the background" : `Fetch ${label.toLowerCase()}`,
          checked: minutes === autoFetchEvery,
          onSelect: () => setAutoFetchMinutes(minutes),
        })),
      ],
    });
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

  /** Why what's staged can't be added to an earlier commit now, or null if it can. */
  function fixupBlocked(): string | null {
    const blocked = integrationBlocked();
    if (blocked) return blocked;
    if (!(status?.headBranch ?? repo?.headBranch)) return "Check out a branch first";
    if (!status?.staged.length) return "Stage the changes that belong in this commit first";
    return null;
  }

  function fixup(c: CommitRow) {
    const branch = status?.headBranch ?? repo?.headBranch;
    if (!branch) return;
    setNotice(null);
    void runGit("Rewriting the commit…", (path) => fixupCommit(path, c.id, branch), {
      onSuccess: () => setNotice(`The staged changes are now part of “${c.summary}”.`),
    });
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
    // The branch checked out first, then local ones, then remote ones.
    const rank = (r: RefInfo) => (r.kind === "remote" ? 2 : r.short === headBranch ? 0 : 1);
    refs.sort((a, b) => rank(a) - rank(b) || a.short.localeCompare(b.short));
    const idle = busy === null;
    const blocked = integrationBlocked();
    const isHead = c.id === repo.headId;
    const where = headBranch ?? "HEAD";
    const items: MenuItem[] = [];
    // One branch's actions are right here; several get a menu each.
    if (refs.length === 1) items.push(...branchOnCommitItems(refs[0], true));
    else items.push(...refs.map((r) => ({ label: r.short, items: branchOnCommitItems(r, false) })));
    const host = actionHost(repo);
    const tags = repo.refs.filter((r) => r.target === c.id && r.kind === "tag");
    items.push(...tags.map((t) => ({ label: `Tag ${t.short}`, items: tagItems(host, t) })));
    if (items.length > 0) items.push("separator");
    items.push(
      { label: "Create branch here…", onSelect: () => newBranch({ id: c.id, label: shortId(c.id) }) },
      { label: "Create tag here…", disabled: !idle, onSelect: () => newTag(c) },
      {
        label: "New worktree here…",
        onSelect: () => openWorktreeDialog({ start: { rev: c.id, label: shortId(c.id) } }),
      },
      {
        label: "Check out this commit (detached HEAD)",
        disabled: !idle || (isHead && !headBranch),
        onSelect: () => checkoutCommit(c),
      },
      ...compareItems({ rev: c.id, label: shortId(c.id) }, isHead),
      "separator",
      {
        label: `Cherry-pick onto ${where}`,
        title: blocked ?? (isHead ? `${where} is on this commit` : `Copies this commit's changes onto ${where}`),
        disabled: blocked !== null || isHead,
        onSelect: () => applyCommit(c, "cherry-pick"),
      },
      {
        label: "Revert this commit",
        title: blocked ?? `Adds a commit to ${where} that undoes this one`,
        disabled: blocked !== null,
        onSelect: () => applyCommit(c, "revert"),
      },
      {
        label: `Reset ${where} to here`,
        title: blocked ?? (isHead ? `${where} is here already` : undefined),
        disabled: blocked !== null || isHead,
        items: [
          { label: "Soft: keep the changes, staged", onSelect: () => resetTo(c, "soft") },
          { label: "Mixed: keep the changes, unstaged", onSelect: () => resetTo(c, "mixed") },
          { label: "Hard: discard the changes…", danger: true, onSelect: () => resetTo(c, "hard") },
        ],
      },
      {
        label: "Add staged changes to this commit",
        title: fixupBlocked() ?? "Rewrites this commit with them, and the commits after it",
        disabled: fixupBlocked() !== null,
        onSelect: () => fixup(c),
      },
      {
        label: "Edit commits after this one…",
        title: editCommitsBlocked(c.id) ?? "Reorder, reword, squash or drop the commits after this one",
        disabled: editCommitsBlocked(c.id) !== null,
        onSelect: () => void editCommitsAfter(c.id),
      },
      ...(status?.bisect && !status.bisect.found
        ? [
            { label: "Say this commit works", disabled: busy !== null, onSelect: () => markCommit("good", c.id) },
            { label: "Say this commit is broken", disabled: busy !== null, onSelect: () => markCommit("bad", c.id) },
          ]
        : [
            {
              label: "Find what broke since this commit…",
              title: integrationBlocked() ?? "Tries the commits after it, to find the one that broke something",
              disabled: integrationBlocked() !== null || c.id === repo.headId || status?.bisect != null,
              onSelect: () => findBroken({ id: c.id, label: shortId(c.id) }),
            },
          ]),
      "separator",
      {
        label: "Save as patch…",
        // A patch file holds a commit's own changes, and a merge has none of its own.
        disabled: c.merge,
        title: c.merge ? "A merge commit can't be saved as a patch" : undefined,
        onSelect: () => void savePatch(c),
      },
      {
        label: "Copy commit SHA",
        onSelect: () =>
          void navigator.clipboard.writeText(c.id).catch((err) => setError(`Couldn't copy the SHA: ${err}`)),
      },
    );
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
    if (!active || opening || resolving) return;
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
  }, [active, opening, resolving]);

  const editors = useEditors();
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
        push: () => doPush(),
        sync: () => doSync(),
        newBranch: () => newBranch(),
        newWorktree: () => openWorktreeDialog(),
        compare: () => compareWith(headSide()),
        recover: showLost,
        applyPatch: applyPatchFile,
        sparse: () => setSparseDialog(true),
        engineProjects: engines.projects.filter(needsSetUp),
        setUpEngine: setUpProject,
        checkOutAll: repo?.sparse
          ? () => {
              const current = repo;
              void actionHost(current)
                .change("Checking out every file…", (path) => disableSparse(path))
                .then((problem) => problem && setError(problem));
            }
          : null,
        unityMerge:
          unity.info && unity.info.merging !== "noTool"
            ? { on: unity.info.merging === "on", set: mergeWithUnity }
            : null,
        lockFile: () => void lockAFile(),
        findBroken: () => findBroken(),
        deepen: repo?.shallow ? getFullHistory : null,
        addRemote: openRemoteDialog,
        newPull: pulls?.kind ? { kind: pulls.kind, blocked: cantCreatePull, run: () => void newPull() } : null,
        updateSubmodules: updateSubs,
        addSubmodule: openSubmoduleDialog,
        trackWithLfs: () => trackWithLfs(),
        pullLfs: () => void runGit("Downloading Git LFS files…", online(lfsPull)),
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
        searchCode: () =>
          openDialog({
            title: "Search changed code",
            message: "Finds commits that added or removed this text, matching case. It can take a while.",
            input: { value: search.query.trim(), placeholder: "Text in the code" },
            confirmLabel: "Search",
            onConfirm: searchCode,
          }),
        reload: () => repo && void load(repo.path, true),
        open: chooseRepo,
        openPath: (p) => void openPath(p),
        clone: () => openCloneDialog(),
        create: () => void newRepo(),
        folders: showFolders,
        settings: openSettings,
        checkout: checkoutRef,
        autoFetch: autoFetchEvery,
        setAutoFetch: setAutoFetchMinutes,
        theme: themeState.choice,
        setTheme: themeState.setChoice,
        terminals,
      }
    : null;

  /** Opens a file's history or blame from the palette, as it is in the working folder. */
  function fileFromPalette(file: string, blame: boolean) {
    setDiffTarget(null);
    setFileView({ file, mode: blame ? "blame" : "history", rev: null });
  }

  return (
    <TabActive.Provider value={active && !resolving}>
      <div className={`shell${repo ? "" : " no-repo"}${resolving ? " resolving" : ""}`} hidden={!active}>
        <Toolbar
          repo={repo}
          status={status}
          busy={busy}
          opening={opening !== null}
          pullMode={pullMode}
          recent={recent}
          search={{
            query: search.query,
            onQuery: searchFor,
            onStep: stepToMatch,
            matches: matches.length,
            current: matchPos,
          }}
          ci={ci}
          nextUndo={nextStep(history, repo?.path ?? null, "undo")}
          nextRedo={nextStep(history, repo?.path ?? null, "redo")}
          onUndo={() => undoOrRedo("undo")}
          onRedo={() => undoOrRedo("redo")}
          onOpen={chooseRepo}
          onOpenPath={openPath}
          onClone={() => openCloneDialog()}
          onCreate={() => void newRepo()}
          onCheckoutBranch={(name) => {
            const ref = repo?.refs.find((r) => r.kind === "local" && r.short === name);
            if (ref) checkoutRef(ref);
          }}
          lastFetch={autoFetch.lastFetch}
          fetchProblem={autoFetch.problem}
          onSync={() => doSync()}
          onPull={doPull}
          onPullModeChange={changePullMode}
          onFetch={doFetch}
          onPush={() => doPush()}
          onBranch={() => newBranch()}
          onRecover={showLost}
          onStash={stashChanges}
          onApplyStash={applyStash}
          onMenu={setMenu}
          onPalette={openPalette}
          terminal={{ open: terminals.open, onToggle: terminals.toggle }}
        />

        <div className="banners">
          {repo && search.query.trim() && (
            <SearchStrip
              query={search.query}
              run={search.run}
              matches={matches.length}
              onSearchCode={() => searchCode(search.query)}
              onSearchMessages={search.searchMessages}
              onStop={search.stop}
            />
          )}
          {status && (status.operation || status.conflicted.length > 0) && !resolving && (
            <OperationBanner
              operation={status.operation}
              conflicted={status.conflicted.map((e) => e.path)}
              busy={busy !== null}
              onStep={stepOperation}
              resolved={conflictsAt === stopKey}
              onResolve={showConflicts}
            />
          )}
          {repo && engines.offer && (
            <EngineBanner
              project={engines.offer}
              busy={busy !== null}
              onSetUp={() => engines.offer && setUpProject(engines.offer)}
              onDismiss={() => engines.offer && engines.dismiss(engines.offer)}
            />
          )}
          {repo && unity.offer && (
            <UnityBanner busy={busy !== null} onTurnOn={() => mergeWithUnity(true)} onDismiss={unity.dismiss} />
          )}
          {repo && status?.bisect && (
            <BisectBanner
              bisect={status.bisect}
              busy={busy !== null}
              onMark={markCommit}
              onStop={() => void runGit("Going back…", stopBisect, { selectHead: true })}
              onShow={jumpTo}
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
              <span>{notice.message}</span>
              <div className="banner-actions">
                {notice.actions.map((action) => (
                  <button
                    key={action.label}
                    className="link"
                    disabled={busy !== null}
                    onClick={() => {
                      setNotice(null);
                      action.run();
                    }}
                  >
                    {action.label}
                  </button>
                ))}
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
              onJump={jumpTo}
              onCheckout={checkoutRef}
              onRefMenu={refMenu}
              onStashMenu={stashMenu}
              locks={locksHere}
              onLockMenu={lockMenu}
              onSparse={() => setSparseDialog(true)}
              issues={issues}
              onIssueMenu={issueMenu}
              onRefDragStart={startDrag}
              onNewBranch={() => newBranch()}
              onStash={dirty && busy === null && repo.headId !== null ? stashChanges : undefined}
              onOpenWorktree={openWorktree}
              onWorktreeMenu={worktreeMenu}
              onNewWorktree={repo.commits.length > 0 ? () => openWorktreeDialog() : undefined}
              onSubmoduleMenu={submoduleMenu}
              onRemoteMenu={remoteMenu}
              onAddRemote={openRemoteDialog}
              onAddSubmodule={repo.headId !== null ? openSubmoduleDialog : undefined}
              pulls={pulls}
              onPullMenu={pullMenu}
              onNewPull={() => void newPull()}
              noNewPull={cantCreatePull}
              onSignIn={openSettings}
              ci={ci}
            />
            <main className="graph">
              {diffTarget ? (
                <DiffView
                  repoPath={repo.path}
                  target={diffTarget}
                  onClose={() => setDiffTarget(null)}
                  onChanged={refreshStatus}
                  gitBusy={busy !== null}
                  withLock={withLock}
                  onConfirm={openDialog}
                  onFileView={showFileView}
                  filesVersion={filesVersion}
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
              ) : recovering ? null : repo.commits.length === 0 && !dirty ? (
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
                  onStashMenu={(e, stash) => stashMenu(e, stash, true)}
                  onRefDragStart={startDrag}
                  onOpenChanges={showChanges}
                  ci={ci}
                />
              )}
              {recovering && (
                <LostCommitsView
                  repoPath={repo.path}
                  // Keeps what it found while a diff is in front of it.
                  hidden={diffTarget !== null || fileView !== null}
                  version={lostVersion}
                  stashes={repo.stashes}
                  picked={recovering.id}
                  onPick={pickLost}
                  onBringBack={bringBack}
                  gitBusy={busy !== null}
                  onClose={() => setRecovering(null)}
                />
              )}
            </main>
            {reviewing ? (
              <PullPanel
                key={`${reviewing.project} ${reviewing.number}`}
                repoPath={repo.path}
                pull={reviewingNow ?? reviewing}
                listed={!!reviewingNow}
                onCompared={(result) => setDiffTarget((t) => followRange(t, result))}
                busy={busy !== null}
                openPath={diffTarget?.kind === "range" ? diffTarget.file : null}
                onOpenFile={openDiff}
                onFileMenu={(e, f, rev) => fileMenu(e, { file: f.path }, rev, f.status !== "deleted")}
                onCommit={(id) => {
                  jumpFromFileView(id);
                  // Still there, to go on to the next commit.
                  setReviewing(reviewing);
                }}
                onOpenInBrowser={() => void openInBrowser(reviewing.url)}
                onMerge={(details, method, then) => confirmMerge(reviewing, details, method, then)}
                onMerged={fetchMerged}
                onClose={() => {
                  closeSide();
                  setDiffTarget((t) => (t?.kind === "range" ? null : t));
                }}
              />
            ) : comparing ? (
              <ComparePanel
                repoPath={repo.path}
                spec={comparing}
                onChange={(spec) => {
                  setDiffTarget(null);
                  setComparing(spec);
                }}
                version={repo.refs}
                onCompared={(result) => setDiffTarget((t) => followRange(t, result))}
                openPath={diffTarget?.kind === "range" ? diffTarget.file : null}
                onOpenFile={openDiff}
                onFileMenu={(e, f, rev) => fileMenu(e, { file: f.path }, rev, f.status !== "deleted")}
                onCommit={(id) => {
                  jumpFromFileView(id);
                  // Still there, to go on to the next commit.
                  setComparing(comparing);
                }}
                onClose={() => {
                  closeSide();
                  setDiffTarget((t) => (t?.kind === "range" ? null : t));
                }}
              />
            ) : wipSelected && status && !recovering ? (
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
                    entry,
                  );
                }}
                onChanged={refreshStatus}
                onCommitted={async (step) => {
                  record(repo.path, step);
                  await load(repo.path);
                }}
                gitBusy={busy !== null}
                withLock={withLock}
                onConfirm={openDialog}
                onDiscarded={(files) =>
                  setDiffTarget((t) => (t?.kind === "working" && files.includes(t.file) ? null : t))
                }
                draft={draft}
                onDraftChange={setDraft}
                missingMetas={companions}
                locks={locksHere}
                identity={identity?.path === repo.path ? identity.now : null}
                onIdentity={() => setIdentityDialog(true)}
                conventional={conventional}
                issue={issueOfBranch(status.headBranch ?? repo.headBranch, issues?.list ?? [])}
              />
            ) : (
              <DetailsPanel
                repoPath={repo.path}
                version={repo.refs}
                details={details}
                stash={details ? repo.stashes.find((s) => s.id === details.id) : undefined}
                loading={detailsLoading}
                error={detailsError}
                onJump={jumpTo}
                openPath={diffTarget?.kind === "commit" ? diffTarget.file : null}
                ci={ci}
                onSignIn={openSettings}
                onOpenFile={(f) =>
                  details && openDiff({ kind: "commit", id: f.commit ?? details.id, file: f.path, oldFile: f.oldPath })
                }
                // The commit whose files are listed, which may not be the one just selected.
                onFileMenu={(e, f) =>
                  details &&
                  // A stash's new files aren't part of any history.
                  fileMenu(e, { file: f.path }, details.id, f.status !== "deleted" && !f.commit, !f.commit)
                }
              />
            )}
            <PanelResizer />
            {terminals.open && <TerminalPanel terminals={terminals} active={active} repoPath={repo.path} />}
            <StatusBar
              repo={repo}
              status={status}
              lastFetch={autoFetch.lastFetch}
              fetchProblem={autoFetch.problem}
              onDeepen={repo.shallow && busy === null ? getFullHistory : undefined}
              onShowChanges={showChanges}
              onFetchMenu={fetchMenu}
              terminal={<TerminalStatus terminals={terminals} />}
            />
            {status && (stopped || conflicts > 0 || resolving) && (
              <ConflictResolver
                key={stopKey}
                repoPath={repo.path}
                status={status}
                refs={repo.refs}
                request={resolving}
                onClose={() => setResolving(null)}
                onChanged={refreshStatus}
                onStep={stepOperation}
                gitBusy={busy !== null}
                withLock={withLock}
                onConfirm={openDialog}
                filesVersion={filesVersion}
                active={active}
              />
            )}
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
                  <button className="secondary" onClick={() => void newRepo()} disabled={opening !== null}>
                    Create a repository
                  </button>
                  <button className="secondary" onClick={showFolders} disabled={opening !== null}>
                    See all folders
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
        {remoteDialog && repo && (
          <RemoteDialog
            initialName={repo.remotes?.length ? "" : "origin"}
            onAdd={createRemote}
            onClose={() => setRemoteDialog(false)}
          />
        )}
        {sparseDialog && repo && (
          <SparseDialog
            repoPath={repo.path}
            current={repo.sparse ?? null}
            onSave={(folders) =>
              actionHost(repo).change(
                folders.length === 0 ? "Checking out the files at the top…" : "Checking out folders…",
                (path) => setSparse(path, folders),
              )
            }
            onCheckOutAll={() => actionHost(repo).change("Checking out every file…", (path) => disableSparse(path))}
            onClose={() => setSparseDialog(false)}
          />
        )}
        {identityDialog && repo && identity?.path === repo.path && (
          <IdentityDialog
            identity={identity.now}
            onSave={(name, email) =>
              withLock("Saving who commits here…", async () => {
                try {
                  await setIdentity(repo.path, name, email);
                } catch (e) {
                  return String(e);
                } finally {
                  await loadIdentity(repo.path);
                }
              })
            }
            onClose={() => setIdentityDialog(false)}
          />
        )}
        {pullDialog && (
          <PullRequestDialog
            draft={pullDialog}
            onCreate={(pull) => makePull(pullDialog, pull)}
            onBrowser={(target, base) => writePullInBrowser(pullDialog, target, base)}
            onClose={() => setPullDialog(null)}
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
