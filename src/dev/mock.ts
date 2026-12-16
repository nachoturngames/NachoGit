// Runs the UI in a plain browser on recorded git data, for screenshots and design work.
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import type { Account, ForgeKind, GitLabHost } from "../types";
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
let cancelSignIn = () => {};

/** CI made up from where a commit is in the history: mostly passed, with the newest still running. */
function ciOf(id: string) {
  const row = snapshot.commits.findIndex((c) => c.id === id);
  return row === 0 ? "pending" : row % 7 === 3 ? "failed" : row % 11 === 5 ? "none" : "passed";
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
      case "working_status":
        return data.status;
      case "commit_details":
        return data[`details:${args.id}`];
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
      case "ci_states": {
        const ids = args.ids as unknown as string[];
        const states = Object.fromEntries(ids.map((id) => [id, ciOf(id)]));
        return { available: true, signIn: null, states, incomplete: [], retryIn: null };
      }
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
