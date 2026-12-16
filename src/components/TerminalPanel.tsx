import { useEffect, useRef, useState } from "react";
import { isRunning, type TerminalSession } from "../lib/terminalSession";
import { TOGGLE_KEYS } from "../lib/terminalKeys";
import { statusText, type Service, type Terminals } from "../useTerminals";
import { Icon } from "./Icon";
import { RunCommandDialog } from "./RunCommandDialog";
import { StatusDot } from "./StatusDot";

const KEY = "nachogit.terminalHeight";
const DEFAULT_H = 260;
const MIN_H = 110;

function clamp(height: number): number {
  // Leave the graph a good part of the window.
  return Math.round(Math.max(MIN_H, Math.min(height, window.innerHeight * 0.7)));
}

function savedHeight(): number {
  try {
    const height = Number(localStorage.getItem(KEY));
    if (height >= MIN_H) return height;
  } catch {
    // Storage blocked: use the default.
  }
  return DEFAULT_H;
}

function saveHeight(height: number) {
  try {
    localStorage.setItem(KEY, String(height));
  } catch {
    // Not remembered; fine.
  }
}

interface Props {
  terminals: Terminals;
  /** Whether the tab is on screen. */
  active: boolean;
  repoPath: string;
}

/** The terminals under the graph: the repository's saved commands, then shells. */
export function TerminalPanel({ terminals, active, repoPath }: Props) {
  const { services, shells, selected } = terminals;
  const [height, setHeight] = useState(() => clamp(savedHeight()));
  // The command being changed, or "new".
  const [editing, setEditing] = useState<Service | "new" | null>(null);
  const service = services.find((s) => s.command.id === selected);
  const session = service ? service.session : shells.find((s) => s.key === selected);

  function resize(e: React.PointerEvent) {
    e.preventDefault();
    const startY = e.clientY;
    let next = height;
    document.body.classList.add("resizing-rows");
    const move = (ev: PointerEvent) => {
      next = clamp(height + startY - ev.clientY);
      setHeight(next);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      document.body.classList.remove("resizing-rows");
      saveHeight(next);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  return (
    <section className="terminal-panel" aria-label="Terminal" style={{ height }}>
      <div
        className="terminal-resizer"
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize the terminal"
        title="Drag to resize; double-click to reset"
        onPointerDown={resize}
        onDoubleClick={() => {
          setHeight(clamp(DEFAULT_H));
          saveHeight(DEFAULT_H);
        }}
      />
      <div className="terminal-bar">
        <div className="terminal-tabs" role="tablist" aria-label="Terminals">
          {services.map((s) => (
            <button
              key={s.command.id}
              role="tab"
              className="terminal-tab"
              aria-selected={s.command.id === selected}
              aria-label={`${s.command.name}, ${statusText(s)}`}
              title={`${s.command.command}\n${statusText(s)}`}
              onClick={() => terminals.show(s.command.id)}
            >
              <StatusDot status={s.status} />
              <span className="terminal-tab-label">{s.command.name}</span>
            </button>
          ))}
          <button className="terminal-add" title="Save a command to run here" onClick={() => setEditing("new")}>
            <Icon name="plus" size={12} />
            Command
          </button>
          <span className="terminal-divider" />
          {shells.map((s, i) => (
            <span key={s.key} className="terminal-shell">
              <button
                role="tab"
                className="terminal-tab"
                aria-selected={s.key === selected}
                onClick={() => terminals.show(s.key)}
              >
                <Icon name="terminal" size={12} />
                <span className="terminal-tab-label">Terminal{shells.length > 1 ? ` ${i + 1}` : ""}</span>
              </button>
              <button
                className="terminal-close"
                aria-label={`Close terminal ${i + 1}`}
                title="Close, ending what runs in it"
                onClick={() => terminals.closeShell(s)}
              >
                ✕
              </button>
            </span>
          ))}
          <button className="terminal-add" title="New terminal" onClick={terminals.newShell}>
            <Icon name="plus" size={12} />
            Terminal
          </button>
        </div>
        {service && (
          <ServiceActions
            service={service}
            terminals={terminals}
            onEdit={() => setEditing(service)}
            onRemove={() => terminals.remove(service.command.id)}
          />
        )}
        <button
          className="terminal-icon"
          aria-label="Hide the terminal"
          title={`Hide (${TOGGLE_KEYS}). What's running keeps running.`}
          onClick={terminals.hide}
        >
          <Icon name="chevron" size={14} />
        </button>
      </div>
      {session ? (
        active && <TerminalView key={session.key} session={session} />
      ) : service ? (
        <div className="terminal-empty">
          <code>{service.command.command}</code>
          <button className="primary" onClick={() => terminals.start(service.command.id)}>
            Start {service.command.name}
          </button>
        </div>
      ) : (
        <div className="terminal-empty muted">
          Save the commands you run in this repository, such as a dev server, or open a terminal.
        </div>
      )}
      {editing && (
        <RunCommandDialog
          repoPath={repoPath}
          initial={editing === "new" ? null : editing.command}
          running={editing !== "new" && isRunning(editing.status)}
          onSave={terminals.save}
          onClose={() => setEditing(null)}
        />
      )}
    </section>
  );
}

function ServiceActions({
  service,
  terminals,
  onEdit,
  onRemove,
}: {
  service: Service;
  terminals: Terminals;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const { id } = service.command;
  const stopping = service.status === "stopping";
  return (
    <div className="terminal-actions">
      {isRunning(service.status) ? (
        <>
          <button
            className="terminal-action"
            title={stopping ? "Don't wait for it to clean up" : "Stop it and everything it started"}
            onClick={() => terminals.stop(id)}
          >
            <Icon name="stop" size={12} />
            {stopping ? "Stop now" : "Stop"}
          </button>
          <button className="terminal-action" disabled={stopping} onClick={() => terminals.restart(id)}>
            <Icon name="refresh" size={12} />
            Restart
          </button>
        </>
      ) : (
        <>
          <button className="terminal-action" onClick={() => terminals.start(id)}>
            <Icon name="play" size={12} />
            Start
          </button>
          <button className="terminal-action" onClick={onRemove}>
            Remove
          </button>
        </>
      )}
      <button className="terminal-action" onClick={onEdit}>
        Edit…
      </button>
    </div>
  );
}

/** Shows a session's screen, which outlives this. */
function TerminalView({ session }: { session: TerminalSession }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (ref.current) void session.attach(ref.current);
    return () => session.detach();
  }, [session]);
  return <div ref={ref} className="terminal-view" />;
}
