import type {
  AccountPage,
  CommitRow,
  EngineProject,
  ForgeKind,
  PullMode,
  RefInfo,
  RepoSnapshot,
  StashInfo,
  SubmoduleInfo,
  UndoStep,
  WorkingStatus,
} from "../types";
import { AUTO_FETCH_CHOICES } from "./autoFetch";
import { diffLayout, setDiffLayout } from "./diffLayout";
import { ENGINE_NAMES } from "./engines";
import { remoteBranchName, shortId } from "./format";
import { fuzzyMatch, fuzzyMatchPath } from "./fuzzy";
import { MOD } from "./platform";
import { PULL_WORDS } from "./pulls";
import { changeCount } from "./status";
import { syncStep } from "./sync";
import { THEME_CHOICES, type ThemeChoice } from "./theme";
import { outOfStep, submoduleFolder } from "./submodule";
import { TOGGLE_KEYS } from "./terminalKeys";
import { describeStep } from "./undo";
import { cantOpen, folderName, worktreeCheckout } from "./worktree";
import type { Terminals } from "../useTerminals";

export const PULL_MODES: { mode: PullMode; label: string }[] = [
  { mode: "default", label: "Pull (follow git config)" },
  { mode: "merge", label: "Pull (fast-forward if possible)" },
  { mode: "ff-only", label: "Pull (fast-forward only)" },
  { mode: "rebase", label: "Pull (rebase)" },
];

export type PaletteKind = "command" | "branch" | "file" | "commit";

/** Something the palette lists. */
export interface PaletteItem {
  key: string;
  kind: PaletteKind;
  label: string;
  /** Shown on the right, such as a shortcut or a path. */
  detail?: string;
  /** Other things to find it by, for what its label doesn't say. */
  terms?: string[];
  /** Why it can't run now. Set means it's listed but can't be chosen. */
  disabled?: string;
  /** Indexes of the label's characters the query matched. */
  positions?: number[];
  run: () => void;
}

export type PaletteCommand = Omit<PaletteItem, "positions">;

/** What the commands can see and do. */
export interface CommandContext {
  repo: RepoSnapshot | null;
  status: WorkingStatus | null;
  /** Whether a git operation may start: a repository is open and nothing else is running. */
  idle: boolean;
  pullMode: PullMode;
  recent: string[];
  nextUndo: UndoStep | null;
  nextRedo: UndoStep | null;
  fetch: () => void;
  pull: (mode: PullMode) => void;
  push: () => void;
  /** Pulls, then pushes. */
  sync: () => void;
  newBranch: () => void;
  newWorktree: () => void;
  addRemote: () => void;
  /** Lists commits nothing points to any more. */
  recover: () => void;
  /** Asks for a patch file to apply. */
  applyPatch: () => void;
  /** Asks which folders to check out. */
  sparse: () => void;
  /** Checks every folder out again; null when they all are. */
  checkOutAll: (() => void) | null;
  /** The Godot and Unreal projects that have setting up left to do. */
  engineProjects: EngineProject[];
  setUpEngine: (project: EngineProject) => void;
  /** Whether a Unity project's scenes are merged with Unity's tool; null where they can't be. */
  unityMerge: { on: boolean; set: (on: boolean) => void } | null;
  /** Asks for a file to lock with Git LFS. */
  lockFile: () => void;
  /** Looks for the commit that broke something. */
  findBroken: () => void;
  /** Gets the rest of the history; null when it's all here. */
  deepen: (() => void) | null;
  /** Asks for a branch, tag or commit to compare what's checked out with. */
  compare: () => void;
  /** Starts a pull request from the branch checked out, unless something's in the way; null if there's nowhere to. */
  newPull: { kind: ForgeKind; blocked: string | undefined; run: () => void } | null;
  /** Sets up the submodules given if needed and checks out their recorded commits. */
  updateSubmodules: (subs: SubmoduleInfo[]) => void;
  addSubmodule: () => void;
  /** Asks for a pattern to store with Git LFS. */
  trackWithLfs: () => void;
  /** Downloads the large files of the commit checked out. */
  pullLfs: () => void;
  stash: () => void;
  applyStash: (stash: StashInfo, pop: boolean) => void;
  undo: () => void;
  redo: () => void;
  showChanges: () => void;
  searchCommits: () => void;
  /** Asks for text to find in the code commits changed. */
  searchCode: () => void;
  reload: () => void;
  open: () => void;
  openPath: (path: string) => void;
  clone: () => void;
  create: () => void;
  /** Shows every repository in a folder. */
  folders: () => void;
  /** Opens the settings, at an account if one is given. */
  settings: (page?: AccountPage) => void;
  checkout: (ref: RefInfo) => void;
  /** Minutes between background fetches; 0 for never. */
  autoFetch: number;
  setAutoFetch: (minutes: number) => void;
  theme: ThemeChoice;
  setTheme: (choice: ThemeChoice) => void;
  terminals: Pick<Terminals, "open" | "services" | "toggle" | "newShell" | "show" | "start" | "stop" | "restart">;
}

