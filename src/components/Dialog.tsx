import { useEffect, useId, useRef, useState } from "react";
import { useModal } from "./useModal";

export interface DialogSpec {
  title: string;
  /** Text under the title. */
  message?: React.ReactNode;
  /** Shows a text field, prefilled with this value. It must be filled in unless `optional`. */
  input?: {
    value: string;
    placeholder?: string;
    optional?: boolean;
    /** Offered while typing; anything else can be typed too. */
    suggestions?: string[];
  };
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
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLFormElement>(null);

  useModal(backdropRef, formRef, busy, onClose);

  useEffect(() => {
    if (inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    } else {
      confirmRef.current?.focus();
    }
  }, []);

  // While busy every control is disabled, so the dialog itself holds focus;
  // when the work ends with an error, focus goes back to a control.
  useEffect(() => {
    if (busy || document.activeElement !== formRef.current) return;
    (inputRef.current ?? confirmRef.current)?.focus();
  }, [busy]);

  const needsValue = spec.input !== undefined && !spec.input.optional && value.trim() === "";

  async function confirm() {
    if (busy || needsValue) return;
    formRef.current?.focus();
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
      ref={backdropRef}
      className="dialog-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <form
        ref={formRef}
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-label={spec.title}
        aria-busy={busy}
        tabIndex={-1}
        onSubmit={(e) => {
          e.preventDefault();
          void confirm();
        }}
      >
        <h2>{spec.title}</h2>
        {spec.message && <div className="dialog-message">{spec.message}</div>}
        {spec.input && (
          <input
            list={spec.input.suggestions && listId}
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
        {spec.input?.suggestions && (
          <datalist id={listId}>
            {spec.input.suggestions.map((s) => (
              <option key={s} value={s} />
            ))}
          </datalist>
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
            disabled={busy || needsValue}
          >
            {busy ? "Working…" : spec.confirmLabel}
          </button>
        </div>
      </form>
    </div>
  );
}
