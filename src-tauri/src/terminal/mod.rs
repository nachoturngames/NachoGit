//! Terminals inside the app: a shell, or a saved command run in one, each on
//! a pseudo-terminal of its own.
//!
//! Output is passed on in batches, and no faster than the screen takes it in:
//! a program that prints without end is made to wait, as in any terminal, so
//! it can't slow the app down or fill its memory. Ending a terminal ends
//! everything started in it; see [`tree`].

pub mod commands;
mod environment;
pub mod quit;
mod shell;
mod suggest;
mod tree;

use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::mpsc;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use portable_pty::{ExitStatus, MasterPty, PtySize, native_pty_system};
use serde::{Deserialize, Serialize};

pub use tree::Patience;
use tree::Tree;

/// Output the screen may be behind by before the program has to wait.
const MAX_UNREAD: usize = 512 * 1024;
/// What's typed may be ahead of a program that doesn't read it by this much.
/// One paste can be larger, if nothing else is waiting.
const MAX_TYPED: usize = 1024 * 1024;
/// How long output is gathered before it's sent on again.
const BATCH: Duration = Duration::from_millis(8);
/// How long to wait for the last output once the program has ended.
const LAST_OUTPUT: Duration = Duration::from_millis(500);

/// What a terminal reports.
#[derive(Debug, PartialEq, Eq)]
pub enum Event {
    Output(Vec<u8>),
    /// The shell or command ended, and all its output has been sent.
    Exit(Exit),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Exit {
    pub code: u32,
    /// What ended it, if that was a signal.
    pub signal: Option<String>,
}

impl From<ExitStatus> for Exit {
    fn from(status: ExitStatus) -> Self {
        Self {
            code: status.exit_code(),
            signal: status.signal().map(str::to_owned),
        }
    }
}

/// What to start.
#[derive(Debug, Clone, Deserialize)]
pub struct Options {
    /// What to call it when asking whether to stop it.
    pub name: String,
    pub cwd: PathBuf,
    /// The command to run, or None for a shell to type in.
    pub command: Option<String>,
    pub cols: u16,
    pub rows: u16,
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        cols: cols.max(2),
        rows: rows.max(1),
        pixel_width: 0,
        pixel_height: 0,
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// Output on its way from the program to the screen.
#[derive(Default)]
struct Output {
    state: Mutex<OutputState>,
    changed: Condvar,
}

#[derive(Default)]
struct OutputState {
    waiting: Vec<u8>,
    /// Bytes sent that the screen hasn't taken in yet.
    unread: usize,
    /// The program is gone or being stopped. It needn't wait for the screen.
    finishing: bool,
    /// There's no more to come, or it isn't waited for.
    ended: bool,
    /// The terminal itself is closed, at the program's end.
    #[cfg_attr(unix, allow(dead_code))]
    closed: bool,
}

impl Output {
    fn wait<'a>(
        &self,
        state: MutexGuard<'a, OutputState>,
        until: impl Fn(&OutputState) -> bool,
    ) -> MutexGuard<'a, OutputState> {
        self.changed
            .wait_while(state, |s| !until(s))
            .unwrap_or_else(|e| e.into_inner())
    }

    /// Gathers what `reader` has until it ends, waiting whenever the screen
    /// is too far behind.
    fn gather(&self, mut reader: impl Read) {
        let mut buffer = vec![0; 64 * 1024];
        loop {
            let read = match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(read) => read,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            };
            let behind = |s: &OutputState| s.unread + s.waiting.len();
            let mut state = self.wait(lock(&self.state), |s| {
                s.finishing || s.ended || behind(s) < MAX_UNREAD
            });
            // The shell is gone, and what's left in the background finds its
            // terminal closed, as with any other. On Windows the console
            // couldn't close while nobody reads.
            if state.ended && cfg!(unix) {
                break;
            }
            // Nobody is listening any more, or it's being stopped and still
            // prints without end. Keep reading, or it would get stuck.
            if state.ended || behind(&state) > 2 * MAX_UNREAD {
                continue;
            }
            state.waiting.extend_from_slice(&buffer[..read]);
            self.changed.notify_all();
        }
        self.end();
    }

    /// Passes the output to `send` until there's no more.
    fn pass_on(&self, mut send: impl FnMut(Vec<u8>)) {
        loop {
            let mut state = self.wait(lock(&self.state), |s| s.ended || !s.waiting.is_empty());
            if state.waiting.is_empty() {
                return;
            }
            let batch = std::mem::take(&mut state.waiting);
            state.unread += batch.len();
            drop(state);
            send(batch);
            // The first output after a pause goes out at once, so typing
            // feels direct; what follows is gathered.
            std::thread::sleep(BATCH);
        }
    }

    /// The screen took in this many more bytes.
    fn taken_in(&self, bytes: usize) {
        let mut state = lock(&self.state);
        state.unread = state.unread.saturating_sub(bytes);
        self.changed.notify_all();
    }

    fn finish(&self) {
        lock(&self.state).finishing = true;
        self.changed.notify_all();
    }

    fn end(&self) {
        let mut state = lock(&self.state);
        state.ended = true;
        state.closed = true;
        self.changed.notify_all();
    }

    #[cfg(windows)]
    fn closed(&self) -> bool {
        lock(&self.state).closed
    }

    /// Waits until there's no more output, but not for long: a process left
    /// in the background may hold the terminal open.
    fn end_soon(&self) {
        let state = lock(&self.state);
        let _ = self
            .changed
            .wait_timeout_while(state, LAST_OUTPUT, |s| !s.ended)
            .map(|(mut state, _)| state.ended = true);
        self.changed.notify_all();
    }
}

