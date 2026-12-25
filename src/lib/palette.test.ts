import { describe, expect, it, vi } from "vitest";
import type { CommitRow, RepoSnapshot, SubmoduleInfo, WorkingStatus } from "../types";
import { buildCommands, searchPalette, type CommandContext } from "./palette";

const repo: RepoSnapshot = {
  path: "/repo",
  name: "repo",
  headBranch: "main",
  headId: "c1",
  refs: [
    { name: "refs/heads/main", short: "main", kind: "local", target: "c1" },
    { name: "refs/heads/feat/x", short: "feat/x", kind: "local", target: "c1" },
    { name: "refs/remotes/origin/main", short: "origin/main", kind: "remote", target: "c1" },
    { name: "refs/remotes/origin/spike", short: "origin/spike", kind: "remote", target: "c1" },
    { name: "refs/tags/v1", short: "v1", kind: "tag", target: "c1" },
  ],
  stashes: [],
  worktrees: [],
  submodules: [],
  lfs: { patterns: [], state: "unused" },
  commits: [],
  graph: { width: 1, runs: [], bends: [] },
};
const status: WorkingStatus = {
  staged: [],
  unstaged: [],
  conflicted: [],
  headId: "c1",
  headBranch: "main",
  upstream: "origin/main",
  ahead: 0,
  behind: 0,
  operation: null,
};

const terminals: CommandContext["terminals"] = {
  open: false,
  services: [],
  toggle: vi.fn(),
  newShell: vi.fn(),
  show: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  restart: vi.fn(),
};

function context(over: Partial<CommandContext> = {}): CommandContext {
  return {
    repo,
    status,
    idle: true,
    pullMode: "default",
    recent: [],
    nextUndo: null,
    nextRedo: null,
    fetch: vi.fn(),
    pull: vi.fn(),
    push: vi.fn(),
    sync: vi.fn(),
    newBranch: vi.fn(),
    newWorktree: vi.fn(),
    compare: vi.fn(),
    recover: vi.fn(),
    applyPatch: vi.fn(),
    sparse: vi.fn(),
    checkOutAll: null,
    engineProjects: [],
    setUpEngine: vi.fn(),
    unityMerge: null,
    lockFile: vi.fn(),
    findBroken: vi.fn(),
    deepen: null,
    addRemote: vi.fn(),
    updateSubmodules: vi.fn(),
    addSubmodule: vi.fn(),
    newPull: null,
    trackWithLfs: vi.fn(),
    pullLfs: vi.fn(),
    stash: vi.fn(),
    applyStash: vi.fn(),
    undo: vi.fn(),
    redo: vi.fn(),
    showChanges: vi.fn(),
    searchCommits: vi.fn(),
    searchCode: vi.fn(),
    reload: vi.fn(),
    terminals,
    open: vi.fn(),
    openPath: vi.fn(),
    clone: vi.fn(),
    create: vi.fn(),
    folders: vi.fn(),
    settings: vi.fn(),
    checkout: vi.fn(),
    autoFetch: 2,
    setAutoFetch: vi.fn(),
    theme: "ember",
    setTheme: vi.fn(),
    ...over,
  };
}

const find = (ctx: CommandContext, key: string) => buildCommands(ctx).find((c) => c.key === key);