const BUSY = "Wait for the git operation in progress to finish";
const baseName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

/** Showing the terminal, and starting and stopping the commands saved for the repository. */
function terminalCommands(terminals: CommandContext["terminals"]): PaletteCommand[] {
  return [
    {
      key: "terminal",
      kind: "command",
      label: terminals.open ? "Hide terminal" : "Show terminal",
      detail: TOGGLE_KEYS,
      run: terminals.toggle,
    },
    { key: "terminal:new", kind: "command", label: "New terminal", run: terminals.newShell },
    ...terminals.services.flatMap(({ command: { id, name, command }, status }): PaletteCommand[] => {
      const item = (verb: string, run: () => void, disabled?: string): PaletteCommand => ({
        key: `run:${verb}:${id}`,
        kind: "command",
        label: `${verb} ${name}`,
        detail: command,
        disabled,
        run,
      });
      const start = () => {
        terminals.start(id);
        terminals.show(id);
      };
      if (status !== "running" && status !== "stopping") return [item("Start", start)];
      const stopping = status === "stopping" ? "It's stopping" : undefined;
      return [item("Stop", () => terminals.stop(id), stopping), item("Restart", () => terminals.restart(id), stopping)];
    }),
  ];
}

/** The palette's commands and branches, in the order they're listed before anything is typed. */
export function buildCommands(ctx: CommandContext): PaletteCommand[] {
  const { repo, status, idle } = ctx;
  const repoCommands: PaletteCommand[] = [];
  if (repo) {
    const branch = status ? status.headBranch : repo.headBranch;
    const upstream = status?.upstream ?? null;
    const changes = changeCount(status);
    const notIdle = idle ? undefined : BUSY;
    const noPull = !branch ? "Check out a branch to pull" : !upstream ? `${branch} has no upstream branch` : notIdle;
    const latest = repo.stashes[0];
    repoCommands.push(
      {
        key: "undo",
        kind: "command",
        label: ctx.nextUndo ? `Undo ${describeStep(ctx.nextUndo)}` : "Undo",
        disabled: ctx.nextUndo ? notIdle : "Nothing to undo",
        run: ctx.undo,
      },
      {
        key: "redo",
        kind: "command",
        label: ctx.nextRedo ? `Redo ${describeStep(ctx.nextRedo)}` : "Redo",
        disabled: ctx.nextRedo ? notIdle : "Nothing to redo",
        run: ctx.redo,
      },
      { key: "fetch", kind: "command", label: "Fetch all remotes", disabled: notIdle, run: ctx.fetch },
      ...PULL_MODES.map(({ mode, label }) => ({
        key: `pull:${mode}`,
        kind: "command" as const,
        label,
        detail: mode === ctx.pullMode ? "Used by the toolbar" : undefined,
        disabled: noPull,
        run: () => ctx.pull(mode),
      })),
      {
        key: "sync",
        kind: "command",
        label: "Sync",
        detail: "pull, then push",
        disabled: noPull ?? (syncStep(status).kind === "sync" ? undefined : "Only for a branch both ahead and behind"),
        run: ctx.sync,
      },
      {
        key: "push",
        kind: "command",
        label: upstream ? "Push" : "Push and track on the remote",
        detail: branch ?? undefined,
        disabled: branch ? notIdle : "Check out a branch to push",
        run: ctx.push,
      },
      {
        key: "branch",
        kind: "command",
        label: "Create branch…",
        detail: "at the selected commit",
        disabled: repo.commits.length === 0 ? "Make a first commit first" : notIdle,
        run: ctx.newBranch,
      },
      {
        key: "stash",
        kind: "command",
        label: "Stash changes…",
        disabled: !repo.headId
          ? "Make a first commit before stashing"
          : changes === 0
            ? "No changes to stash"
            : notIdle,
        run: ctx.stash,
      },
      {
        key: "stash:pop",
        kind: "command",
        label: "Pop latest stash",
        detail: latest?.message,
        disabled: latest ? notIdle : "No stashes",
        run: () => latest && ctx.applyStash(latest, true),
      },
      {
        key: "stash:apply",
        kind: "command",
        label: "Apply latest stash",
        detail: latest?.message,
        disabled: latest ? notIdle : "No stashes",
        run: () => latest && ctx.applyStash(latest, false),
      },
      {
        key: "changes",
        kind: "command",
        label: "Show working changes",
        detail: changes > 0 ? `${changes} changed` : undefined,
        disabled: changes > 0 ? undefined : "No changes",
        run: ctx.showChanges,
      },
      { key: "search", kind: "command", label: "Search commits", detail: `${MOD}F`, run: ctx.searchCommits },
      { key: "search-code", kind: "command", label: "Search changed code…", run: ctx.searchCode },
      {
        key: "compare",
        kind: "command",
        label: "Compare with…",
        detail: branch ?? undefined,
        terms: ["diff"],
        disabled: repo.headId ? undefined : "Make a first commit first",
        run: ctx.compare,
      },
      {
        key: "findBroken",
        kind: "command",
        label: "Find the commit that broke something…",
        terms: ["bisect", "regression"],
        disabled: notIdle,
        run: ctx.findBroken,
      },
      {
        key: "recover",
        kind: "command",
        label: "Recover lost commits…",
        terms: ["reflog", "dropped stash", "deleted branch"],
        run: ctx.recover,
      },
      {
        key: "sparse",
        kind: "command",
        label: "Choose folders to check out…",
        terms: ["sparse checkout", "partial checkout"],
        disabled: !repo.headId ? "Make a first commit first" : notIdle,
        run: ctx.sparse,
      },
      ...(ctx.checkOutAll
        ? [
            {
              key: "sparse:off",
              kind: "command" as const,
              label: "Check out every folder",
              terms: ["sparse checkout", "disable"],
              disabled: notIdle,
              run: ctx.checkOutAll,
            },
          ]
        : []),
      ...ctx.engineProjects.map((p): PaletteCommand => ({
        key: `engine:${p.engine}:${p.path}`,
        kind: "command",
        label: `Set up ${ENGINE_NAMES[p.engine]} project${p.path ? ` in ${p.path}` : ""}`,
        terms: ["gitignore", "lfs"],
        disabled: notIdle,
        run: () => ctx.setUpEngine(p),
      })),
      {
        key: "patch:apply",
        kind: "command",
        label: "Apply patch…",
        terms: ["git am", "diff file", "mbox"],
        disabled: !repo.headId ? "Make a first commit first" : notIdle,
        run: ctx.applyPatch,
      },
      ...(ctx.deepen
        ? [
            {
              key: "deepen",
              kind: "command" as const,
              label: "Get the rest of the history",
              terms: ["shallow", "unshallow"],
              disabled: notIdle,
              run: ctx.deepen,
            },
          ]
        : []),
      { key: "reload", kind: "command", label: "Reload the repository", disabled: notIdle, run: ctx.reload },
      {
        key: "worktree",
        kind: "command",
        label: "New worktree…",
        disabled: repo.commits.length === 0 ? "Make a first commit first" : notIdle,
        run: ctx.newWorktree,
      },
      { key: "remote:add", kind: "command", label: "Add remote…", disabled: notIdle, run: ctx.addRemote },
      ...(ctx.newPull
        ? [
            {
              key: "pull-request",
              kind: "command" as const,
              label: `Create ${PULL_WORDS[ctx.newPull.kind].one}…`,
              // Whichever they're used to calling it.
              terms: ["pull request", "merge request", "PR", "MR"],
              disabled: ctx.newPull.blocked,
              run: ctx.newPull.run,
            },
          ]
        : []),
      // Other worktrees open in a tab of their own, like other repositories.
      ...repo.worktrees
        .filter((w) => cantOpen(w) === null)
        .map((w) => ({
          key: `worktree:${w.path}`,
          kind: "command" as const,
          label: `Open worktree ${folderName(w.path)}`,
          detail: worktreeCheckout(w),
          run: () => ctx.openPath(w.path),
        })),
      ...terminalCommands(ctx.terminals),
      {
        key: "submodule:add",
        kind: "command",
        label: "Add submodule…",
        disabled: repo.headId ? notIdle : "Make a first commit first",
        run: ctx.addSubmodule,
      },
      {
        key: "lfs:track",
        kind: "command",
        label: "Track files with Git LFS…",
        detail: repo.lfs.patterns.length > 0 ? repo.lfs.patterns.join(" ") : undefined,
        disabled: repo.lfs.state === "notInstalled" ? "Git LFS isn't installed" : notIdle,
        run: ctx.trackWithLfs,
      },
    );
    // Also how to try again after setting up downloaded nothing.
    if (ctx.unityMerge) {
      const { on, set } = ctx.unityMerge;
      repoCommands.push({
        key: "unity:merge",
        kind: "command",
        label: on ? "Stop merging scenes with Unity's tool" : "Merge scenes with Unity's tool",
        terms: ["prefab", "smart merge", "yaml"],
        disabled: notIdle,
        run: () => set(!on),
      });
    }
    if (repo.lfs.state === "ready") {
      repoCommands.push({
        key: "lfs:lock",
        kind: "command",
        label: "Lock a file…",
        detail: "Git LFS",
        disabled: notIdle,
        run: ctx.lockFile,
      });
      repoCommands.push({
        key: "lfs:pull",
        kind: "command",
        label: "Download Git LFS files",
        disabled: notIdle,
        run: ctx.pullLfs,
      });
    }
    if (repo.submodules.length > 0) {
      const behind = outOfStep(repo.submodules);
      repoCommands.push(
        {
          key: "submodule:update",
          kind: "command",
          label: "Set up and update submodules",
          detail: behind.length > 0 ? `${behind.length} to update` : undefined,
          disabled:
            behind.length > 0
              ? notIdle
              : repo.submodules.every((s) => s.state === "inStep")
                ? "Every submodule is at its recorded commit"
                : "No submodules can be set up or updated",
          run: () => ctx.updateSubmodules(behind),
        },
        // Submodules open in a tab of their own, like other repositories.
        ...repo.submodules
          .filter((s) => s.checkedOut !== null)
          .map((s) => ({
            key: `submodule:${s.path}`,
            kind: "command" as const,
            label: `Open submodule ${s.path}`,
            run: () => ctx.openPath(submoduleFolder(repo.path, s)),
          })),
      );
    }
  }

  const others = ctx.recent.filter((p) => p !== repo?.path);
  const repoSwitching: PaletteCommand[] = [
    ...others.map((p) => ({
      key: `open:${p}`,
      kind: "command" as const,
      label: `Open ${baseName(p)}`,
      detail: p,
      run: () => ctx.openPath(p),
    })),
    { key: "open", kind: "command", label: "Open a repository…", run: ctx.open },
    { key: "clone", kind: "command", label: "Clone a repository…", run: ctx.clone },
    { key: "create", kind: "command", label: "Create a repository…", run: ctx.create },
    {
      key: "folders",
      kind: "command",
      label: "Show all folders",
      terms: ["Folders", "Worktree dashboard", "Repositories", "Safe to delete"],
      run: ctx.folders,
    },
    {
      key: "settings",
      kind: "command",
      label: "Settings…",
      detail: `${MOD},`,
      terms: ["Preferences", "Integrations", "Accounts"],
      run: () => ctx.settings(),
    },
    {
      key: "github",
      kind: "command",
      label: "GitHub account…",
      detail: "Sign in or out",
      terms: ["Sign in to GitHub", "Sign out of GitHub", "Connect GitHub"],
      run: () => ctx.settings("github"),
    },
    {
      key: "gitlab",
      kind: "command",
      label: "GitLab account…",
      detail: "Sign in or out",
      terms: ["Sign in to GitLab", "Sign out of GitLab", "Connect GitLab"],
      run: () => ctx.settings("gitlab"),
    },
    {
      key: "gitlab-token",
      kind: "command",
      label: "Self-hosted GitLab…",
      detail: "Add an access token",
      terms: ["Sign in to self-hosted GitLab", "Connect self-hosted GitLab"],
      run: () => ctx.settings("token"),
    },
    ...AUTO_FETCH_CHOICES.map(({ minutes, label }) => ({
      key: `autofetch:${minutes}`,
      kind: "command" as const,
      label: `Fetch in the background: ${label}`,
      detail: minutes === ctx.autoFetch ? "Current" : undefined,
      run: () => ctx.setAutoFetch(minutes),
    })),
    {
      key: "diff-layout",
      kind: "command",
      label: diffLayout() === "split" ? "Show diffs in one column" : "Show diffs side by side",
      run: () => setDiffLayout(diffLayout() === "split" ? "unified" : "split"),
    },
    ...THEME_CHOICES.map(({ choice, label }) => ({
      key: `theme:${choice}`,
      kind: "command" as const,
      label: `Theme: ${label}`,
      detail: choice === ctx.theme ? "Current" : undefined,
      run: () => ctx.setTheme(choice),
    })),
  ];

  const branches: PaletteCommand[] = [];
  if (repo) {
    const head = status ? status.headBranch : repo.headBranch;
    const locals = new Set(repo.refs.filter((r) => r.kind === "local").map((r) => r.short));
    const byName = (a: RefInfo, b: RefInfo) => a.short.localeCompare(b.short, undefined, { numeric: true });
    for (const ref of repo.refs.filter((r) => r.kind === "local").sort(byName)) {
      branches.push({
        key: `branch:${ref.name}`,
        kind: "branch",
        label: `Check out ${ref.short}`,
        disabled: ref.short === head ? "Already checked out" : idle ? undefined : BUSY,
        run: () => ctx.checkout(ref),
      });
    }
    // A remote branch with a local one of the same name is checked out through that.
    for (const ref of repo.refs.filter((r) => r.kind === "remote").sort(byName)) {
      const name = remoteBranchName(ref);
      if (locals.has(name)) continue;
      branches.push({
        key: `branch:${ref.name}`,
        kind: "branch",
        label: `Check out ${name}`,
        detail: ref.short,
        disabled: idle ? undefined : BUSY,
        run: () => ctx.checkout(ref),
      });
    }
  }

  return [...repoCommands, ...branches, ...repoSwitching];
}

