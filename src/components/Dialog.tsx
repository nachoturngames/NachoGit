import { useEffect, useRef, useState } from "react";

export interface DialogSpec {
  title: string;
  /** Text under the title. */
  message?: React.ReactNode;
  /** Shows a text field, prefilled with this value. It must be filled in unless `optional`. */
  input?: { value: string; placeholder?: string; optional?: boolean };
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
  const backdropRef = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLFormElement>(null);

  // Escape closes the dialog only. Listening in the capture phase keeps it
  // from also reaching window listeners such as the diff view's.
  const busyRef = useRef(busy);
  busyRef.current = busy;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Tab") {
        trapTab(e, formRef.current);
        return;
      }
      if (e.key !== "Escape") return;
      e.stopPropagation();
      if (!busyRef.current) onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  // While open, everything beside the dialog is inert: no focus, no clicks,
  // hidden from screen readers. Focus goes back where it was on close.
  useEffect(() => {
    const backdrop = backdropRef.current;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const others = [...(backdrop?.parentElement?.children ?? [])].filter(
      (el): el is HTMLElement => el !== backdrop && el instanceof HTMLElement && !el.inert,
    );
    for (const el of others) el.inert = true;
    return () => {
      for (const el of others) el.inert = false;
      if (opener?.isConnected) opener.focus();
    };
  }, []);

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
            disabled={busy || needsValue}
          >
            {busy ? "Working…" : spec.confirmLabel}
          </button>
        </div>
      </form>
    </div>
  );
}

/**
 * Keeps Tab and Shift+Tab cycling through the dialog's own controls. With
 * none enabled, as while it's busy, focus stays on the dialog itself.
 */
function trapTab(e: KeyboardEvent, root: HTMLElement | null) {
  if (!root) return;
  const items = [...root.querySelectorAll<HTMLElement>("input, button, textarea, select, [tabindex]")].filter(
    (el) => !el.hasAttribute("disabled") && el.tabIndex >= 0,
  );
  if (items.length === 0) {
    e.preventDefault();
    root.focus();
    return;
  }
  const first = items[0];
  const last = items[items.length - 1];
  const inside = root.contains(document.activeElement);
  if (e.shiftKey && (document.activeElement === first || !inside)) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && (document.activeElement === last || !inside)) {
    e.preventDefault();
    first.focus();
  }
}
