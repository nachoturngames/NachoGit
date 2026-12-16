import { useEffect, useRef, useState } from "react";
import { useModal } from "./useModal";

interface Props {
  /** The name to start with. */
  initialName: string;
  /** Adds the remote. Resolve with an error message to keep the dialog open and show it. */
  onAdd: (name: string, url: string) => Promise<string | void>;
  onClose: () => void;
}

/** Asks for the name and URL of a remote to add. */
export function RemoteDialog({ initialName, onAdd, onClose }: Props) {
  const [name, setName] = useState(initialName);
  const [url, setUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const backdropRef = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const urlRef = useRef<HTMLInputElement>(null);

  useModal(backdropRef, formRef, busy, onClose);

  useEffect(() => (nameRef.current?.value ? urlRef : nameRef).current?.focus(), []);

  const ready = name.trim() !== "" && url.trim() !== "";

  async function confirm() {
    if (busy || !ready) return;
    formRef.current?.focus();
    setBusy(true);
    setError(null);
    try {
      const problem = await onAdd(name.trim(), url.trim());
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
        className="dialog clone-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Add remote"
        aria-busy={busy}
        tabIndex={-1}
        onSubmit={(e) => {
          e.preventDefault();
          void confirm();
        }}
      >
        <h2>Add remote</h2>
        <label className="dialog-field">
          <span>Name</span>
          <input
            ref={nameRef}
            value={name}
            placeholder="upstream"
            onChange={(e) => setName(e.target.value)}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            disabled={busy}
          />
        </label>
        <label className="dialog-field">
          <span>URL</span>
          <input
            ref={urlRef}
            value={url}
            placeholder="https://github.com/owner/project.git"
            onChange={(e) => setUrl(e.target.value)}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            disabled={busy}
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
          <button type="submit" className="primary" disabled={busy || !ready}>
            {busy ? "Adding…" : "Add and fetch"}
          </button>
        </div>
      </form>
    </div>
  );
}
