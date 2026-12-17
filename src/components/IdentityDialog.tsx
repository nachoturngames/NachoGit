import { useEffect, useRef, useState } from "react";
import type { Identity } from "../types";
import { useModal } from "./useModal";

interface Props {
  identity: Identity;
  /** Saves them. Resolve with an error message to keep the dialog open and show it. */
  onSave: (name: string, email: string) => Promise<string | void>;
  onClose: () => void;
}

/** Asks who commits in this repository are made as. */
export function IdentityDialog({ identity, onSave, onClose }: Props) {
  const [name, setName] = useState(identity.ownName ?? "");
  const [email, setEmail] = useState(identity.ownEmail ?? "");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const backdropRef = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  useModal(backdropRef, formRef, busy, onClose);

  useEffect(() => nameRef.current?.focus(), []);

  async function confirm() {
    if (busy) return;
    formRef.current?.focus();
    setBusy(true);
    setError(null);
    try {
      const problem = await onSave(name.trim(), email.trim());
      if (problem) setError(problem);
      else onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  // What a field left empty falls back to, when that's known: not once the repository has its own.
  const usual = (own: string | null, now: string | null, otherwise: string) => (own ? otherwise : (now ?? otherwise));
  const field = { spellCheck: false, autoCapitalize: "off", autoCorrect: "off", disabled: busy };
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
        className="dialog clone-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Who commits here"
        aria-busy={busy}
        tabIndex={-1}
        onSubmit={(e) => {
          e.preventDefault();
          void confirm();
        }}
      >
        <h2>Who commits here</h2>
        <div className="dialog-message">
          The name and email on commits you make in this repository. Leave one empty to use the one you use everywhere
          else. Commits already made don't change.
        </div>
        <label className="dialog-field">
          <span>Name</span>
          <input
            ref={nameRef}
            value={name}
            placeholder={usual(identity.ownName, identity.name, "Your name")}
            onChange={(e) => setName(e.target.value)}
            {...field}
          />
        </label>
        <label className="dialog-field">
          <span>Email</span>
          <input
            value={email}
            placeholder={usual(identity.ownEmail, identity.email, "you@example.com")}
            onChange={(e) => setEmail(e.target.value)}
            {...field}
          />
        </label>
        {error && (
          <pre className="dialog-error" role="alert">
            {error}
          </pre>
        )}
        <div className="dialog-buttons">
          <button type="button" className="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={busy}>
            {busy ? "Saving…" : "Save"}
          </button>
        </div>
      </form>
    </div>
  );
}
