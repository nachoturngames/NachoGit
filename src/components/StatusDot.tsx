import type { TerminalStatus } from "../lib/terminalSession";

/** A command's state as a colored dot. The words are in the label or tooltip of what it's in. */
export function StatusDot({ status }: { status: TerminalStatus }) {
  return <span className={`run-dot run-${status}`} aria-hidden="true" />;
}
