// Runs the UI in a plain browser on recorded git data, for screenshots and design work.
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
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
      default:
        return null;
    }
  },
  { shouldMockEvents: true },
);

await import("../main");