/// What's typed, on its way to the program.
#[derive(Default)]
struct Input {
    state: Mutex<InputState>,
    changed: Condvar,
}

#[derive(Default)]
struct InputState {
    waiting: VecDeque<u8>,
    /// Some was dropped, as too much is waiting.
    full: bool,
    ended: bool,
}

impl Input {
    /// Adds to what's waiting. Dropped if the program is far behind, as a
    /// terminal does when its own buffer is full.
    fn add(&self, data: &[u8]) {
        let mut state = lock(&self.state);
        if state.ended {
            return;
        }
        if state.waiting.len() > MAX_TYPED {
            if !std::mem::replace(&mut state.full, true) {
                log::warn!("a terminal's program doesn't read what's typed; dropping more");
            }
            return;
        }
        state.full = false;
        state.waiting.extend(data);
        self.changed.notify_all();
    }

    /// Types Ctrl+C ahead of everything that's waiting, which is dropped.
    fn interrupt(&self) {
        let mut state = lock(&self.state);
        state.waiting.clear();
        state.waiting.push_back(3);
        self.changed.notify_all();
    }

    /// Passes what's typed on to `writer`, which waits while the program
    /// doesn't read.
    fn pass_on(&self, mut writer: impl Write) {
        loop {
            let mut state = self
                .changed
                .wait_while(lock(&self.state), |s| !s.ended && s.waiting.is_empty())
                .unwrap_or_else(|e| e.into_inner());
            if state.ended {
                return;
            }
            let some = state.waiting.len().min(4096);
            let data: Vec<u8> = state.waiting.drain(..some).collect();
            drop(state);
            if writer.write_all(&data).is_err() {
                self.end();
            }
        }
    }

    fn end(&self) {
        let mut state = lock(&self.state);
        state.ended = true;
        state.waiting = VecDeque::new();
        self.changed.notify_all();
    }
}

/// A running terminal.
pub struct Terminal {
    name: String,
    /// Whether it runs a command, rather than being a shell to type in.
    runs_command: bool,
    output: Arc<Output>,
    input: Arc<Input>,
    /// None once the program has ended.
    pty: Arc<Mutex<Option<Box<dyn MasterPty + Send>>>>,
    tree: Arc<Tree>,
}

impl Terminal {
    /// Starts a shell or command, calling `on_event` from another thread with
    /// its output and finally its exit.
    pub fn start(
        options: Options,
        mut on_event: impl FnMut(Event) + Send + 'static,
    ) -> Result<Self> {
        // Otherwise it would quietly start in the home folder instead.
        if !options.cwd.is_dir() {
            bail!("{} isn't there any more", options.cwd.display());
        }
        let pair = native_pty_system()
            .openpty(size(options.cols, options.rows))
            .context("couldn't open a terminal")?;
        let reader = pair.master.try_clone_reader()?;
        let writer = pair.master.take_writer()?;
        let mut child = pair
            .slave
            .spawn_command(shell::command(&options)?)
            .context("couldn't start the shell")?;
        // Held open here, it would never report the end of its output.
        drop(pair.slave);

        let runs_command = options.command.is_some();
        let tree = match Tree::of(child.as_ref(), runs_command) {
            Ok(tree) => Arc::new(tree),
            Err(e) => {
                // Never leave something running that couldn't be stopped later.
                let _ = child.kill();
                return Err(e);
            }
        };
        let output = Arc::new(Output::default());
        let pty = Arc::new(Mutex::new(Some(pair.master)));

        // A thread of its own: a program that doesn't read what's typed
        // makes writing wait.
        let input = Arc::new(Input::default());
        let typing = Arc::clone(&input);
        std::thread::spawn(move || typing.pass_on(writer));
        let gathering = Arc::clone(&output);
        std::thread::spawn(move || gathering.gather(reader));
        let (exited, exit) = mpsc::channel();
        let passing = Arc::clone(&output);
        std::thread::spawn(move || {
            passing.pass_on(|data| on_event(Event::Output(data)));
            if let Ok(exit) = exit.recv() {
                on_event(Event::Exit(exit));
            }
        });
        let (ending, ending_tree, ending_pty) =
            (Arc::clone(&output), Arc::clone(&tree), Arc::clone(&pty));
        let ending_input = Arc::clone(&input);
        std::thread::spawn(move || {
            ending_tree.wait_for_main();
            ending.finish();
            // What a command leaves behind would hold on to its port, unseen.
            ending_tree.main_ended();
            let status = child.wait();
            if cfg!(windows) {
                // Its console keeps the output open until it's closed. Give
                // the console a moment to write what's left.
                std::thread::sleep(Duration::from_millis(150));
            }
            drop(lock(&ending_pty).take());
            ending.end_soon();
            ending_input.end();
            let _ = exited.send(match status {
                Ok(status) => status.into(),
                Err(e) => {
                    log::warn!("couldn't tell how a terminal ended: {e}");
                    Exit {
                        code: 1,
                        signal: None,
                    }
                }
            });
        });

        Ok(Self {
            name: options.name,
            runs_command,
            output,
            input,
            pty,
            tree,
        })
    }

