// Runs the UI in a plain browser on recorded git data, for screenshots and design work.
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import type { Account, Bisect, FileLock, ForgeKind, GitLabHost, UnityInfo } from "../types";
import fixture from "./fixture.json";

const data = fixture as Record<string, unknown>;
type MockCommit = { id: string; summary: string; author: string; time: number };
const snapshot = data.snapshot as { path: string; commits: MockCommit[] };

/** The recorded commits that changed `file`, newest first, as a file history. */
function historyOf(file: string) {
  const entries = snapshot.commits
    .filter((c) => `diff:${c.id}:${file}` in data)
    .map((c) => ({ ...c, email: "", path: file, oldPath: null, status: "modified" }));
  return { entries, truncated: false };
}

/** Blame made up from the recorded diffs: the newest version's lines, spread over the commits that changed it. */
function blameOf(file: string) {
  const { entries } = historyOf(file);
  const diff =
    entries[0] && (data[`diff:${entries[0].id}:${file}`] as { hunks: { lines: { kind: string; text: string }[] }[] });
  const texts = diff?.hunks.flatMap((h) => h.lines.filter((l) => l.kind !== "del").map((l) => l.text)) ?? [];
  return {
    commits: entries.map((c) => ({ ...c, uncommitted: false })),
    lines: texts.map((text, i) => ({ text, commit: Math.floor(i / 3) % Math.max(1, entries.length) })),
    truncated: false,
  };
}

/** The files named by the recorded diffs, standing in for the files git tracks. */
function trackedFiles() {
  const files = new Set<string>();
  for (const key of Object.keys(data)) {
    const m = /^diff:[^:]+:(.+)$/.exec(key);
    if (m) files.add(m[1]);
  }
  return { files: [...files].sort(), truncated: false };
}

const tauri = () =>
  (window as unknown as { __TAURI_INTERNALS__: { runCallback: (id: number, data: unknown) => void } })
    .__TAURI_INTERNALS__;

/** Whose accounts the forges are asked with, as far as the mock goes. */
const accounts: Record<ForgeKind, Account> = { github: { kind: "tool" }, gitlab: { kind: "none" } };
let gitlabs: GitLabHost[] = [{ host: "git.example.org", login: "octo", refused: true }];
let locks: FileLock[] = [
  { id: "1", path: "README.md", owner: "Grace", lockedAt: "2026-12-14T10:00:00Z", ours: false },
  { id: "2", path: "art/cover.psd", owner: "Ada", lockedAt: "2026-12-15T10:00:00Z", ours: true },
];
let pullMerged = false;
let unityMerging: UnityInfo["merging"] = "off";
let bisect: Bisect | null = null;
let identity = {
  name: "Ada Lovelace",
  email: "ada@example.com",
  ownName: null as string | null,
  ownEmail: null as string | null,
};
let cancelSignIn = () => {};

/** CI made up from where a commit is in the history: mostly passed, with the newest still running. */
function ciOf(id: string) {
  const row = snapshot.commits.findIndex((c) => c.id === id);
  return row === 0 ? "pending" : row % 7 === 3 ? "failed" : row % 11 === 5 ? "none" : "passed";
}

/** The recorded commits are all small, so the merge among them gets more to show. */
function big(id: string) {
  if (snapshot.commits.findIndex((c) => c.id === id) !== 4) return {};
  const file = (path: string, status = "modified", oldPath: string | null = null) => ({ path, status, oldPath });
  return {
    message:
      "Merge feature/login\n\nPeople can now stay signed in on a computer they trust.\n\n- Ask once every 30 days\n- Sign out everywhere from the settings",
    files: [
      file("login.ts", "added"),
      file("src/store/featureFlags/FeatureFlagSlice.ts"),
      file("src/store/firmwarePolicy/FirmwarePolicySlice.ts"),
      file("packages/mobile/app/src/screens/settings/security/sessions/components/TrustedComputersList.tsx", "added"),
      file("src/store/session/OldSession.ts", "deleted"),
      file("test/store/session/session.test.ts", "renamed", "test/session.test.ts"),
    ],
  };
}

