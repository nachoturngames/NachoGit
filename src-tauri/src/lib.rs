mod git;

use std::path::PathBuf;

use git::repo::{CommitDetails, RepoSnapshot};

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
        .invoke_handler(tauri::generate_handler![
            open_repo,
            commit_details,
            launch_path
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
