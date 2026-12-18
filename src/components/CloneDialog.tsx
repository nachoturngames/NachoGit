import { useEffect, useRef, useState } from "react";
import { checkCloneTarget, homeFolder, pickCloneFolder } from "../api";
import { joinPath, lastCloneFolder, rememberCloneFolder, repoNameFromUrl } from "../lib/clone";
import type { CloneAmount, CloneJob } from "../types";
import { useModal } from "./useModal";

interface Props {
  /** Values to start from, such as a failed clone's to try again. */
  initial?: Partial<CloneJob>;
  /** Called with a destination that was free when checked. */
  onClone: (job: CloneJob) => void;
  onClose: () => void;
}

const AMOUNT_NOTES: Record<Exclude<CloneAmount, "everything">, string> = {
  filesWhenNeeded:
    "Faster for a large repository. Looking at an old change fetches its files, so that takes a connection.",
  latest: "The fastest. Gets the last 50 commits of each branch; you can get the rest later from the status bar.",
  someFolders:
    "For a repository too big to check out whole. Gets the files at the top; then you choose the folders you want.",
};

/** Asks what to clone and where. The clone itself runs in a tab, not here. */
export function CloneDialog({ initial = {}, onClone, onClose }: Props) {
  const [url, setUrl] = useState(initial.url ?? "");
  const [parent, setParent] = useState<string | null>(initial.parent ?? lastCloneFolder());
  // The folder name follows the URL until it's edited.
  const [name, setName] = useState<string | null>(initial.name ?? null);
  const [amount, setAmount] = useState<CloneAmount>(initial.amount ?? "everything");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const backdropRef = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const urlRef = useRef<HTMLInputElement>(null);

  useModal(backdropRef, formRef, busy, onClose);

  useEffect(() => {
    urlRef.current?.focus();
    urlRef.current?.select();
  }, []);

  useEffect(() => {
    if (parent !== null) return;
    let current = true;
    void homeFolder().then((home) => current && setParent((p) => p ?? home));
    return () => {
      current = false;
    };
  }, [parent]);

  const folderName = (name ?? repoNameFromUrl(url)).trim();
  const ready = url.trim() !== "" && parent !== null && folderName !== "";

  async function browse() {
    const picked = await pickCloneFolder(parent);
    if (picked) setParent(picked);
  }

  async function confirm() {
    if (busy || !ready || parent === null) return;
    setBusy(true);
    setError(null);
    try {
      await checkCloneTarget(parent, folderName);
    } catch (e) {
      setError(String(e));
      return;
    } finally {
      setBusy(false);
    }
    rememberCloneFolder(parent);
    onClose();
    onClone({ url: url.trim(), parent, name: folderName, amount });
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
        aria-label="Clone a repository"
        aria-busy={busy}
        tabIndex={-1}
        onSubmit={(e) => {
          e.preventDefault();
          void confirm();
        }}
      >
        <h2>Clone a repository</h2>
        <label className="dialog-field">
          <span>Repository URL</span>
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
        <div className="dialog-field">
          <span id="clone-parent-label">Clone into</span>
          <div className="dialog-row">
            <code className="clone-parent" aria-labelledby="clone-parent-label" title={parent ?? undefined}>
              {parent ?? "…"}
            </code>
            <button type="button" className="secondary" onClick={() => void browse()} disabled={busy}>
              Browse…
            </button>
          </div>
        </div>
        <label className="dialog-field">
          <span>Folder name</span>
          <input
            value={name ?? folderName}
            onChange={(e) => setName(e.target.value)}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            disabled={busy}
          />
        </label>
        <label className="dialog-field">
          <span>What to get</span>
          <select value={amount} onChange={(e) => setAmount(e.target.value as CloneAmount)} disabled={busy}>
            <option value="everything">The whole history</option>
            <option value="filesWhenNeeded">Every commit, older files only when needed</option>
            <option value="latest">Only the latest commits</option>
            <option value="someFolders">Every commit, only some folders</option>
          </select>
        </label>
        {amount !== "everything" && <div className="dialog-message muted">{AMOUNT_NOTES[amount]}</div>}
        {ready && parent !== null && (
          <div className="dialog-message muted">
            Creates <code>{joinPath(parent, folderName)}</code>
          </div>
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
          <button type="submit" className="primary" disabled={busy || !ready}>
            {busy ? "Checking…" : "Clone"}
          </button>
        </div>
      </form>
    </div>
  );
}