    pub fn write(&self, data: String) {
        self.input.add(data.as_bytes());
    }

    pub fn resize(&self, cols: u16, rows: u16) -> Result<()> {
        match lock(&self.pty).as_ref() {
            Some(pty) => pty.resize(size(cols, rows)),
            None => Ok(()),
        }
    }

    pub fn taken_in(&self, bytes: usize) {
        self.output.taken_in(bytes);
    }

    /// Whether ending it would interrupt something: a command, or a program
    /// running in the shell. A shell waiting for input doesn't count.
    pub fn busy(&self) -> bool {
        if self.tree.ended() {
            return false;
        }
        if self.runs_command {
            return true;
        }
        match lock(&self.pty).as_ref() {
            Some(pty) => self.tree.shell_is_busy(pty.as_ref()),
            None => false,
        }
    }

    /// Ends everything started in it, returning once it's gone, also if it's
    /// being stopped already. Fails if something won't end.
    pub fn stop(&self, patience: Patience) -> Result<()> {
        // The program may be waiting for the screen to catch up.
        self.output.finish();
        let foreground = {
            let pty = lock(&self.pty);
            pty.as_ref().and_then(|pty| tree::foreground(pty.as_ref()))
        };
        // What Ctrl+C types. Windows has no other way to send it.
        self.tree
            .end(patience, foreground, || self.input.interrupt())?;
        #[cfg(windows)]
        if !self.runs_command {
            let close = || {
                // Not while holding the lock, as it can take a while.
                let pty = lock(&self.pty).take();
                drop(pty);
            };
            self.tree.close_console(close, || self.output.closed())?;
        }
        Ok(())
    }
}

/// The app's terminals, by the id the frontend gave each.
#[derive(Default)]
pub struct Terminals(Mutex<HashMap<u64, Arc<Terminal>>>);

/// A terminal that stopping would interrupt.
#[derive(Debug, Clone, Serialize)]
pub struct Busy {
    pub id: u64,
    pub name: String,
}

impl Terminals {
    pub fn add(&self, id: u64, terminal: Terminal) {
        lock(&self.0).insert(id, Arc::new(terminal));
    }

    pub fn get(&self, id: u64) -> Option<Arc<Terminal>> {
        lock(&self.0).get(&id).cloned()
    }

    /// Forgets a terminal that's gone. Until then it stays, so that whoever
    /// else stops it waits for that too.
    pub fn forget(&self, id: u64, terminal: &Arc<Terminal>) {
        let mut all = lock(&self.0);
        // A page that was loaded again counts from the start.
        if all.get(&id).is_some_and(|t| Arc::ptr_eq(t, terminal)) {
            all.remove(&id);
        }
    }

    fn all(&self) -> Vec<(u64, Arc<Terminal>)> {
        let mut all: Vec<_> = lock(&self.0)
            .iter()
            .map(|(id, t)| (*id, Arc::clone(t)))
            .collect();
        all.sort_by_key(|(id, _)| *id);
        all
    }

    pub fn busy(&self) -> Vec<Busy> {
        self.all()
            .into_iter()
            .filter(|(_, t)| t.busy())
            .map(|(id, t)| Busy {
                id,
                name: t.name.clone(),
            })
            .collect()
    }

    /// Ends every terminal at once, returning when all are gone.
    pub fn stop_all(&self, patience: Patience) {
        let all = self.all();
        if all.is_empty() {
            return;
        }
        let started = Instant::now();
        std::thread::scope(|scope| {
            for (id, terminal) in &all {
                scope.spawn(move || match terminal.stop(patience) {
                    Ok(()) => self.forget(*id, terminal),
                    Err(e) => log::warn!("couldn't stop {}: {e:#}", terminal.name),
                });
            }
        });
        log::info!(
            "stopped {} terminals in {} ms",
            all.len(),
            started.elapsed().as_millis()
        );
    }
}

#[cfg(test)]
mod tests;
