import { statusText, type Terminals } from "../useTerminals";
import { StatusDot } from "./StatusDot";

/** In the status bar: the commands started in this tab and how each is doing. */
export function TerminalStatus({ terminals }: { terminals: Terminals }) {
  const started = terminals.services.filter((s) => s.status !== "idle");
  if (started.length === 0) return null;
  return (
    <span className="terminal-status">
      <span className="sr-only" role="status">
        {started.map((s) => `${s.command.name} ${statusText(s)}`).join(", ")}
      </span>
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
    </span>
  );
}
