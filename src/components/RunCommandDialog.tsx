import { useEffect, useRef, useState } from "react";
import { logError, suggestCommands } from "../api";
import type { RunCommand } from "../lib/runCommands";
import type { SuggestedCommand } from "../types";
import { useModal } from "./useModal";

interface Props {
  repoPath: string;
  /** The command to change, or null for a new one. */
  initial: RunCommand | null;
  running: boolean;
  onSave: (command: { id?: string; name: string; command: string }) => void;
  onClose: () => void;
}

/** Saves a command to run in the repository. It only saves: nothing here starts one. */
export function RunCommandDialog({ repoPath, initial, running, onSave, onClose }: Props) {
  const [name, setName] = useState(initial?.name ?? "");
  const [command, setCommand] = useState(initial?.command ?? "");
  const [suggestions, setSuggestions] = useState<SuggestedCommand[]>([]);
  const backdropRef = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const commandRef = useRef<HTMLInputElement>(null);
  useModal(backdropRef, formRef, false, onClose);
  useEffect(() => commandRef.current?.focus(), []);

  useEffect(() => {
    if (initial) return;
    let current = true;
    suggestCommands(repoPath).then(
      (found) => current && setSuggestions(found),
      (e) => logError(`Couldn't look for commands to suggest: ${e}`),
    );
    return () => {
      current = false;
    };
  }, [initial, repoPath]);

  const ready = command.trim() !== "";
  // `pnpm dev` is "dev" unless it's called something else.
  const shortName = command.trim().split(/\s+/).pop() ?? "";

  return (
    <div
      ref={backdropRef}
      className="dialog-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form
        ref={formRef}
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-label={initial ? "Edit command" : "New command"}
        tabIndex={-1}
        onSubmit={(e) => {
          e.preventDefault();
          if (!ready) return;
          onSave({ id: initial?.id, name: name.trim() || shortName, command: command.trim() });
          onClose();
        }}
      >
        <h2>{initial ? "Edit command" : "New command"}</h2>
        <div className="dialog-message">
          {running
            ? "It's running. The change takes effect when you restart it."
            : "Saved in NachoGit for this repository and its worktrees. It runs in your shell, from the repository's folder, when you start it."}
        </div>
        <label className="dialog-field">
          <span>Command</span>
          <input
            ref={commandRef}
            className="mono"
            value={command}
            placeholder="pnpm dev"
            onChange={(e) => setCommand(e.target.value)}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
          />
        </label>
        <label className="dialog-field">
          <span>Name</span>
          <input
            value={name}
            placeholder={shortName || "web"}
            onChange={(e) => setName(e.target.value)}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
          />
        </label>
        {suggestions.length > 0 && (
          <div className="dialog-field">
            <span id="run-suggestions">From this project</span>
            <div className="run-suggestions" role="group" aria-labelledby="run-suggestions">
              {suggestions.map((s) => (
                <button
                  key={s.command}
                  type="button"
                  className="secondary"
                  title={s.command}
                  onClick={() => {
                    setCommand(s.command);
                    setName(s.name);
                  }}
                >
                  {s.name}
                </button>
              ))}
            </div>
          </div>
        )}
        <div className="dialog-buttons">
          <button type="button" className="secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={!ready}>
            Save
          </button>
        </div>
      </form>
    </div>
  );
}
