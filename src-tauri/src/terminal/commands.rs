//! What the frontend can ask of terminals.

use std::path::PathBuf;
use std::sync::Arc;

use tauri::State;
use tauri::ipc::{Channel, InvokeResponseBody};

use super::suggest::{self, Suggestion};
use super::{Busy, Event, Options, Patience, Terminal, Terminals};
use crate::blocking;

/// Starts a terminal under an `id` the frontend chose. `on_event` gets its
/// output as raw bytes and, at the end, how it exited.
#[tauri::command]
pub async fn start_terminal(
    terminals: State<'_, Terminals>,
    id: u64,
    options: Options,
    on_event: Channel<InvokeResponseBody>,
) -> Result<(), String> {
    let terminal = blocking(move || {
        Terminal::start(options, move |event| {
            let body = match event {
                Event::Output(data) => InvokeResponseBody::Raw(data),
                Event::Exit(exit) => {
                    InvokeResponseBody::Json(serde_json::to_string(&exit).unwrap_or_default())
                }
            };
            // Fails once the window is gone, when nobody is looking.
            let _ = on_event.send(body);
        })
    })
    .await?;
    terminals.add(id, terminal);
    Ok(())
}

#[tauri::command]
pub fn write_terminal(terminals: State<'_, Terminals>, id: u64, data: String) {
    if let Some(terminal) = terminals.get(id) {
        terminal.write(data);
    }
}

#[tauri::command]
pub async fn resize_terminal(
    terminals: State<'_, Terminals>,
    id: u64,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    match terminals.get(id) {
        Some(terminal) => blocking(move || terminal.resize(cols, rows)).await,
        None => Ok(()),
    }
}

/// Says the screen took in `bytes` more of the output, so more may come.
#[tauri::command]
pub fn terminal_taken_in(terminals: State<'_, Terminals>, id: u64, bytes: usize) {
    if let Some(terminal) = terminals.get(id) {
        terminal.taken_in(bytes);
    }
}

/// Ends everything started in a terminal, returning once it's gone. With
/// `now`, without giving it time to clean up. Fails if something won't end;
/// stopping it can then be tried again.
#[tauri::command]
pub async fn stop_terminal(
    terminals: State<'_, Terminals>,
    id: u64,
    now: bool,
) -> Result<(), String> {
    let Some(terminal) = terminals.get(id) else {
        return Ok(());
    };
    let stopping = Arc::clone(&terminal);
    blocking(move || stopping.stop(if now { Patience::NONE } else { Patience::STOP })).await?;
    terminals.forget(id, &terminal);
    Ok(())
}

/// The terminals that stopping would interrupt.
#[tauri::command]
pub async fn busy_terminals(terminals: State<'_, Terminals>) -> Result<Vec<Busy>, String> {
    Ok(terminals.busy())
}

/// Commands to offer for the project at `path`. Only reads files.
#[tauri::command]
pub async fn suggest_commands(path: PathBuf) -> Result<Vec<Suggestion>, String> {
    blocking(move || suggest::commands(&path)).await
}
