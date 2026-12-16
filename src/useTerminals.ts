import { useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { newCommandId, removeRunCommand, saveRunCommand, useRunCommands, type RunCommand } from "./lib/runCommands";
import { isToggle } from "./lib/terminalKeys";
import { isRunning, TerminalSession, terminalTheme, type TerminalStatus } from "./lib/terminalSession";
import { ThemeContext } from "./lib/theme";

/** A shell that fails this soon after starting keeps its tab, so the reason can be read. */
const TOO_SOON = 3000;

/** A saved command and how it's doing. */
export interface Service {
  command: RunCommand;
  status: TerminalStatus;
  /** The code it exited with, if it has. */
  exitCode: number | null;
  session: TerminalSession | null;
}

const STATUS_TEXT: Record<TerminalStatus, string> = {
  idle: "not started",
  running: "running",
  stopping: "stopping",
  stopped: "stopped",
  exited: "finished",
  crashed: "crashed",
};

export function statusText({ status, exitCode }: Service): string {
  return status === "crashed" && exitCode !== null ? `crashed (exit code ${exitCode})` : STATUS_TEXT[status];
}

/** What a tab's terminals amount to, for the tab bar. */
export type ServicesState = "running" | "crashed" | null;

export interface Terminals {
  open: boolean;
  /** The saved command or shell on screen, by command id or session key. */
  selected: string | null;
  services: Service[];
  shells: TerminalSession[];
  state: ServicesState;
  toggle: () => void;
  hide: () => void;
  /** Opens the panel on a command or shell. */
  show: (key: string) => void;
  newShell: () => void;
  closeShell: (session: TerminalSession) => void;
  start: (id: string) => void;
  stop: (id: string) => void;
  restart: (id: string) => void;
  /** Saves a command, new or changed, and shows it. */
  save: (command: { id?: string; name: string; command: string }) => void;
  /** Forgets a command, stopping it if it's running. */
  remove: (id: string) => void;
}

/**
 * The terminals of the repository at `path`, and the commands saved under
 * `savedUnder`. They run until they're closed or the tab is, whether or not
 * the panel shows them. `active` is whether the panel can be on screen: not
 * in another tab, nor under the conflict resolver.
 */
export function useTerminals(path: string | null, savedUnder: string | null, active: boolean): Terminals {
  const commands = useRunCommands(savedUnder);
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [shells, setShells] = useState<TerminalSession[]>([]);
  // Sessions change by themselves; this draws them again when they do.
  const [version, changed] = useReducer((n: number) => n + 1, 0);
  const runs = useRef(new Map<string, TerminalSession>());
  const shellsRef = useRef(shells);
  shellsRef.current = shells;
  const commandsRef = useRef(commands);
  commandsRef.current = commands;
  const focusOnceShown = useRef(false);

  // Leaving the repository, or closing the tab, ends everything.
  useEffect(() => {
    const started = runs.current;
    return () => {
      for (const session of [...started.values(), ...shellsRef.current]) session.dispose();
      started.clear();
      shellsRef.current = [];
      setShells([]);
      setSelected(null);
      setOpen(false);
    };
  }, [path]);

  const { theme } = useContext(ThemeContext);
  useEffect(() => {
    const colors = terminalTheme();
    for (const session of [...runs.current.values(), ...shellsRef.current]) session.setTheme(colors);
  }, [theme]);

  const show = useCallback((key: string) => {
    focusOnceShown.current = true;
    setSelected(key);
    setOpen(true);
  }, []);

  const closeShell = useCallback((session: TerminalSession) => {
    const list = shellsRef.current;
    const at = list.indexOf(session);
    if (at < 0) return;
    const rest = list.filter((s) => s !== session);
    const hadFocus = session.hasFocus();
    session.dispose();
    shellsRef.current = rest;
    setShells(rest);
    const next = rest[at] ?? rest[at - 1];
    setSelected((key) => (key === session.key ? (next?.key ?? commandsRef.current[0]?.id ?? null) : key));
    if (hadFocus && next) focusOnceShown.current = true;
    // Nothing left to show.
    if (!next && commandsRef.current.length === 0) setOpen(false);
  }, []);

  const newShell = useCallback(() => {
    if (!path) return;
    const name = `A terminal in ${path.split(/[\\/]/).pop() ?? path}`;
    const session: TerminalSession = new TerminalSession({ name, cwd: path, command: null }, () => {
      changed();
      if (isRunning(session.status) || session.status === "idle") return;
      // As in any terminal, leaving the shell closes it.
      if (session.status === "crashed" && session.age < TOO_SOON) return;
      closeShell(session);
    });
    session.startWhenShown();
    shellsRef.current = [...shellsRef.current, session];
    setShells(shellsRef.current);
    show(session.key);
  }, [path, show, closeShell]);

  const start = useCallback(
    (id: string) => {
      const command = commandsRef.current.find((c) => c.id === id);
      if (!path || !command) return;
      let session = runs.current.get(id);
      if (!session) {
        session = new TerminalSession({ name: command.name, cwd: path, command: command.command }, changed);
        runs.current.set(id, session);
      }
      session.start();
    },
    [path],
  );
  const stop = useCallback((id: string) => void runs.current.get(id)?.stop(), []);
  const restart = useCallback((id: string) => void runs.current.get(id)?.restart(), []);

  const save = useCallback(
    ({ id = newCommandId(), name, command }: { id?: string; name: string; command: string }) => {
      if (!savedUnder) return;
      saveRunCommand(savedUnder, { id, name, command });
      show(id);
    },
    [savedUnder, show],
  );
  const remove = useCallback(
    (id: string) => {
      if (!savedUnder) return;
      removeRunCommand(savedUnder, id);
      setSelected((key) =>
        key === id ? (commandsRef.current.find((c) => c.id !== id)?.id ?? shellsRef.current[0]?.key ?? null) : key,
      );
    },
    [savedUnder],
  );

  // Commands can also be changed or removed in another worktree's tab.
  useEffect(() => {
    for (const [id, session] of runs.current) {
      const command = commands.find((c) => c.id === id);
      if (command) {
        session.change(command);
      } else {
        session.dispose();
        runs.current.delete(id);
        changed();
      }
    }
  }, [commands]);

  // Where the keyboard was before the terminal took it.
  const before = useRef<HTMLElement | null>(null);
  const hide = useCallback(() => {
    const focused = [...runs.current.values(), ...shellsRef.current].some((s) => s.hasFocus());
    setOpen(false);
    if (focused && before.current?.isConnected) before.current.focus();
  }, []);

  // What the panel shows: the choice, if it's still there.
  const known = commands.some((c) => c.id === selected) || shells.some((s) => s.key === selected);
  const shown = known ? selected : (commands[0]?.id ?? shells[0]?.key ?? null);

  const toggle = useCallback(() => {
    if (!path) return;
    if (open) {
      hide();
      return;
    }
    before.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // With nothing to come back to, what's wanted is a terminal.
    if (known && shown) show(shown);
    else if (shellsRef.current.length > 0) show(shellsRef.current[0].key);
    else newShell();
  }, [path, open, known, shown, hide, show, newShell]);

  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (!isToggle(e) || document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      toggle();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, toggle]);

  // Out of sight, none of them should go on getting what's typed.
  useEffect(() => {
    if (active) return;
    for (const session of [...runs.current.values(), ...shellsRef.current]) session.blur();
  }, [active]);

  // Once the panel has drawn what was asked for, the keyboard goes there.
  useEffect(() => {
    if (!active || !open || !focusOnceShown.current) return;
    focusOnceShown.current = false;
    (runs.current.get(shown ?? "") ?? shellsRef.current.find((s) => s.key === shown))?.focus();
  }, [active, open, shown, shells, version]);

  return useMemo(() => {
    const services = commands.map((command): Service => {
      const session = runs.current.get(command.id) ?? null;
      return {
        command,
        status: session?.status ?? "idle",
        exitCode: session?.exit?.code ?? null,
        session,
      };
    });
    const state = services.some((s) => s.status === "crashed")
      ? "crashed"
      : services.some((s) => isRunning(s.status))
        ? "running"
        : null;
    return {
      open: open && path !== null,
      selected: shown,
      services,
      shells,
      state,
      toggle,
      hide,
      show,
      newShell,
      closeShell,
      start,
      stop,
      restart,
      save,
      remove,
    };
    // `version` stands for what the sessions hold.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    commands,
    version,
    open,
    path,
    shown,
    shells,
    toggle,
    hide,
    show,
    newShell,
    closeShell,
    start,
    stop,
    restart,
    save,
    remove,
  ]);
}
