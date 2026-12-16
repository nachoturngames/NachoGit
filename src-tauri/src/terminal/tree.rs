//! Everything started in a terminal, and how to end it.
//!
//! Ending only the shell, or only the command it ran, often leaves a dev
//! server behind: `pnpm dev` starts a shell that starts node that starts more,
//! and any of them may be the one holding the port.

use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
#[cfg(unix)]
use portable_pty::CommandBuilder;
use portable_pty::{Child, MasterPty};

/// How long to wait for programs to end by themselves.
#[derive(Debug, Clone, Copy)]
pub struct Patience {
    /// After an interrupt, as Ctrl+C sends, which lets a server clean up.
    interrupt: Duration,
    /// After being told to end, before being made to. Windows only does the latter.
    #[cfg_attr(windows, allow(dead_code))]
    terminate: Duration,
}

impl Patience {
    /// For stopping a command. `docker compose` and the like take a while.
    pub const STOP: Self = Self {
        interrupt: Duration::from_secs(5),
        terminate: Duration::from_secs(3),
    };
    /// For quitting, which the user is waiting for.
    pub const QUIT: Self = Self {
        interrupt: Duration::from_secs(2),
        terminate: Duration::from_secs(2),
    };
    pub const NONE: Self = Self {
        interrupt: Duration::ZERO,
        terminate: Duration::ZERO,
    };
}

const CHECK_EVERY: Duration = Duration::from_millis(20);

/// Waits until `done`, for `patience` at most. Returns whether it is.
fn wait_until(patience: Duration, mut done: impl FnMut() -> bool) -> bool {
    let started = Instant::now();
    loop {
        if done() {
            return true;
        }
        if started.elapsed() >= patience {
            return false;
        }
        std::thread::sleep(CHECK_EVERY);
    }
}

#[cfg(unix)]
pub use unix::{Tree, foreground};
#[cfg(windows)]
pub use windows::{Tree, foreground};