/** Where the palette finds files and commits, which it only lists once something is typed. */
export interface PaletteSources {
  commands: PaletteCommand[];
  commits: CommitRow[];
  files: string[];
  onCommit: (id: string) => void;
  /** Opens a file's history, or with `blame` its blame. */
  onFile: (file: string, blame: boolean) => void;
}

const MAX_FILES = 30;
const MAX_COMMITS = 20;

/** Sorts matches best first; among equals, ones that can run come first, then the original order. */
function ranked<T extends { disabled?: string }>(found: { item: T; score: number; index: number }[]): T[] {
  return found
    .sort(
      (a, b) =>
        b.score - a.score || Number(Boolean(a.item.disabled)) - Number(Boolean(b.item.disabled)) || a.index - b.index,
    )
    .map((f) => f.item);
}

/** Whether `query`'s characters all appear in `text`, in order. */
function inOrder(text: string, query: string): boolean {
  let from = 0;
  for (const c of query) {
    from = text.indexOf(c, from) + 1;
    if (from === 0) return false;
  }
  return true;
}

/**
 * The palette's list for `query`: matching commands and branches, then
 * files, then commits. A blank query lists every command and branch, with
 * those that can run first.
 */
export function searchPalette(sources: PaletteSources, query: string): PaletteItem[] {
  const q = query.trim();
  const commands = ranked(
    sources.commands.flatMap((c, index) => {
      const m = fuzzyMatch(c.label, q);
      if (m) return [{ item: { ...c, positions: m.positions }, score: m.score, index }];
      // After a label that matches as well, since the row doesn't show why it's there.
      const scores = (c.terms ?? []).flatMap((term) => fuzzyMatch(term, q)?.score ?? []);
      return scores.length > 0 ? [{ item: { ...c, positions: [] }, score: Math.max(...scores) - 10, index }] : [];
    }),
  );
  if (!q) return commands;
  const squeezed = q.toLowerCase().replace(/\s+/g, "");

  const files = ranked(
    sources.files.flatMap((file, index) => {
      // Most paths fail this quick test, which keeps a big repository quick to search.
      if (!inOrder(file.toLowerCase(), squeezed)) return [];
      const m = fuzzyMatchPath(file, q);
      if (!m) return [];
      const item: PaletteItem = {
        key: `file:${file}`,
        kind: "file",
        label: file,
        positions: m.positions,
        run: () => sources.onFile(file, false),
      };
      return [{ item, score: m.score, index }];
    }),
  ).slice(0, MAX_FILES);

  // Commits by the start of their id, else by their message.
  const commitItem = (c: CommitRow, positions: number[]): PaletteItem => ({
    key: `commit:${c.id}`,
    kind: "commit",
    label: c.summary,
    detail: `${shortId(c.id)} · ${c.author}`,
    positions,
    run: () => sources.onCommit(c.id),
  });
  const lower = q.toLowerCase();
  // Looked for through every commit, before any limit, wherever it is in the graph.
  const named = /^[0-9a-f]{4,}$/.test(lower) ? sources.commits.find((c) => c.id.startsWith(lower)) : undefined;
  const found: { item: PaletteItem; score: number; index: number }[] = [];
  sources.commits.forEach((c, index) => {
    if (c === named || !inOrder(c.summary.toLowerCase(), squeezed)) return;
    const m = fuzzyMatch(c.summary, q);
    if (m) found.push({ item: commitItem(c, m.positions), score: m.score, index });
  });
  const commits = ranked(found).slice(0, MAX_COMMITS);
  // A commit named by its id is what was asked for.
  if (named) {
    const m = fuzzyMatch(named.summary, q);
    return [commitItem(named, m?.positions ?? []), ...commands, ...files, ...commits];
  }
  return [...commands, ...files, ...commits];
}
