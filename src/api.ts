import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import type { CommitDetails, RepoSnapshot } from "./types";

export function openRepo(path: string): Promise<RepoSnapshot> {
  return invoke("open_repo", { path });
}

export function commitDetails(path: string, id: string): Promise<CommitDetails> {
  return invoke("commit_details", { path, id });
}

/** The repository path passed on the command line, if any. */
export function launchPath(): Promise<string | null> {
  return invoke("launch_path");
}

/** Shows a folder picker. Resolves to null if the user cancels. */
export async function pickRepoFolder(): Promise<string | null> {
  const picked = await open({ directory: true, multiple: false, title: "Open a Git repository" });
  return typeof picked === "string" ? picked : null;
}