#[cfg(unix)]
mod unix {
    use std::collections::{HashMap, HashSet};
    use std::path::PathBuf;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicBool, Ordering};

    use libc::{c_int, pid_t};

    use super::*;
    use crate::terminal::lock;

    /// How long what a command left behind gets to end, and how long to try
    /// to kill something before giving up.
    const LEFTOVERS: Duration = Duration::from_secs(2);
    const SETTLING: Duration = Duration::from_millis(500);

    /// Programs that wait for input when nothing else runs, besides the
    /// user's own shell.
    const SHELLS: &[&str] = &[
        "sh", "bash", "zsh", "fish", "dash", "ksh", "csh", "tcsh", "busybox", "nu", "elvish",
        "xonsh", "pwsh",
    ];

    /// The process group that gets what's typed, such as Ctrl+C.
    pub fn foreground(pty: &dyn MasterPty) -> Option<pid_t> {
        pty.process_group_leader()
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Phase {
        Running,
        /// The user is ending it, rather than the shell having been left.
        Ending,
        /// Everything is over. The session's ID may be another's by now.
        Over,
    }

    /// The terminal's shell or command leads a session of its own, which
    /// everything it starts belongs to, even what outlives its parent. What
    /// began a session of its own, as a terminal inside the terminal does,
    /// is found as a descendant. What does both, beginning its own session
    /// and outliving its parent, made itself a daemon and is left alone,
    /// unless its parent was still there when stopping began.
    pub struct Tree {
        session: pid_t,
        runs_command: bool,
        main_ended: AtomicBool,
        /// The shell or command is about to be collected, after which its ID
        /// can be another's.
        collected: AtomicBool,
        /// Signals are only sent while holding this, so never once it's over.
        phase: Mutex<Phase>,
        /// Processes seen in the tree, by when they started: one whose parent
        /// ends first can't be found again otherwise.
        seen: Mutex<HashMap<pid_t, u64>>,
    }

    impl Tree {
        pub fn of(child: &dyn Child, runs_command: bool) -> Result<Self> {
            let session = child.process_id().context("the shell has no process ID")?;
            Ok(Self {
                session: pid_t::try_from(session)?,
                runs_command,
                main_ended: AtomicBool::new(false),
                collected: AtomicBool::new(false),
                phase: Mutex::new(Phase::Running),
                seen: Mutex::default(),
            })
        }

        pub fn ended(&self) -> bool {
            self.main_ended.load(Ordering::Acquire)
        }

        pub fn shell_is_busy(&self, pty: &dyn MasterPty) -> bool {
            foreground(pty).is_some_and(|group| group != self.session || self.replaced())
        }

        /// Whether the user had another program take the shell's place, with
        /// `exec`. Another shell waits for input just the same.
        fn replaced(&self) -> bool {
            let own = PathBuf::from(CommandBuilder::new_default_prog().get_shell());
            program(self.session).is_some_and(|name| {
                own.file_name().is_none_or(|own| own != name.as_str())
                    && !SHELLS.contains(&name.as_str())
            })
        }

        /// Waits for the shell or command to end, without collecting it: until
        /// that's done its ID, which is also the session's, isn't used again.
        pub fn wait_for_main(&self) {
            loop {
                // SAFETY: `info` is plain data that waitid fills in.
                let result = unsafe {
                    let mut info: libc::siginfo_t = std::mem::zeroed();
                    libc::waitid(
                        libc::P_PID,
                        self.session as libc::id_t,
                        &mut info,
                        libc::WEXITED | libc::WNOWAIT,
                    )
                };
                if result == 0
                    || std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted
                {
                    break;
                }
            }
            self.main_ended.store(true, Ordering::Release);
        }

        /// Clears up after the shell or command ended by itself. Nothing a
        /// command started outlives it. When the user leaves a shell, what
        /// shrugs off a closing terminal (`nohup`) stays, as it was meant to.
        pub fn main_ended(&self) {
            if self.runs_command {
                self.signal(libc::SIGTERM);
            } else {
                self.signal(libc::SIGHUP);
                // In one step with looking whether it's being ended: from
                // here on `end` finds it over, or else all of it ends.
                let mut phase = lock(&self.phase);
                if *phase == Phase::Running {
                    *phase = Phase::Over;
                    return;
                }
            }
            match self.finish(LEFTOVERS) {
                Ok(()) => *lock(&self.phase) = Phase::Over,
                Err(e) => log::warn!("after a terminal's program ended: {e}"),
            }
            self.collected.store(true, Ordering::Release);
        }

        /// Ends everything, returning once it's gone. Fails if something
        /// won't end, which can be tried again.
        pub fn end(
            &self,
            patience: Patience,
            foreground: Option<pid_t>,
            _interrupt: impl Fn(),
        ) -> Result<()> {
            {
                let mut phase = lock(&self.phase);
                if *phase == Phase::Running {
                    *phase = Phase::Ending;
                }
            }
            if self.runs_command {
                if !patience.interrupt.is_zero() {
                    // Remember them all first: once their parents end, those
                    // in sessions of their own can't be told from others.
                    self.processes();
                    if let Some(group) = foreground {
                        self.signal_group(group, libc::SIGINT);
                    }
                    wait_until(patience.interrupt, || {
                        self.processes();
                        self.ended()
                    });
                }
                // Otherwise main_ended is clearing up already.
                if !self.ended() {
                    self.signal(libc::SIGTERM);
                }
            } else {
                // A shell ignores the others while it waits for input.
                self.signal(libc::SIGHUP);
            }
            self.finish(patience.terminate)
        }

        /// Waits for everything to end for `patience`, then kills what's left.
        fn finish(&self, patience: Duration) -> Result<()> {
            if wait_until(patience, || self.is_empty()) {
                self.settle();
                return Ok(());
            }
            // Again and again: something may just have been started.
            let gone = wait_until(LEFTOVERS, || {
                self.signal(libc::SIGKILL);
                self.is_empty()
            });
            if !gone {
                // Started with sudo, for one, it's not ours to end.
                let left = self.processes();
                if !left.is_empty() {
                    bail!("These processes won't end: {left:?}");
                }
            }
            self.settle();
            Ok(())
        }

        /// Waits for what has ended to be gone for good. The system stops
        /// listing a process a moment before it lets go of its port, which a
        /// restarted server would find taken.
        fn settle(&self) {
            let all: Vec<pid_t> = lock(&self.seen).keys().copied().collect();
            wait_until(SETTLING, || {
                // The shell or command itself is collected last of all.
                self.ended()
                    && all.iter().all(|pid| {
                        // SAFETY: kill(2) takes no pointers; 0 only checks.
                        *pid == self.session || unsafe { libc::kill(*pid, 0) } != 0
                    })
            });
        }

        fn is_empty(&self) -> bool {
            *lock(&self.phase) == Phase::Over || self.processes().is_empty()
        }

        fn signal(&self, signal: c_int) {
            let phase = lock(&self.phase);
            if *phase == Phase::Over {
                return;
            }
            for pid in self.processes() {
                // SAFETY: kill(2) takes no pointers.
                unsafe {
                    libc::kill(pid, signal);
                    // One that's suspended (Ctrl+Z) gets it only once it goes on.
                    if signal != libc::SIGKILL {
                        libc::kill(pid, libc::SIGCONT);
                    }
                }
            }
        }

        fn signal_group(&self, group: pid_t, signal: c_int) {
            let phase = lock(&self.phase);
            if *phase != Phase::Over && group > 1 {
                // SAFETY: kill(2) takes no pointers; a negative ID names the group.
                unsafe {
                    libc::kill(-group, signal);
                }
            }
        }

        /// Every process in the tree still running.
        fn processes(&self) -> Vec<pid_t> {
            let all = running();
            // The ID can't be used again while anything is left in the session.
            let reused =
                self.collected.load(Ordering::Acquire) && all.iter().any(|p| p.pid == self.session);
            let mut seen = lock(&self.seen);
            let mut found: HashSet<pid_t> = all
                .iter()
                .filter(|p| {
                    (!reused && (p.session == self.session || p.pid == self.session))
                        || seen.get(&p.pid) == Some(&p.started)
                })
                .map(|p| p.pid)
                .collect();
            loop {
                let before = found.len();
                for p in &all {
                    if found.contains(&p.parent) {
                        found.insert(p.pid);
                    }
                }
                if found.len() == before {
                    break;
                }
            }
            for p in all.iter().filter(|p| p.started > 0) {
                if found.contains(&p.pid) {
                    seen.insert(p.pid, p.started);
                }
            }
            found.into_iter().collect()
        }
    }

    #[derive(Debug, PartialEq, Eq)]
    struct Process {
        pid: pid_t,
        parent: pid_t,
        session: pid_t,
        /// When it started, in whatever unit the system has. Tells it from a
        /// later one with the same ID.
        started: u64,
    }

    /// Every running process that can be looked at. One that has ended but
    /// hasn't been collected by its parent isn't running.
    #[cfg(target_os = "macos")]
    fn running() -> Vec<Process> {
        // SAFETY: given no buffer it returns how many there are.
        let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
        // Some may start in between.
        let mut pids = vec![0 as pid_t; usize::try_from(count).unwrap_or(0) + 64];
        // SAFETY: the buffer is as long as it's said to be.
        let count = unsafe {
            libc::proc_listallpids(
                pids.as_mut_ptr().cast(),
                c_int::try_from(std::mem::size_of_val(pids.as_slice())).unwrap_or(0),
            )
        };
        pids.truncate(usize::try_from(count).unwrap_or(0));
        pids.into_iter().filter_map(look_up).collect()
    }

    #[cfg(target_os = "macos")]
    fn look_up(pid: pid_t) -> Option<Process> {
        const SIZE: c_int = std::mem::size_of::<libc::proc_bsdinfo>() as c_int;
        // SAFETY: getsid(2) takes no pointers.
        let session = unsafe { libc::getsid(pid) };
        if session < 0 {
            return None;
        }
        // SAFETY: `info` is plain data of the size given. It's filled in
        // whole or not at all, and the return value says which.
        let info = unsafe {
            let mut info: libc::proc_bsdinfo = std::mem::zeroed();
            let written =
                libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, (&raw mut info).cast(), SIZE);
            (written == SIZE).then_some(info)
        };
        match info {
            Some(info) if info.pbi_status == libc::SZOMB => None,
            Some(info) => Some(Process {
                pid,
                parent: pid_t::try_from(info.pbi_ppid).ok()?,
                session,
                started: info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec,
            }),
            // Another user's, or on its way to becoming another program.
            None => Some(Process {
                pid,
                parent: 0,
                session,
                started: 0,
            }),
        }
    }

    /// The name of the program a process runs.
    #[cfg(target_os = "macos")]
    fn program(pid: pid_t) -> Option<String> {
        let mut path = vec![0_u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
        // SAFETY: the buffer is as long as it's said to be.
        let length =
            unsafe { libc::proc_pidpath(pid, path.as_mut_ptr().cast(), path.len() as u32) };
        path.truncate(usize::try_from(length).ok().filter(|l| *l > 0)?);
        let path = String::from_utf8_lossy(&path);
        Some(path.rsplit('/').next()?.to_owned())
    }

    #[cfg(not(target_os = "macos"))]
    fn program(pid: pid_t) -> Option<String> {
        let path = std::fs::read_link(format!("/proc/{pid}/exe")).ok()?;
        let name = path.file_name()?.to_string_lossy();
        // It's marked so once an update has replaced the file.
        Some(name.trim_end_matches(" (deleted)").to_owned())
    }

    #[cfg(not(target_os = "macos"))]
    fn running() -> Vec<Process> {
        let entries = std::fs::read_dir("/proc").into_iter().flatten().flatten();
        entries
            .filter_map(|entry| {
                let pid = entry.file_name().to_str()?.parse().ok()?;
                let stat = std::fs::read(entry.path().join("stat")).ok()?;
                parse_stat(pid, &stat)
            })
            .collect()
    }

    /// Reads `/proc/<pid>/stat`. The program's name comes second, in
    /// brackets, and may contain spaces, brackets and bytes that aren't text.
    #[cfg(any(test, not(target_os = "macos")))]
    fn parse_stat(pid: pid_t, stat: &[u8]) -> Option<Process> {
        let after_name = stat.iter().rposition(|b| *b == b')')? + 1;
        let fields: Vec<&str> = std::str::from_utf8(&stat[after_name..])
            .ok()?
            .split_whitespace()
            .collect();
        if matches!(*fields.first()?, "Z" | "X") {
            return None;
        }
        Some(Process {
            pid,
            parent: fields.get(1)?.parse().ok()?,
            session: fields.get(3)?.parse().ok()?,
            started: fields.get(19)?.parse().ok()?,
        })
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn reads_linux_process_details() {
            let after = "7 42 5 34816 42 4194560 1 2 3 4 5 6 7 8 20 0 1 0 98765 1 2";
            let stat = |state: &str| {
                [
                    b"42 (a) \xff (c)) ",
                    state.as_bytes(),
                    b" ",
                    after.as_bytes(),
                ]
                .concat()
            };
            assert_eq!(
                parse_stat(42, &stat("S")),
                Some(Process {
                    pid: 42,
                    parent: 7,
                    session: 5,
                    started: 98765
                })
            );
            assert_eq!(parse_stat(42, &stat("Z")), None);
        }

        #[test]
        fn finds_this_process() {
            let me = std::process::id() as pid_t;
            let found = running().into_iter().find(|p| p.pid == me).unwrap();
            assert_eq!(found.parent, std::os::unix::process::parent_id() as pid_t);
            assert!(found.started > 0);
            let name = std::env::current_exe().unwrap();
            assert_eq!(program(me).as_deref(), name.file_name().unwrap().to_str());
        }
    }
}

