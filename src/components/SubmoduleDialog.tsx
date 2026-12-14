import { useEffect, useRef, useState } from "react";
import { repoNameFromUrl } from "../lib/clone";
import { useModal } from "./useModal";

interface Props {
  /** Clones and stages the submodule. Resolve with an error message to keep the dialog open and show it. */
  onAdd: (url: string, folder: string) => Promise<string | void>;
  onClose: () => void;
}

/** Asks for a repository URL and the folder to add it in as a submodule. */
export function SubmoduleDialog({ onAdd, onClose }: Props) {
  const [url, setUrl] = useState("");
  // The folder follows the URL until it's edited.
  const [folder, setFolder] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const backdropRef = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const urlRef = useRef<HTMLInputElement>(null);

  useModal(backdropRef, formRef, busy, onClose);

  useEffect(() => urlRef.current?.focus(), []);

  const path = (folder ?? repoNameFromUrl(url)).trim();
  const ready = url.trim() !== "" && path !== "";

  async function confirm() {
    if (busy || !ready) return;
    formRef.current?.focus();
    setBusy(true);
    setError(null);
    try {
      const problem = await onAdd(url.trim(), path);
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
        aria-label="Add submodule"
        aria-busy={busy}
        tabIndex={-1}
        onSubmit={(e) => {
          e.preventDefault();
          void confirm();
        }}
      >
        <h2>Add submodule</h2>
        <div className="dialog-message">
          Clones another repository into a folder here. It's staged with <code>.gitmodules</code>, ready to commit.
        </div>
        <label className="dialog-field">
          <span>Repository URL</span>
          <input
            ref={urlRef}
            value={url}
            placeholder="https://github.com/owner/library.git"
            onChange={(e) => setUrl(e.target.value)}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            disabled={busy}
          />
        </label>
        <label className="dialog-field">
          <span>Folder in this repository</span>
          <input
            value={folder ?? path}
            placeholder="libs/library"
            onChange={(e) => setFolder(e.target.value)}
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
            {busy ? "Cloning…" : "Add"}
          </button>
        </div>
      </form>
    </div>
  );
}
