//! Runs real shells and commands, with commands that work on every system.

use std::net::{TcpListener, TcpStream};
use std::sync::mpsc::{Receiver, RecvTimeoutError};

use super::*;

/// Long enough for a slow CI machine to start PowerShell.
const SOON: Duration = Duration::from_secs(60);

struct Running {
    terminal: Terminal,
    events: Receiver<Event>,
    seen: String,
}

fn start(command: Option<&str>) -> Running {
    let (sender, events) = mpsc::channel();
    let options = Options {
        name: "test".to_owned(),
        cwd: std::env::temp_dir(),
        command: command.map(str::to_owned),
        cols: 200,
        rows: 24,
    };
    let terminal = Terminal::start(options, move |event| {
        let _ = sender.send(event);
    })
    .unwrap();
    Running {
        terminal,
        events,
        seen: String::new(),
    }
}

impl Running {
    /// Takes output in until `done`, or the exit, which it returns.
    fn until(&mut self, done: impl Fn(&str) -> bool) -> Option<Exit> {
        let deadline = Instant::now() + SOON;
        while !done(&self.seen) {
            match self
                .events
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            {
                Ok(Event::Output(data)) => {
                    self.terminal.taken_in(data.len());
                    let text = String::from_utf8_lossy(&data).into_owned();
                    // A Windows console asks where the cursor is, and waits
                    // for the answer before anything else.
                    if text.contains("\u{1b}[6n") {
                        self.terminal.write("\u{1b}[1;1R".to_owned());
                    }
                    self.seen.push_str(&text);
                }
                Ok(Event::Exit(exit)) => return Some(exit),
                Err(RecvTimeoutError::Timeout) => panic!("nothing more after: {:?}", self.seen),
                Err(RecvTimeoutError::Disconnected) => panic!("no exit after: {:?}", self.seen),
            }
        }
        None
    }

    fn exit(&mut self) -> Exit {
        self.until(|_| false).unwrap()
    }
}

fn free_port() -> u16 {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    listener.local_addr().unwrap().port()
}

fn listening(port: u16) -> bool {
    TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_secs(1)).is_ok()
}