function ciJobsOf(id: string) {
  const state = ciOf(id);
  const job = (name: string, how: string, minutes: number | null, group = "CI · push") => ({
    name,
    project: "github.com/nachoturngames/NachoGit",
    group,
    state: how,
    note: null,
    url: "https://github.com/nachoturngames/NachoGit/actions",
    started: "2026-12-16T04:00:00Z",
    finished: minutes === null ? null : new Date(Date.UTC(2026, 11, 16, 4, minutes, 12)).toISOString(),
  });
  const jobs = [
    job("rust (windows-latest)", state === "failed" ? "failed" : state === "pending" ? "running" : "passed", null),
    job("rust (ubuntu-22.04)", state === "pending" ? "waiting" : "passed", state === "pending" ? null : 4),
    job("frontend", "passed", 0),
    job("rust (macos-latest)", "passed", 6),
    job("bundle (macos-latest, --target universal-apple-darwin)", "passed", 9, "Release · pull_request"),
    job("cargo-deny (advisories)", "passed", 0),
    job("cargo-deny (bans licenses sources)", "passed", 0),
    job("CodeRabbit", "skipped", null, "coderabbitai"),
  ];
  return { state, jobs, more: false, retryIn: null };
}

/** `mock.html?forge=gitlab` has merge requests; `?forge=none`, no account to ask with. */
const forge = new URLSearchParams(location.search).get("forge") ?? "github";

const REFS = (data.snapshot as { refs: { short: string; target: string; kind: string }[] }).refs;

function pullRequestsMade() {
  if (forge === "none") return { kind: null, signIn: "github", list: [], more: false, retryIn: null };
  const project = forge === "gitlab" ? "gitlab.com/nachos/demo" : "github.com/nachos/demo";
  const page = forge === "gitlab" ? "/-/merge_requests/" : "/pull/";
  const pull = (number: number, title: string, branch: string, hoursAgo: number, rest: object = {}) => ({
    kind: forge,
    project,
    number,
    title,
    url: `https://${project}${page}${number}`,
    draft: false,
    author: "ada",
    branch,
    base: "main",
    head: REFS.find((r) => r.short === `origin/${branch}`)?.target ?? "f".repeat(40),
    source: "nachos/demo",
    fork: false,
    remote: "origin",
    updated: new Date(Date.now() - hoursAgo * 3600_000).toISOString(),
    ...rest,
  });
  const list = [
    pull(42, "Let people sign up with an email address", "feature/signup", 2),
    pull(41, "Fix a crash when opening an empty file", "crash-fix", 20, {
      author: "grace",
      source: "grace/demo",
      fork: true,
      remote: null,
    }),
    pull(37, "Release 0.2", "release/0.2", 70, { draft: true }),
  ];
  return { kind: forge, signIn: null, list, more: false, retryIn: null };
}

/** Folders with something of everything the Folders tab can say. */
function surveyMade(parent: string, filter: string) {
  const folder = (name: string, verdict: string, reasons: string[], hoursAgo: number, rest: object = {}) => ({
    path: `${parent}/${name}`,
    name,
    kind: "repository",
    main: null,
    branch: "main",
    head: snapshot.commits[0].id,
    changes: 0,
    unpushed: 0,
    lastActivity: Date.now() / 1000 - hoursAgo * 3600,
    verdict,
    reasons,
    ...rest,
  });
  const tree = { kind: "worktree", main: `${parent}/shop` };
  const folders = [
    folder("api", "safe", ["Every branch is in origin/main"], 900),
    folder("shop", "work", ["2 uncommitted changes", "1 stash", "2 worktrees need it: shop-login, shop-old"], 1, {
      branch: "feature/a-new-way-to-pay-for-everything-at-once",
      changes: 2,
      unpushed: 3,
    }),
    folder("shop-login", "safe", ["Its branch stays in shop, with 1 unpushed commit"], 30, {
      ...tree,
      branch: "feature/login",
      unpushed: 1,
    }),
    folder("shop-old", "check", ["Ignored by git: .env, infra/prod.tfvars and 2 more"], 2000, {
      ...tree,
      branch: null,
    }),
    folder("site", "check", ["Not in origin/main: redesign, spike"], 200, { branch: "redesign" }),
    folder(
      "torn",
      "check",
      ["Its repository, /Users/ada/old, is gone", "“git worktree repair” in shop can link it again"],
      0,
      { kind: "broken", branch: "spike", lastActivity: null },
    ),
    folder("notes", "check", [], 0, { kind: "plain" }),
  ];
  const part = filter.replace(/\*/g, "").toLowerCase();
  return { parent, folders: folders.filter((f) => f.name.includes(part)) };
}

/** The branch checked out, which the mock does change. */
function checkOut(name: string) {
  const ref = REFS.find((r) => r.kind === "local" && r.short === name);
  if (!ref) return;
  const now = { headBranch: name, headId: ref.target };
  Object.assign(data.snapshot as object, now);
  Object.assign(data.status as object, now, { upstream: (ref as { upstream?: string }).upstream ?? null });
}

