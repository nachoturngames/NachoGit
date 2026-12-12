// Runs the UI in a plain browser on recorded git data, for screenshots and design work.
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import fixture from "./fixture.json";

const data = fixture as Record<string, unknown>;
const snapshot = data.snapshot as { path: string };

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
      default:
        return null;
    }
  },
  { shouldMockEvents: true },
);

await import("../main");