describe("buildCommands", () => {
  it("offers Sync only when there's something to pull and to push", () => {
    expect(find(context(), "sync")?.disabled).toBe("Only for a branch both ahead and behind");
    expect(find(context({ status: { ...status, upstream: null } }), "sync")?.disabled).toMatch(/no upstream/);
    const ctx = context({ status: { ...status, ahead: 1, behind: 1 } });
    expect(find(ctx, "sync")?.disabled).toBeUndefined();
    find(ctx, "sync")?.run();
    expect(ctx.sync).toHaveBeenCalled();
  });

  it("says why a command can't run", () => {
    expect(find(context(), "undo")?.disabled).toBe("Nothing to undo");
    expect(find(context(), "stash")?.disabled).toBe("No changes to stash");
    expect(find(context({ idle: false }), "fetch")?.disabled).toMatch(/Wait for/);
    expect(find(context({ status: { ...status, upstream: null } }), "pull:rebase")?.disabled).toBe(
      "main has no upstream branch",
    );
    expect(find(context(), "fetch")?.disabled).toBeUndefined();
  });

  it("applies a patch once there's a commit to apply it on", () => {
    expect(find(context({ repo: { ...repo, headId: null } }), "patch:apply")?.disabled).toBe(
      "Make a first commit first",
    );
    const ctx = context();
    find(ctx, "patch:apply")?.run();
    expect(ctx.applyPatch).toHaveBeenCalled();
  });

  it("offers to check out every folder only when some are left out", () => {
    expect(find(context(), "sparse:off")).toBeUndefined();
    const checkOutAll = vi.fn();
    find(context({ checkOutAll }), "sparse:off")?.run();
    expect(checkOutAll).toHaveBeenCalled();
  });

  it("sets up a Godot or Unreal project that needs it", () => {
    const project = { engine: "unreal" as const, path: "game", unignored: ["Saved/"], notInLfs: [] };
    const ctx = context({ engineProjects: [project] });
    const command = buildCommands(ctx).find((c) => c.label === "Set up Unreal project in game");
    command?.run();
    expect(ctx.setUpEngine).toHaveBeenCalledWith(project);
  });

  it("checks out local branches, and remote ones that have no local branch", () => {
    const ctx = context();
    const branches = buildCommands(ctx).filter((c) => c.kind === "branch");
    expect(branches.map((b) => [b.label, b.disabled ?? null])).toEqual([
      ["Check out feat/x", null],
      ["Check out main", "Already checked out"],
      ["Check out spike", null],
    ]);
    branches[2].run();
    expect(ctx.checkout).toHaveBeenCalledWith(repo.refs[3]);
  });

  it("names a remote branch as its remote's fetch mapping does", () => {
    const nested = {
      name: "refs/remotes/team/up/topic/sub",
      short: "team/up/topic/sub",
      kind: "remote" as const,
      target: "c1",
      branch: "topic/sub",
    };
    const ctx = context({ repo: { ...repo, refs: [...repo.refs, nested] } });
    expect(buildCommands(ctx).map((c) => c.label)).toContain("Check out topic/sub");
  });

  it("offers only opening, cloning, creating, folders and settings without a repository", () => {
    const ctx = context({ repo: null, status: null, idle: false, recent: ["/code/other"] });
    expect(buildCommands(ctx).map((c) => c.label)).toEqual([
      "Open other",
      "Open a repository…",
      "Clone a repository…",
      "Create a repository…",
      "Show all folders",
      "Settings…",
      "GitHub account…",
      "GitLab account…",
      "Self-hosted GitLab…",
      "Fetch in the background: Every minute",
      "Fetch in the background: Every 2 minutes",
      "Fetch in the background: Every 5 minutes",
      "Fetch in the background: Every 15 minutes",
      "Fetch in the background: Never",
      "Show diffs side by side",
      "Theme: Ember (dark)",
      "Theme: Daylight (light)",
      "Theme: Follow the system",
    ]);
  });

  it("switches theme, marking the current one", () => {
    const ctx = context({ theme: "system" });
    const themes = buildCommands(ctx).filter((c) => c.key.startsWith("theme:"));
    expect(themes.map((t) => t.detail ?? null)).toEqual([null, null, "Current"]);
    themes[1].run();
    expect(ctx.setTheme).toHaveBeenCalledWith("daylight");
  });
});

describe("settings commands", () => {
  it("finds an account by what it's for, and opens the settings at it", () => {
    const ctx = context();
    const search = (query: string) =>
      searchPalette(
        { commands: buildCommands(ctx), commits: [], files: [], onCommit: vi.fn(), onFile: vi.fn() },
        query,
      );
    expect(search("sign in").map((i) => i.key)).toEqual(expect.arrayContaining(["github", "gitlab"]));
    const [first] = search("sign in to gitlab");
    expect(first.key).toBe("gitlab");
    first.run();
    expect(ctx.settings).toHaveBeenLastCalledWith("gitlab");
    const [integrations] = search("integrations");
    expect(integrations.key).toBe("settings");
    integrations.run();
    expect(ctx.settings).toHaveBeenLastCalledWith();
  });
});

describe("worktree commands", () => {
  const wt = { head: "c1", main: false, bare: false, current: false, locked: null, prunable: null };
  const worktrees = [
    { ...wt, path: "/repo", branch: "main", main: true, current: true },
    { ...wt, path: "/repo-x", branch: "feat/x" },
    { ...wt, path: "/repo-gone", branch: null, prunable: "gone" },
  ];

  it("makes a worktree once there's a commit to start from", () => {
    const ctx = context();
    expect(find(ctx, "worktree")?.disabled).toBe("Make a first commit first");
    const withCommit = context({ repo: { ...repo, commits: [{ id: "c1" } as CommitRow] } });
    find(withCommit, "worktree")?.run();
    expect(withCommit.newWorktree).toHaveBeenCalled();
  });

  it("opens the other worktrees that are there", () => {
    const ctx = context({ repo: { ...repo, worktrees } });
    const open = buildCommands(ctx).filter((c) => c.key.startsWith("worktree:"));
    expect(open.map((c) => [c.label, c.detail])).toEqual([["Open worktree repo-x", "feat/x"]]);
    open[0].run();
    expect(ctx.openPath).toHaveBeenCalledWith("/repo-x");
  });
});