#[cfg(windows)]
mod windows {
    use std::collections::HashMap;
    use std::os::windows::io::{AsRawHandle, BorrowedHandle, FromRawHandle, OwnedHandle};
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicBool, Ordering};

    use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob,
        JOB_OBJECT_LIMIT_ACTIVE_PROCESS, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_BASIC_PROCESS_ID_LIST,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectBasicAccountingInformation,
        JobObjectBasicProcessIdList, JobObjectExtendedLimitInformation, QueryInformationJobObject,
        SetInformationJobObject, TerminateJobObject,
    };
    use windows_sys::Win32::System::Threading::{
        INFINITE, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
        WaitForSingleObject,
    };

    use super::*;
    use crate::terminal::lock;

    /// After Ctrl+C. Shorter than elsewhere: what's left by then is usually
    /// cmd asking whether to "Terminate batch job (Y/N)?".
    const MAX_INTERRUPT: Duration = Duration::from_millis(1500);
    /// For a console's programs to end once it's closed, and for what was made
    /// to end to be gone.
    const CLOSING: Duration = Duration::from_secs(5);
    /// For a closed console's programs to be gone for good.
    const SETTLING: Duration = Duration::from_millis(500);

    /// Windows has no foreground process group; what's typed is all there is.
    pub fn foreground(_pty: &dyn MasterPty) -> Option<()> {
        None
    }

    /// A job holds the shell or command and everything it starts.
    ///
    /// Only a command's is used to end it. Closing the console ends what runs
    /// in a shell and leaves windows opened from it, such as an editor's, alone.
    pub struct Tree {
        job: OwnedHandle,
        main: OwnedHandle,
        runs_command: bool,
        main_ended: AtomicBool,
        /// Processes seen in the job that may not be gone yet, by ID, which
        /// isn't used again while there's a handle. The job itself forgets a
        /// process as soon as it's told to end, before it lets go of its port.
        seen: Mutex<HashMap<u32, OwnedHandle>>,
    }

    impl Tree {
        /// What the shell started before it's in the job would be missed, but
        /// there's no such moment: a program can't run before its console
        /// answers it, and the console first waits to be told where the
        /// cursor is, which takes a terminal that has been set up.
        pub fn of(child: &dyn Child, runs_command: bool) -> Result<Self> {
            let process = child.as_raw_handle().context("the shell has no handle")?;
            // SAFETY: the handles are valid for each call, and the new job's
            // handle isn't owned by anything else.
            let (job, main) = unsafe {
                let main = BorrowedHandle::borrow_raw(process).try_clone_to_owned()?;
                let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if job.is_null() {
                    return Err(std::io::Error::last_os_error()).context("couldn't create a job");
                }
                (OwnedHandle::from_raw_handle(job), main)
            };
            let tree = Self {
                job,
                main,
                runs_command,
                main_ended: AtomicBool::new(false),
                seen: Mutex::default(),
            };
            tree.limit(None).context("couldn't set up a job")?;
            // SAFETY: both handles are open.
            if unsafe { AssignProcessToJobObject(tree.job.as_raw_handle(), process) } == 0 {
                return Err(std::io::Error::last_os_error())
                    .context("couldn't put the shell in a job");
            }
            Ok(tree)
        }

        /// Sets how many processes the job may have for another to join it.
        fn limit(&self, most: Option<u32>) -> std::io::Result<()> {
            // SAFETY: the limits are plain data of the size given.
            unsafe {
                let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                let basic = &mut limits.BasicLimitInformation;
                if self.runs_command {
                    // Also if NachoGit crashes: Windows closes its handles.
                    basic.LimitFlags |= JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                }
                if let Some(most) = most {
                    basic.LimitFlags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
                    basic.ActiveProcessLimit = most;
                }
                if SetInformationJobObject(
                    self.job.as_raw_handle(),
                    JobObjectExtendedLimitInformation,
                    (&raw const limits).cast(),
                    std::mem::size_of_val(&limits) as u32,
                ) == 0
                {
                    return Err(std::io::Error::last_os_error());
                }
            }
            Ok(())
        }

        pub fn ended(&self) -> bool {
            self.main_ended.load(Ordering::Acquire)
        }

        pub fn shell_is_busy(&self, _pty: &dyn MasterPty) -> bool {
            self.running() > 1
        }

        pub fn wait_for_main(&self) {
            // SAFETY: the handle is open as long as `self` is.
            unsafe {
                WaitForSingleObject(self.main.as_raw_handle(), INFINITE);
            }
            self.main_ended.store(true, Ordering::Release);
        }

        /// Ends what a command left behind.
        pub fn main_ended(&self) {
            if self.runs_command
                && let Err(e) = self.terminate_all()
            {
                log::warn!("after a terminal's program ended: {e}");
            }
        }

        /// Ends everything a command started, returning once it's gone. Fails
        /// if something won't end, which can be tried again. A shell is ended
        /// with [`Self::close_console`].
        pub fn end(
            &self,
            patience: Patience,
            _foreground: Option<()>,
            interrupt: impl Fn(),
        ) -> Result<()> {
            if !self.runs_command {
                return Ok(());
            }
            if !patience.interrupt.is_zero() {
                interrupt();
                wait_until(patience.interrupt.min(MAX_INTERRUPT), || {
                    self.look();
                    self.ended() || self.running() == 0
                });
            }
            self.terminate_all()
        }

        /// Ends what's left in the job and waits for it to be gone.
        fn terminate_all(&self) -> Result<()> {
            // Nothing can join from here on, so what `look` finds is all.
            if let Err(e) = self.limit(Some(1)) {
                log::warn!("couldn't close a job: {e}");
            }
            self.look();
            // SAFETY: the handle is open as long as `self` is.
            let told = unsafe { TerminateJobObject(self.job.as_raw_handle(), 1) } != 0;
            let error = std::io::Error::last_os_error();
            if wait_until(CLOSING, || self.running() == 0 && self.gone()) {
                return Ok(());
            }
            if !told {
                return Err(error).context("couldn't end a job");
            }
            let left: Vec<u32> = lock(&self.seen).keys().copied().collect();
            bail!("These processes won't end: {left:?}");
        }

        /// Whether every process seen is gone.
        fn gone(&self) -> bool {
            let mut seen = lock(&self.seen);
            // SAFETY: the handles are open. No time to wait only checks.
            seen.retain(|_, process| unsafe {
                WaitForSingleObject(process.as_raw_handle(), 0) != WAIT_OBJECT_0
            });
            seen.is_empty()
        }

        /// Notes the processes in the job, up to more than any command starts.
        fn look(&self) {
            const MOST: usize = 1024;
            // A list's first ID comes with it; u64 for its alignment.
            let mut buffer =
                vec![0_u64; std::mem::size_of::<JOBOBJECT_BASIC_PROCESS_ID_LIST>() / 8 + 1 + MOST];
            let list = buffer
                .as_mut_ptr()
                .cast::<JOBOBJECT_BASIC_PROCESS_ID_LIST>();
            // SAFETY: the buffer is as long as it's said to be, and the list
            // says how many of its IDs were filled in.
            let ids: Vec<usize> = unsafe {
                QueryInformationJobObject(
                    self.job.as_raw_handle(),
                    JobObjectBasicProcessIdList,
                    list.cast(),
                    std::mem::size_of_val(buffer.as_slice()) as u32,
                    std::ptr::null_mut(),
                );
                let count = (*list).NumberOfProcessIdsInList as usize;
                let first = (&raw const (*list).ProcessIdList).cast::<usize>();
                (0..count.min(MOST)).map(|i| *first.add(i)).collect()
            };
            let mut seen = lock(&self.seen);
            for id in ids.into_iter().filter_map(|id| u32::try_from(id).ok()) {
                if seen.contains_key(&id) {
                    continue;
                }
                let access = PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION;
                // SAFETY: the handle is new and nothing else owns it.
                unsafe {
                    let process = OpenProcess(access, 0, id);
                    if process.is_null() {
                        continue;
                    }
                    let process = OwnedHandle::from_raw_handle(process);
                    // The ID may be another process's by now.
                    let mut inside = 0;
                    IsProcessInJob(
                        process.as_raw_handle(),
                        self.job.as_raw_handle(),
                        &mut inside,
                    );
                    if inside != 0 {
                        seen.insert(id, process);
                    }
                }
            }
        }

        /// Ends a shell: `close` closes its console, and with it every program
        /// using it. `closed` says whether the console is gone, which it is
        /// once those are. Windows opened from the shell stay.
        pub fn close_console(&self, close: impl FnOnce(), closed: impl Fn() -> bool) -> Result<()> {
            self.look();
            close();
            let done = wait_until(CLOSING, || self.ended() && closed());
            if !self.ended() {
                return self.terminate_all();
            }
            if !done {
                bail!("A program in the terminal is still closing");
            }
            // They have left the console, but may hold a port a moment longer.
            wait_until(SETTLING, || self.gone());
            Ok(())
        }

        fn running(&self) -> u32 {
            // SAFETY: `info` is plain data of the size given.
            unsafe {
                let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = std::mem::zeroed();
                QueryInformationJobObject(
                    self.job.as_raw_handle(),
                    JobObjectBasicAccountingInformation,
                    (&raw mut info).cast(),
                    std::mem::size_of_val(&info) as u32,
                    std::ptr::null_mut(),
                );
                info.ActiveProcesses
            }
        }
    }
}