mockWindows("main");
mockIPC(
  (cmd, raw) => {
    const args = (raw ?? {}) as Record<string, string>;
    switch (cmd) {
      case "launch_path":
      case "repo_root":
        return snapshot.path;
      case "open_repo":
        return data.snapshot;
      case "plugin:dialog|open":
        return "/Users/ada/code";
      case "survey_folders":
        return surveyMade(args.parent, args.filter);
      case "working_status":
        return { ...(data.status as object), bisect };
      case "unity_info":
        return { projects: [""], merging: unityMerging };
      case "set_unity_merge":
        unityMerging = args.on ? "on" : "off";
        return null;
      case "missing_metas":
        return [{ file: "Assets/staged.png", meta: "notes.md", problem: "notStaged" }];
      case "list_locks":
        return locks;
      case "lockable_files":
        return ["art/cover.psd", "art/menu.psd"];
      case "lock_file":
        locks = [
          ...locks,
          { id: String(Date.now()), path: String(args.file), owner: "Ada", lockedAt: null, ours: true },
        ];
        return null;
      case "unlock_file":
        locks = locks.filter((l) => l.id !== args.id);
        return null;
      case "start_bisect":
        bisect = {
          start: "main",
          current: snapshot.commits[6],
          left: 9,
          tries: 3,
          found: null,
          suspects: [],
          checkedOut: true,
          contradiction: false,
        };
        return null;
      case "mark_bisect":
        if (bisect && args.verdict !== "skip") {
          const left = Math.ceil((bisect.left ?? 1) / 2);
          const next = snapshot.commits[left + 2];
          bisect = { ...bisect, current: next, left, tries: bisect.tries - 1, found: left === 1 ? next : null };
        }
        return null;
      case "stop_bisect":
        bisect = null;
        return null;
      case "commit_details":
        return { ...(data[`details:${args.id}`] as object), signed: true, ...big(args.id) };
      case "commit_signature":
        return { state: "good", signer: "ada@example.com", key: "SHA256:Yx2mJ0" };
      case "identity":
        return identity;
      case "set_identity":
        identity = {
          name: (args.name as string) || "Ada Lovelace",
          email: (args.email as string) || "ada@example.com",
          ownName: (args.name as string) || null,
          ownEmail: (args.email as string) || null,
        };
        return null;
      case "commit_file_diff":
        return data[`diff:${args.id}:${args.file}`];
      case "working_file_diff":
        return data[`wdiff:${args.source}:${args.file}`];
      case "file_history":
        return historyOf(args.file);
      case "blame":
        return blameOf(args.file);
      case "tracked_files":
        return trackedFiles();
      case "compare": {
        const details = snapshot.commits
          .slice(0, 4)
          .map((c) => data[`details:${c.id}`] as { files: { path: string }[] | null } | undefined);
        const files = new Map(details.flatMap((d) => d?.files ?? []).map((f) => [f.path, f]));
        return {
          from: snapshot.commits[4].id,
          to: snapshot.commits[0].id,
          unrelated: false,
          shallow: false,
          commits: snapshot.commits.slice(0, 4),
          ahead: 4,
          behind: 2,
          files: [...files.values()],
        };
      }
      case "lost_commits": {
        const now = Date.now() / 1000;
        const lost = (row: number, hoursAgo: number, action: string | null, rest: object = {}) => ({
          ...snapshot.commits[row],
          count: 1,
          stash: false,
          left: action && { action, time: now - hoursAgo * 3600 },
          ...rest,
        });
        const commits = [
          lost(0, 2, "reset: moving to HEAD~3", { count: 3 }),
          lost(5, 26, "commit (amend): Login step 3"),
          lost(7, 90, "checkout: moving from experiment to main", { count: 12 }),
        ];
        if (args.deep) commits.push(lost(2, 0, null, { stash: true }));
        return { commits, truncated: false };
      }
      case "range_file_diff":
        return snapshot.commits.map((c) => data[`diff:${c.id}:${args.file}`]).find(Boolean);
      case "list_editors":
        return [
          { id: "vscode", name: "VS Code" },
          { id: "zed", name: "Zed" },
        ];
      case "ci_states": {
        const ids = args.ids as unknown as string[];
        const states = Object.fromEntries(ids.map((id) => [id, ciOf(id)]));
        return { available: true, signIn: null, states, incomplete: [], retryIn: null };
      }
      case "checkout":
        checkOut((args.target as unknown as { name: string }).name);
        return null;
      case "pull_requests":
        return pullRequestsMade();
      case "issues": {
        const issue = (number: number, title: string, mine: boolean, labels: string[]) => ({
          kind: "github",
          project: "github.com/nacho/demo",
          number,
          title,
          url: `https://github.com/nacho/demo/issues/${number}`,
          author: "grace",
          mine,
          labels,
          updated: "2026-12-15T09:00:00Z",
        });
        return {
          kind: "github",
          signIn: null,
          list: [
            issue(51, "Signup form forgets the email", true, ["bug"]),
            issue(48, "Dark mode for the login page", false, ["enhancement"]),
          ],
          more: false,
          retryIn: null,
        };
      }
      case "sparse_folders":
        return (
          (
            { "": ["art", "docs", "src"], src: ["src/app", "src/lib"], art: ["art/models", "art/textures"] } as Record<
              string,
              string[]
            >
          )[String(args.parent)] ?? []
        );
      case "pull_details":
        return {
          state: pullMerged ? "merged" : "open",
          base: "main",
          body: "<!-- Say what this is for. -->\nPeople asked for this a lot.\n\n- Adds the form\n- Checks the address",
          head: REFS.find((r) => r.short === "origin/feature/signup")?.target ?? "f".repeat(40),
          baseId: "a".repeat(40),
          reviews: [{ author: "grace", approved: true }],
          comments: [
            { author: "grace", body: "Nice! What if the address is taken?", at: "2026-12-15T09:00:00Z" },
            { author: "ada", body: "Then it says so.", at: "2026-12-15T10:00:00Z" },
          ],
          moreComments: false,
          mine: false,
          canApprove: true,
          canRequestChanges: forge === "github",
          canMerge: true,
          readiness: { kind: "ready", but: "Some of its checks haven't passed." },
          methods: ["squash", "merge"],
          deleteBranch: true,
        };
      case "fetch_pull":
      case "review_pull":
        return null;
      case "merge_pull":
        pullMerged = true;
        return { done: true, branchKept: null };
      case "pull_draft": {
        const host = forge === "gitlab" ? "gitlab.com" : "github.com";
        const target = (owner: string, rest: object = {}) => ({
          project: `${host}/${owner}/demo`,
          bases: ["main", "release/0.2"],
          base: "main",
          from: null,
          browserOnly: false,
          ...rest,
        });
        // `&fork` has somewhere else to send it.
        const fork = new URLSearchParams(location.search).has("fork");
        const own = target(fork ? "ada" : "nachos", { from: args.branch });
        return {
          kind: forge,
          branch: args.branch,
          targets: fork ? [target("nachos", { browserOnly: forge === "gitlab" }), own] : [own],
          title: "Fix a crash when the last tab closes",
          body: "",
          push: { remote: "origin", commits: 2, isNew: true },
        };
      }
      case "create_pull":
        return new Promise((_, fail) => {
          setTimeout(() => fail("The mock can't create one."), 1200);
        });
      case "ci_jobs":
        return ciJobsOf(args.id);
      case "forge_account":
        return accounts[args.kind as ForgeKind];
      case "sign_in": {
        const channel = args.onPrompt as unknown as { id: number };
        tauri().runCallback(channel.id, {
          index: 0,
          message:
            args.kind === "github"
              ? { code: "WDJB-MJHT", url: "https://github.com/login/device" }
              : { code: null, url: "https://gitlab.com/oauth/authorize" },
        });
        return new Promise((done) => {
          const timer = setTimeout(() => {
            accounts[args.kind as ForgeKind] = { kind: "own", login: "octo", manageUrl: `https://${args.kind}.com` };
            done({ kind: "done", kept: true });
          }, 6000);
          cancelSignIn = () => {
            clearTimeout(timer);
            done({ kind: "cancelled" });
          };
        });
      }
      case "cancel_sign_in":
        cancelSignIn();
        return null;
      case "sign_out":
        accounts[args.kind as ForgeKind] = { kind: "none" };
        return null;
      case "gitlab_hosts":
        return gitlabs;
      case "add_gitlab_host":
        gitlabs = gitlabs.filter((g) => g.host !== args.address);
        gitlabs.push({ host: args.address, login: "octo", refused: false });
        return null;
      case "remove_gitlab_host":
        gitlabs = gitlabs.filter((g) => g.host !== args.host);
        return null;
      default:
        return null;
    }
  },
  { shouldMockEvents: true },
);

await import("../main");
