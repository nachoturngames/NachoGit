import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import type { CommitDetails, DiffSource, FileDiff, HunkPick, RepoSnapshot, WorkingStatus } from "./types";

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

export function workingStatus(path: string): Promise<WorkingStatus> {
  return invoke("working_status", { path });
}

export function workingFileDiff(
  path: string,
  file: string,
  oldFile: string | null,
  source: DiffSource,
): Promise<FileDiff> {
  return invoke("working_file_diff", { path, file, oldFile, source });
}

export function commitFileDiff(path: string, id: string, file: string, oldFile: string | null): Promise<FileDiff> {
  return invoke("commit_file_diff", { path, id, file, oldFile });
}

export function stageFiles(path: string, files: string[]): Promise<void> {
  return invoke("stage_files", { path, files });
}

export function unstageFiles(path: string, files: string[]): Promise<void> {
  return invoke("unstage_files", { path, files });
}

export function stageAll(path: string): Promise<void> {
  return invoke("stage_all", { path });
}

export function unstageAll(path: string): Promise<void> {
  return invoke("unstage_all", { path });
}

/** Stages picks from the unstaged diff (`from: "unstaged"`) or unstages them from the staged one. */
export function applyHunks(path: string, file: string, from: DiffSource, picks: HunkPick[]): Promise<void> {
  return invoke("apply_hunks", { path, file, from, picks });
}

/** Commits what's staged. An amend fails unless HEAD is still `expectedHead`. */
export function commit(path: string, message: string, amend: boolean, expectedHead: string | null): Promise<void> {
  return invoke("commit", { path, message, amend, expectedHead });
}
