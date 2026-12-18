import { useCallback, useEffect, useRef, useState } from "react";
import { sparseFolders } from "../api";
import { folderLabel, hasPickedInside, isCovered, togglePicked } from "../lib/sparse";
import type { SparseInfo } from "../types";
import { useModal } from "./useModal";

interface Props {
  repoPath: string;
  /** What's checked out now; null when every file is. */
  current: SparseInfo | null;
  /** Checks out only these folders. Resolve with an error message to keep the dialog open and show it. */
  onSave: (folders: string[]) => Promise<string | void>;
  /** Checks every file out again. */
  onCheckOutAll: () => Promise<string | void>;
  onClose: () => void;
}

/** A folder's subfolders: still loading, couldn't be read, or loaded. */
type Children = "loading" | "failed" | string[];

/** Picks the folders a sparse checkout has. */
export function SparseDialog({ repoPath, current, onSave, onCheckOutAll, onClose }: Props) {
  const [picked, setPicked] = useState<Set<string>>(() => new Set(current?.cone ? current.folders : []));
  const [children, setChildren] = useState<Map<string, Children>>(() => new Map());
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const backdropRef = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLFormElement>(null);

  useModal(backdropRef, formRef, busy, onClose);
  // The folders aren't there yet, so the dialog itself takes the focus.
  useEffect(() => formRef.current?.focus(), []);

  const load = useCallback(
    (parent: string) => {
      setChildren((m) => new Map(m).set(parent, "loading"));
      sparseFolders(repoPath, parent).then(
        (list) => setChildren((m) => new Map(m).set(parent, list)),
        (e) => {
          // Not an empty folder: it can be asked again.
          setChildren((m) => new Map(m).set(parent, "failed"));
          setError(String(e));
        },
      );
    },
    [repoPath],
  );

  useEffect(() => load(""), [load]);

  function expand(folder: string) {
    const next = new Set(open);
    if (next.has(folder)) next.delete(folder);
    else {
      next.add(folder);
      const sub = children.get(folder);
      if (sub === undefined || sub === "failed") load(folder);
    }
    setOpen(next);
  }

  async function finish(action: () => Promise<string | void>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const problem = await action();
      if (problem) setError(problem);
      else onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  function rows(parent: string, depth: number): React.ReactNode {
    const list = children.get(parent);
    if (list === "loading") {
      return (
        <li className="sparse-note muted" style={{ paddingLeft: depth * 16 + 22 }}>
          Loading…
        </li>
      );
    }
    if (list === "failed") {
      return (
        <li className="sparse-note muted" style={{ paddingLeft: depth * 16 + 22 }}>
          Couldn't list the folders here.{" "}
          <button
            type="button"
            className="link"
            onClick={() => {
              setError(null);
              load(parent);
            }}
          >
            Try again
          </button>
        </li>
      );
    }
    if (!list) return null;
    if (list.length === 0 && depth === 0) {
      return <li className="sparse-note muted">No folders: every file is at the top.</li>;
    }
    return list.map((folder) => {
      const covered = isCovered(folder, picked);
      const inherited = covered && !picked.has(folder);
      const sub = children.get(folder);
      const leaf = Array.isArray(sub) && sub.length === 0;
      return (
        <li key={folder}>
          <div className="sparse-row" style={{ paddingLeft: depth * 16 }}>
            <button
              type="button"
              className="sparse-toggle"
              aria-label={`${open.has(folder) ? "Close" : "Open"} ${folder}`}
              aria-expanded={open.has(folder)}
              onClick={() => expand(folder)}
              disabled={leaf}
            >
              {leaf ? "" : open.has(folder) ? "▾" : "▸"}
            </button>
            <label title={inherited ? "In a folder you picked" : folder}>
              <input
                type="checkbox"
                checked={covered}
                disabled={inherited || busy}
                ref={(el) => {
                  if (el) el.indeterminate = !covered && hasPickedInside(folder, picked);
                }}
                onChange={() => setPicked((p) => togglePicked(p, folder))}
              />
              {folderLabel(folder)}
            </label>
          </div>
          {open.has(folder) && <ul>{rows(folder, depth + 1)}</ul>}
        </li>
      );
    });
  }

  const count = picked.size;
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
        className="dialog sparse-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Folders to check out"
        aria-busy={busy}
        tabIndex={-1}
        onSubmit={(e) => {
          e.preventDefault();
          void finish(() => onSave([...picked].sort()));
        }}
      >
        <h2>Folders to check out</h2>
        <div className="dialog-message">
          Only the folders you pick are in your files, with the files at the top of the repository. The rest stay in the
          history, and come back when you pick them.
        </div>
        {current && !current.cone && (
          <div className="dialog-message commit-warning" role="status">
            This checkout is set up with patterns, not folders. Saving here replaces them.
          </div>
        )}
        <ul className="sparse-tree" aria-label="Folders">
          {rows("", 0)}
        </ul>
        {error && (
          <pre className="dialog-error" role="alert">
            {error}
          </pre>
        )}
        <div className="dialog-buttons">
          {current && (
            <button
              type="button"
              className="secondary sparse-all"
              onClick={() => void finish(onCheckOutAll)}
              disabled={busy}
            >
              Check out everything
            </button>
          )}
          <button type="button" className="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={busy}>
            {busy
              ? "Checking out…"
              : count === 0
                ? "Only files at the top"
                : `Check out ${count} folder${count === 1 ? "" : "s"}`}
          </button>
        </div>
      </form>
    </div>
  );
}
