import { TOGGLE_KEYS } from "../lib/terminalKeys";
import { statusText, type Terminals } from "../useTerminals";
import { Icon } from "./Icon";
import { StatusDot } from "./StatusDot";

/** In the status bar: the commands started in this tab and how each is doing, and the terminal's button. */
export function TerminalStatus({ terminals }: { terminals: Terminals }) {
  const started = terminals.services.filter((s) => s.status !== "idle");
  return (
    <span className="terminal-status">
      {started.map((s) => (
        <button
          key={s.command.id}
          className={`status-button${s.status === "crashed" ? " status-problem" : ""}`}
          title={`${s.command.command}\n${statusText(s)}`}
          aria-label={`${s.command.name}, ${statusText(s)}`}
          onClick={() => terminals.show(s.command.id)}
        >
          <StatusDot status={s.status} /> {s.command.name}
          {s.status === "crashed" && " crashed"}
        </button>
      ))}
      <button
        className="status-button"
        aria-pressed={terminals.open}
        title={`${terminals.open ? "Hide" : "Show"} the terminal (${TOGGLE_KEYS})`}
        onClick={terminals.toggle}
      >
        <Icon name="terminal" size={11} /> Terminal
      </button>
    </span>
  );
}