describe("submodule commands", () => {
  const sub = { name: null, url: null, recorded: "a1", changes: false };
  const submodules = [
    { ...sub, path: "lib", checkedOut: "a1", state: "inStep" as const },
    { ...sub, path: "fonts", checkedOut: null, state: "notSetUp" as const },
  ];

  it("adds one once there's a commit", () => {
    expect(find(context(), "submodule:add")?.disabled).toBeUndefined();
    expect(find(context({ repo: { ...repo, headId: null } }), "submodule:add")?.disabled).toBe(
      "Make a first commit first",
    );
  });

  it("updates the ones out of step and opens the ones set up", () => {
    expect(find(context(), "submodule:update")).toBeUndefined();
    const ctx = context({ repo: { ...repo, submodules } });
    const update = find(ctx, "submodule:update");
    expect(update?.detail).toBe("1 to update");
    update?.run();
    expect(ctx.updateSubmodules).toHaveBeenCalledWith([submodules[1]]);
    expect(find(ctx, "submodule:fonts")).toBeUndefined();
    find(ctx, "submodule:lib")?.run();
    expect(ctx.openPath).toHaveBeenCalledWith("/repo/lib");
  });

  it("says why there's nothing to update", () => {
    const update = (subs: SubmoduleInfo[]) =>
      find(context({ repo: { ...repo, submodules: subs } }), "submodule:update");
    expect(update([submodules[0]])?.disabled).toBe("Every submodule is at its recorded commit");
    const conflicted = { ...sub, path: "x", checkedOut: "b2", recorded: null, state: "conflicted" as const };
    expect(update([submodules[0], conflicted])?.disabled).toBe("No submodules can be set up or updated");
  });
});

describe("Git LFS command", () => {
  it("tracks files, unless Git LFS isn't installed", () => {
    const ctx = context();
    find(ctx, "lfs:track")?.run();
    expect(ctx.trackWithLfs).toHaveBeenCalled();
    const missing = context({ repo: { ...repo, lfs: { patterns: ["*.psd"], state: "notInstalled" } } });
    expect(find(missing, "lfs:track")?.disabled).toBe("Git LFS isn't installed");
    expect(find(missing, "lfs:track")?.detail).toBe("*.psd");
    expect(find(missing, "lfs:pull")).toBeUndefined();
  });

  it("downloads the large files once Git LFS is ready", () => {
    const ctx = context({ repo: { ...repo, lfs: { patterns: ["*.psd"], state: "ready" } } });
    find(ctx, "lfs:pull")?.run();
    expect(ctx.pullLfs).toHaveBeenCalled();
  });
});

describe("searchPalette", () => {
  const commit = (id: string, summary: string): CommitRow =>
    ({ id: id.padEnd(40, "0"), summary, author: "Ana" }) as CommitRow;
  const sources = (over: Partial<Parameters<typeof searchPalette>[0]> = {}) => ({
    commands: buildCommands(context()),
    commits: [commit("aa11", "Fix the push button"), commit("bb22", "Add pull modes")],
    files: ["src/components/Toolbar.tsx", "README.md"],
    onCommit: vi.fn(),
    onFile: vi.fn(),
    ...over,
  });

  it("lists commands that can run first when nothing is typed", () => {
    const items = searchPalette(sources(), "");
    const firstDisabled = items.findIndex((i) => i.disabled);
    expect(items.slice(firstDisabled).every((i) => i.disabled)).toBe(true);
    expect(items.some((i) => i.kind === "file" || i.kind === "commit")).toBe(false);
  });

  it("lists commands, then files, then commits", () => {
    const items = searchPalette(sources(), "push");
    expect(items.map((i) => i.kind)).toEqual(["command", "commit"]);
    expect(items[0].label).toBe("Push");
    expect(searchPalette(sources(), "toolbar").map((i) => i.label)).toEqual(["src/components/Toolbar.tsx"]);
  });

  it("puts a commit named by its id first", () => {
    const s = sources();
    const items = searchPalette(s, "bb22");
    expect(items[0].label).toBe("Add pull modes");
    items[0].run();
    expect(s.onCommit).toHaveBeenCalledWith("bb22".padEnd(40, "0"));
  });

  it("finds a commit by its id past any number of message matches", () => {
    const many = Array.from({ length: 30 }, (_, i) => commit(`f${i}`.padEnd(4, "0"), "Remove dead code"));
    const items = searchPalette(sources({ commits: [...many, commit("dead", "Tidy up")] }), "dead");
    expect(items[0].label).toBe("Tidy up");
    expect(items.filter((i) => i.kind === "commit")).toHaveLength(21);
  });

  it("matches commit messages fuzzily", () => {
    expect(searchPalette(sources(), "fpb").map((i) => i.label)).toContain("Fix the push button");
  });

  it("opens a file's history", () => {
    const s = sources();
    searchPalette(s, "readme")[0].run();
    expect(s.onFile).toHaveBeenCalledWith("README.md", false);
  });

  it("starts, stops and restarts saved commands", () => {
    const service = (id: string, status: "idle" | "running" | "stopping") => ({
      command: { id, name: id, command: `pnpm ${id}` },
      status,
      exitCode: null,
      session: null,
    });
    const services = [service("web", "idle"), service("api", "running"), service("db", "stopping")];
    const commands = buildCommands(context({ terminals: { ...terminals, services } }));
    const found = commands.filter((c) => c.key.startsWith("run:"));
    expect(found.map((c) => c.label)).toEqual(["Start web", "Stop api", "Restart api", "Stop db", "Restart db"]);
    expect(found.filter((c) => c.disabled).map((c) => c.label)).toEqual(["Stop db", "Restart db"]);
    found[0].run();
    expect(terminals.start).toHaveBeenCalledWith("web");
    expect(terminals.show).toHaveBeenCalledWith("web");
  });
});
