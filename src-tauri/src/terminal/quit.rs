//! Quitting ends what runs in terminals, after asking.

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

use super::{Busy, Patience, Terminals};

/// Whether the question is on screen, or the app is quitting, which takes as
/// long as it takes to stop everything.
static ASKED: AtomicBool = AtomicBool::new(false);

/// Quits, first asking about anything running in terminals. The dialog is the
/// system's own, so it works even if the page has crashed.
pub fn quit(app: &AppHandle) {
    if ASKED.swap(true, Ordering::AcqRel) {
        return;
    }
    let busy = app.state::<Terminals>().busy();
    if busy.is_empty() {
        app.exit(0);
        return;
    }
    let app = app.clone();
    let mut dialog = app
        .dialog()
        .message(question(&busy))
        .title("Quit NachoGit?")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Stop and Quit".to_owned(),
            "Cancel".to_owned(),
        ));
    // Without one, macOS puts it on the screen apart from the app, where it can end up behind other windows.
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.set_focus();
        dialog = dialog.parent(&window);
    }
    dialog.show(move |confirmed| {
        if !confirmed {
            ASKED.store(false, Ordering::Release);
            return;
        }
        // Not here: this may be the thread that draws the window.
        std::thread::spawn(move || {
            app.state::<Terminals>().stop_all(Patience::QUIT);
            app.exit(0);
        });
    });
}

/// Whether closing the window has to wait, for an answer or for everything
/// to stop.
pub fn must_wait(app: &AppHandle) -> bool {
    ASKED.load(Ordering::Acquire) || !app.state::<Terminals>().busy().is_empty()
}

fn question(busy: &[Busy]) -> String {
    let names: Vec<&str> = busy.iter().map(|b| b.name.as_str()).collect();
    let (list, are) = match names.as_slice() {
        [one] => ((*one).to_owned(), "is"),
        [first @ .., last] => (format!("{} and {last}", first.join(", ")), "are"),
        [] => (String::new(), "is"),
    };
    format!("{list} {are} still running. Quitting stops what's running in NachoGit's terminals.")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_what_is_running() {
        let busy = |names: &[&str]| -> Vec<Busy> {
            names
                .iter()
                .map(|name| Busy {
                    id: 1,
                    name: (*name).to_owned(),
                })
                .collect()
        };
        assert!(question(&busy(&["web"])).starts_with("web is still"));
        assert!(question(&busy(&["web", "api", "db"])).starts_with("web, api and db are still"));
    }
}