/// Waits for something to listen on `port`.
fn wait_for(port: u16, running: &mut Running) {
    let deadline = Instant::now() + SOON;
    while !listening(port) {
        assert!(
            Instant::now() < deadline,
            "never listened: {:?}",
            running.seen
        );
        while let Ok(event) = running.events.try_recv() {
            if let Event::Output(data) = event {
                let text = String::from_utf8_lossy(&data).into_owned();
                if text.contains("\u{1b}[6n") {
                    running.terminal.write("\u{1b}[1;1R".to_owned());
                }
                running.seen.push_str(&text);
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// A server started the way dev servers are: by a process of a process.
/// Node runs in every CI job. `options` is for the innermost process.
fn nested_server(port: u16, options: &str) -> String {
    let script = std::env::temp_dir().join(format!("nachogit-server-{port}.cjs"));
    std::fs::write(
        &script,
        r#"
const { spawn } = require("node:child_process");
const [port, options, depth = "2"] = process.argv.slice(2);
if (options.includes("stubborn")) for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, () => {});
if (Number(depth) > 0) {
  const last = Number(depth) === 1;
  const child = spawn(process.execPath, [__filename, port, options, String(depth - 1)], {
    stdio: "inherit",
    detached: last && options.includes("detached"),
  });
  if (last && options.includes("orphan")) process.stdin.once("data", () => process.exit(0));
  else child.on("exit", (code) => process.exit(code ?? 1));
} else {
  require("node:http").createServer().listen(Number(port), "127.0.0.1");
}
"#,
    )
    .unwrap();
    format!("node \"{}\" {port} {options}", script.display())
}

#[test]
fn runs_a_command_and_reports_how_it_ended() {
    let mut ok = start(Some(r#"echo "a b"&& echo done"#));
    assert_eq!(ok.exit().code, 0);
    assert!(ok.seen.contains("a b"), "{:?}", ok.seen);
    assert!(ok.seen.contains("done"), "{:?}", ok.seen);
    assert!(!ok.terminal.busy());

    assert_eq!(start(Some("exit 3")).exit().code, 3);
}

#[test]
fn a_shell_takes_what_is_typed_and_is_busy_only_while_it_runs_something() {
    let mut shell = start(None);
    // Split, so that what's typed doesn't look like what's printed.
    shell.terminal.write("echo rea''dy\r".to_owned());
    shell.until(|s| s.contains("ready"));
    let deadline = Instant::now() + SOON;
    while shell.terminal.busy() {
        assert!(Instant::now() < deadline, "still busy at the prompt");
        std::thread::sleep(Duration::from_millis(50));
    }

    let port = free_port();
    let server = nested_server(port, "plain");
    shell.terminal.write(format!("{server}\r"));
    wait_for(port, &mut shell);
    assert!(shell.terminal.busy());

    shell.terminal.stop(Patience::QUIT).unwrap();
    assert!(!listening(port));
    shell.exit();
}

/// Windows ends what ignores its console closing too, but takes its time.
#[cfg(unix)]
#[test]
fn closing_a_shell_ends_even_what_ignores_it() {
    let mut shell = start(None);
    let port = free_port();
    let server = nested_server(port, "stubborn");
    shell.terminal.write(format!("{server}\r"));
    wait_for(port, &mut shell);
    shell.terminal.stop(Patience::QUIT).unwrap();
    assert!(!listening(port));
    shell.exit();
}

#[test]
fn stopping_ends_the_whole_tree() {
    for options in ["plain", "detached", "stubborn", "stubborn-detached"] {
        let port = free_port();
        let mut running = start(Some(&nested_server(port, options)));
        wait_for(port, &mut running);
        assert!(running.terminal.busy());
        // Not QUIT's full patience, which the stubborn ones would use up.
        let started = Instant::now();
        running.terminal.stop(Patience::QUIT).unwrap();
        assert!(!listening(port), "{options} is still listening");
        assert!(started.elapsed() < Duration::from_secs(15), "{options}");
        running.exit();
        assert!(!running.terminal.busy());
    }
}

#[test]
fn a_command_that_ends_leaves_nothing_behind() {
    let port = free_port();
    let mut running = start(Some(&nested_server(port, "orphan")));
    wait_for(port, &mut running);
    // Has the server's parent end, and with it the command.
    running.terminal.write("\r".to_owned());
    running.exit();
    assert!(!listening(port));
}

#[test]
fn stops_at_once_when_told_to() {
    let port = free_port();
    let mut running = start(Some(&nested_server(port, "stubborn")));
    wait_for(port, &mut running);
    let started = Instant::now();
    running.terminal.stop(Patience::NONE).unwrap();
    assert!(!listening(port));
    assert!(started.elapsed() < Duration::from_secs(2));
}

/// With `--strictPort` and the like, a port that's free a moment too late
/// makes the restart fail.
#[test]
fn the_port_is_free_for_a_restart() {
    let port = free_port();
    for options in ["plain", "stubborn"] {
        for _ in 0..3 {
            let mut running = start(Some(&nested_server(port, options)));
            wait_for(port, &mut running);
            running.terminal.stop(Patience::NONE).unwrap();
            TcpListener::bind(("127.0.0.1", port)).unwrap();
        }
    }
}

#[test]
fn stops_all_terminals_together() {
    let terminals = Terminals::default();
    let mut ports = Vec::new();
    for id in 0..3 {
        let port = free_port();
        let mut running = start(Some(&nested_server(port, "plain")));
        wait_for(port, &mut running);
        terminals.add(id, running.terminal);
        ports.push(port);
    }
    assert_eq!(terminals.busy().len(), 3);
    // Both wait for the end, whichever of them brings it about.
    let first = terminals.get(0).unwrap();
    std::thread::scope(|scope| {
        for _ in 0..2 {
            scope.spawn(|| {
                terminals.stop_all(Patience::QUIT);
                assert!(ports.iter().all(|port| !listening(*port)));
            });
        }
        scope.spawn(|| {
            first.stop(Patience::QUIT).unwrap();
            assert!(!listening(ports[0]));
        });
    });
    assert!(terminals.all().is_empty());
    assert!(ports.iter().all(|port| !listening(*port)));
    assert!(terminals.busy().is_empty());
}

#[test]
fn endless_output_waits_for_the_screen() {
    let mut running = start(Some(
        r#"node -e "for(;;)require('fs').writeSync(1,'x'.repeat(4096)+'\n')""#,
    ));
    running.until(|s| s.len() > 100_000);
    // Nothing is taken in from here on, so it comes to a stop.
    let mut more = 0;
    while let Ok(Event::Output(data)) = running.events.recv_timeout(Duration::from_secs(2)) {
        more += data.len();
        assert!(more < 4 * MAX_UNREAD, "it kept coming");
    }
    // And is stopped all the same.
    running.terminal.stop(Patience::QUIT).unwrap();
    running.exit();
}

/// `exec` leaves the shell's process and gives it another program.
#[cfg(unix)]
#[test]
fn a_program_in_the_shells_place_counts_as_busy() {
    let mut shell = start(None);
    let port = free_port();
    let server = nested_server(port, "plain");
    shell.terminal.write(format!("exec {server}\r"));
    wait_for(port, &mut shell);
    assert!(shell.terminal.busy());
    shell.terminal.stop(Patience::QUIT).unwrap();
    assert!(!listening(port));
}

/// The shell has to be in its job before it can start anything. What makes
/// sure of that is the console, which waits for an answer first.
#[cfg(windows)]
#[test]
fn nothing_runs_before_the_console_is_answered() {
    let file = std::env::temp_dir().join(format!("nachogit-ran-{}", std::process::id()));
    let mut running = start(Some(&format!("echo ran> \"{}\"", file.display())));
    std::thread::sleep(Duration::from_secs(1));
    assert!(!file.exists(), "it ran before it was answered");
    running.exit();
    assert!(file.exists());
    let _ = std::fs::remove_file(file);
}

/// Saved commands see the variables a terminal sets, not the app's.
#[cfg(windows)]
#[test]
fn fills_in_the_terminals_own_variables() {
    let mut running = start(Some("echo [%TERM%]"));
    running.exit();
    assert!(
        running.seen.contains("[xterm-256color]"),
        "{:?}",
        running.seen
    );
}

#[test]
fn typing_is_bounded_and_an_interrupt_goes_first() {
    /// Takes nothing until it's told to.
    struct Stuck(mpsc::Receiver<()>, mpsc::Sender<Vec<u8>>);
    impl Write for Stuck {
        fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
            let _ = self.0.recv();
            let _ = self.1.send(data.to_vec());
            Ok(data.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let (go, going) = mpsc::channel();
    let (written, writes) = mpsc::channel();
    let input = Arc::new(Input::default());
    let typing = Arc::clone(&input);
    let thread = std::thread::spawn(move || typing.pass_on(Stuck(going, written)));

    for _ in 0..100 {
        input.add(&[b'x'; 100_000]);
    }
    assert!(lock(&input.state).waiting.len() <= MAX_TYPED + 100_000);

    input.interrupt();
    drop(go);
    let mut last = Vec::new();
    while last != [3] {
        last = writes.recv_timeout(SOON).unwrap();
    }
    input.end();
    thread.join().unwrap();
}

#[test]
fn says_when_the_folder_is_gone() {
    let options = Options {
        name: String::new(),
        cwd: std::env::temp_dir().join("nachogit-not-there"),
        command: None,
        cols: 80,
        rows: 24,
    };
    let error = Terminal::start(options, |_| {}).err().unwrap();
    assert!(error.to_string().contains("isn't there"));
}
