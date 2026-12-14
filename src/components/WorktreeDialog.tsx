import { useEffect, useRef, useState } from "react";
import { pickWorktreeFolder } from "../api";
import { joinPath } from "../lib/clone";
import { folderName, parentFolder, planBranch, suggestedFolder } from "../lib/worktree";
import type { NewWorktree, RepoSnapshot } from "../types";
import { useModal } from "./useModal";

/** Where the dialog starts: a branch to fill in, and a start point for a new branch. */
export interface WorktreeDialogInitial {
  branch?: string;
  /** The commit-ish a new branch starts at, and how to name it; HEAD when absent. */
  start?: { rev: string; label: string };
}

interface Props {
  repo: RepoSnapshot;
  initial: WorktreeDialogInitial;
  /** Makes the worktree. Resolve with an error message to keep the dialog open and show it. */
  onCreate: (job: NewWorktree) => Promise<string | void>;
  onClose: () => void;
}

/** Asks which branch to put in a new worktree, and where. */
export function WorktreeDialog({ repo, initial, onCreate, onClose }: Props) {
  const main = repo.worktrees.find((w) => w.main);
  // Next to the main checkout, as `git worktree add ../name` would put it.
  const [parent, setParent] = useState(() => parentFolder(main?.path ?? repo.path));
  const [branch, setBranch] = useState(initial.branch ?? "");
  // The folder name follows the branch until it's edited.
  const [name, setName] = useState<string | null>(null);
  const [open, setOpen] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const backdropRef = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const branchRef = useRef<HTMLInputElement>(null);

  useModal(backdropRef, formRef, busy, onClose);

  useEffect(() => {
    branchRef.current?.focus();
    branchRef.current?.select();
  }, []);

  const repoName = folderName(main?.path ?? repo.path).replace(/\.git$/, "");
  const folder = (name ?? suggestedFolder(repoName, branch)).trim();
  const plan = planBranch(repo.refs, repo.worktrees, branch);
  const ready = folder !== "" && (plan.kind === "new" || plan.kind === "existing");
  const startLabel = initial.start?.label ?? repo.headBranch ?? "HEAD";
  const locals = repo.refs.filter((r) => r.kind === "local" && !repo.worktrees.some((w) => w.branch === r.short));

  async function browse() {
    const picked = await pickWorktreeFolder(parent);
    if (picked) setParent(picked);
  }

  async function confirm() {
    if (busy || !ready) return;
    formRef.current?.focus();
    setBusy(true);
    setError(null);
    try {
      const create = plan.kind === "new";
      const problem = await onCreate({
        parent,
        name: folder,
        branch: branch.trim(),
        create,
        start: create ? (initial.start?.rev ?? null) : null,
        open,
      });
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
        aria-label="New worktree"
        aria-busy={busy}
        tabIndex={-1}
        onSubmit={(e) => {
          e.preventDefault();
          void confirm();
        }}
      >
        <h2>New worktree</h2>
        <div className="dialog-message">A second checkout of this repository in its own folder, on its own branch.</div>
        <label className="dialog-field">
          <span>Branch</span>
          <input
            ref={branchRef}
            value={branch}
            placeholder="New or existing branch"
            list="worktree-branches"
            onChange={(e) => setBranch(e.target.value)}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            disabled={busy}
          />
          <datalist id="worktree-branches">
            {locals.map((r) => (
              <option key={r.name} value={r.short} />
            ))}
          </datalist>
        </label>
        <div className="dialog-message muted" aria-live="polite">
          {plan.kind === "new" ? (
            <>
              Creates branch <code>{branch.trim()}</code> at <code>{startLabel}</code>
            </>
          ) : plan.kind === "existing" ? (
            <>
              Checks out the existing branch <code>{branch.trim()}</code>
            </>
          ) : plan.kind === "taken" ? (
            <>
              <code>{branch.trim()}</code> is already checked out in <code>{plan.where.path}</code>, and git won't check
              a branch out twice
            </>
          ) : (
            <>
              Type a name for a new branch, or pick a branch that isn't checked out. A new one starts at{" "}
              <code>{startLabel}</code>.
            </>
          )}
        </div>
        <div className="dialog-field">
          <span id="worktree-parent-label">Create in</span>
          <div className="dialog-row">
            <code className="clone-parent" aria-labelledby="worktree-parent-label" title={parent}>
              {parent}
            </code>
            <button type="button" className="secondary" onClick={() => void browse()} disabled={busy}>
              Browse…
            </button>
          </div>
        </div>
        <label className="dialog-field">
          <span>Folder name</span>
          <input
            value={name ?? folder}
            onChange={(e) => setName(e.target.value)}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            disabled={busy}
          />
        </label>
        <label className="dialog-check">
          <input type="checkbox" checked={open} onChange={(e) => setOpen(e.target.checked)} disabled={busy} />
          Open it in a new tab
        </label>
        {ready && (
          <div className="dialog-message muted">
            Creates <code>{joinPath(parent, folder)}</code>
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
            {busy ? "Creating…" : "Create"}
          </button>
        </div>
      </form>
    </div>
  );
}
