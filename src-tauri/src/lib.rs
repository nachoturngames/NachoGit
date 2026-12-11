mod git;

use std::path::PathBuf;

use git::branch::CheckoutTarget;
use git::diff::{DiffSource, FileDiff, HunkPick};
use git::remote::PullMode;
use git::repo::{CommitDetails, RepoSnapshot};
use git::status::WorkingStatus;

/// Runs blocking git work off the async runtime and turns errors into
/// messages the frontend can show.
async fn blocking<T, F>(work: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> anyhow::Result<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn open_repo(path: PathBuf) -> Result<RepoSnapshot, String> {
    blocking(move || git::repo::load(&path)).await
}

#[tauri::command]
async fn commit_details(path: PathBuf, id: String) -> Result<CommitDetails, String> {
    blocking(move || git::repo::commit_details(&path, &id)).await
}

#[tauri::command]
async fn working_status(path: PathBuf) -> Result<WorkingStatus, String> {
    blocking(move || git::status::read(&path)).await
}

#[tauri::command]
async fn working_file_diff(
    path: PathBuf,
    file: String,
    old_file: Option<String>,
    source: DiffSource,
) -> Result<FileDiff, String> {
    blocking(move || git::diff::working_file(&path, &file, old_file.as_deref(), source)).await
}

#[tauri::command]
async fn commit_file_diff(
    path: PathBuf,
    id: String,
    file: String,
    old_file: Option<String>,
) -> Result<FileDiff, String> {
    blocking(move || git::diff::commit_file(&path, &id, &file, old_file.as_deref())).await
}

#[tauri::command]
async fn stage_files(path: PathBuf, files: Vec<String>) -> Result<(), String> {
    blocking(move || git::index::stage_paths(&path, &files)).await
}

#[tauri::command]
async fn unstage_files(path: PathBuf, files: Vec<String>) -> Result<(), String> {
    blocking(move || git::index::unstage_paths(&path, &files)).await
}

#[tauri::command]
async fn stage_all(path: PathBuf) -> Result<(), String> {
    blocking(move || git::index::stage_all(&path)).await
}

#[tauri::command]
async fn unstage_all(path: PathBuf) -> Result<(), String> {
    blocking(move || git::index::unstage_all(&path)).await
}

/// Stages hunks or lines from the unstaged diff, or unstages them from the
/// staged diff, depending on `from`.
#[tauri::command]
async fn apply_hunks(
    path: PathBuf,
    file: String,
    from: DiffSource,
    picks: Vec<HunkPick>,
) -> Result<(), String> {
    blocking(move || git::diff::apply_picks(&path, &file, from, &picks)).await
}

#[tauri::command]
async fn commit(
    path: PathBuf,
    message: String,
    amend: bool,
    expected_head: Option<String>,
) -> Result<(), String> {
    blocking(move || git::index::commit(&path, &message, amend, expected_head.as_deref())).await
}

#[tauri::command]
async fn create_branch(
    path: PathBuf,
    name: String,
    start: Option<String>,
    checkout: bool,
) -> Result<(), String> {
    blocking(move || git::branch::create(&path, &name, start.as_deref(), checkout)).await
}

#[tauri::command]
async fn rename_branch(path: PathBuf, old: String, new: String) -> Result<(), String> {
    blocking(move || git::branch::rename(&path, &old, &new)).await
}

#[tauri::command]
async fn delete_branch(path: PathBuf, name: String, force: bool) -> Result<(), String> {
    blocking(move || git::branch::delete(&path, &name, force)).await
}

#[tauri::command]
async fn checkout(path: PathBuf, target: CheckoutTarget) -> Result<(), String> {
    blocking(move || git::branch::checkout(&path, &target)).await
}

#[tauri::command]
async fn fetch(path: PathBuf) -> Result<(), String> {
    blocking(move || git::remote::fetch(&path)).await
}

#[tauri::command]
async fn pull(path: PathBuf, mode: PullMode) -> Result<(), String> {
    blocking(move || git::remote::pull(&path, mode)).await
}

#[tauri::command]
async fn push(path: PathBuf, force: bool, branch: Option<String>) -> Result<(), String> {
    blocking(move || git::remote::push(&path, force, branch.as_deref())).await
}

/// The repository path given on the command line (`nachogit ~/code/project`),
/// made absolute. Flags such as macOS's `-psn_…` are skipped.
#[tauri::command]
fn launch_path() -> Option<String> {
    let arg = std::env::args_os()
        .skip(1)
        .find(|a| !a.to_string_lossy().starts_with('-'))?;
    let path = std::path::absolute(PathBuf::from(arg)).ok()?;
    Some(path.display().to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            #[cfg(desktop)]
            {
                app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;
                app.handle().plugin(tauri_plugin_process::init())?;
            }
            #[cfg(not(desktop))]
            let _ = app;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            open_repo,
            commit_details,
            launch_path,
            working_status,
            working_file_diff,
            commit_file_diff,
            stage_files,
            unstage_files,
            stage_all,
            unstage_all,
            apply_hunks,
            commit,
            create_branch,
            rename_branch,
            delete_branch,
            checkout,
            fetch,
            pull,
            push,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
