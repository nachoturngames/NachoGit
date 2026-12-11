import { useEffect, useRef, useState } from "react";

export interface DialogSpec {
  title: string;
  /** Text under the title. */
  message?: React.ReactNode;
  /** Shows a text field, prefilled with this value. */
  input?: { value: string; placeholder?: string };
  /** Shows a checkbox. */
  checkbox?: { label: string; checked: boolean };
  confirmLabel: string;
  /** Styles the confirm button as destructive. */
  danger?: boolean;
  /**
   * Runs on confirm with the field and checkbox values. Resolve with an error
   * message to keep the dialog open and show it; resolve with nothing to close.
   */
  onConfirm: (value: string, checked: boolean) => Promise<string | void> | string | void;
}

/** A small modal: a title, optional text field and checkbox, and two buttons. */
export function Dialog({ spec, onClose }: { spec: DialogSpec; onClose: () => void }) {
  const [value, setValue] = useState(spec.input?.value ?? "");
  const [checked, setChecked] = useState(spec.checkbox?.checked ?? false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);

  // Escape closes the dialog only. Listening in the capture phase keeps it
  // from also reaching window listeners such as the diff view's.
  const busyRef = useRef(busy);
  busyRef.current = busy;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      if (!busyRef.current) onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  useEffect(() => {
    if (inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    } else {
      confirmRef.current?.focus();
    }
  }, []);

  async function confirm() {
    if (busy || (spec.input && value.trim() === "")) return;
    setBusy(true);
    setError(null);
    try {
      const problem = await spec.onConfirm(value, checked);
      if (problem) setError(problem);
      else onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="dialog-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <form
        className="dialog"
        role="dialog"
        aria-label={spec.title}
        onSubmit={(e) => {
          e.preventDefault();
          void confirm();
        }}
      >
        <h2>{spec.title}</h2>
        {spec.message && <div className="dialog-message">{spec.message}</div>}
        {spec.input && (
          <input
            ref={inputRef}
            value={value}
            placeholder={spec.input.placeholder}
            onChange={(e) => setValue(e.target.value)}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            disabled={busy}
          />
        )}
        {spec.checkbox && (
          <label className="dialog-check">
            <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} disabled={busy} />
            {spec.checkbox.label}
          </label>
        )}
        {error && (
          <pre className="dialog-error" role="alert">
            {error}
          </pre>
        )}
        <div className="dialog-buttons">
          <button type="button" className="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            ref={confirmRef}
            type="submit"
            className={spec.danger ? "danger" : "primary"}
            disabled={busy || (spec.input !== undefined && value.trim() === "")}
          >
            {busy ? "Working…" : spec.confirmLabel}
          </button>
        </div>
      </form>
    </div>
  );
}
