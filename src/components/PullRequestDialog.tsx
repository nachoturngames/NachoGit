import { useEffect, useRef, useState } from "react";
import { PULL_WORDS } from "../lib/pulls";
import type { NewPull, PullDraft } from "../types";
import { useModal } from "./useModal";

interface Props {
  draft: PullDraft;
  /** Pushes the branch if it has to be, then makes it. Resolve with an error message to keep the dialog open and show it. */
  onCreate: (pull: NewPull) => Promise<string | void>;
  /** Opens the page to make it on instead. */
  onBrowser: (base: string) => void;
  onClose: () => void;
}

/** Asks for what a new pull request, or merge request, needs: a title, a description and where it goes. */
export function PullRequestDialog({ draft, onCreate, onBrowser, onClose }: Props) {
  const words = PULL_WORDS[draft.kind];
  const [title, setTitle] = useState(draft.title);
  const [body, setBody] = useState(draft.body);
  const [base, setBase] = useState(draft.base);
  const [asDraft, setAsDraft] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const backdropRef = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);

  useModal(backdropRef, formRef, busy, onClose);
  useEffect(() => {
    titleRef.current?.focus();
    titleRef.current?.select();
  }, []);

  const known = draft.bases.includes(base.trim());
  const ready = title.trim() !== "" && known && base.trim() !== draft.branch;
  const edited = title !== draft.title || body !== draft.body;

  async function confirm() {
    if (busy || !ready) return;
    formRef.current?.focus();
    setBusy(true);
    setError(null);
    try {
      const problem = await onCreate({ title: title.trim(), body, base: base.trim(), draft: asDraft });
      if (problem) setError(problem);
      else onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  const { push } = draft;
  return (
    <div
      ref={backdropRef}
      className="dialog-backdrop"
      onMouseDown={(e) => {
        // A stray click shouldn't lose what's been written.
        if (e.target === e.currentTarget && !busy && !edited) onClose();
      }}
    >
      <form
        ref={formRef}
        className="dialog pull-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="pull-title"
        aria-busy={busy}
        tabIndex={-1}
        onSubmit={(e) => {
          e.preventDefault();
          void confirm();
        }}
      >
        <h2 id="pull-title">Create {words.one}</h2>
        <div className="pull-route">
          <div className="dialog-field">
            <span id="pull-from">From</span>
            <code aria-labelledby="pull-from" title={draft.branch}>
              {draft.branch}
            </code>
          </div>
          <span className="pull-arrow" aria-hidden="true">
            →
          </span>
          <label className="dialog-field">
            <span>Into</span>
            <input
              value={base}
              list="pull-bases"
              onChange={(e) => setBase(e.target.value)}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              disabled={busy}
            />
            <datalist id="pull-bases">
              {draft.bases.map((name) => (
                <option key={name} value={name} />
              ))}
            </datalist>
          </label>
        </div>
        <div className="dialog-message muted pull-where" aria-live="polite">
          {base.trim() !== "" && !known ? (
            <>
              {draft.project} has no branch named <code>{base.trim()}</code>
            </>
          ) : (
            <>In {draft.project}</>
          )}
        </div>
        <label className="dialog-field">
          <span>Title</span>
          <input ref={titleRef} value={title} onChange={(e) => setTitle(e.target.value)} disabled={busy} />
        </label>
        <label className="dialog-field">
          <span>Description</span>
          <textarea
            value={body}
            rows={8}
            placeholder="What it changes and why. Markdown works."
            onChange={(e) => setBody(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void confirm();
              }
            }}
            disabled={busy}
          />
        </label>
        <label className="dialog-check">
          <input type="checkbox" checked={asDraft} onChange={(e) => setAsDraft(e.target.checked)} disabled={busy} />
          Create it as a draft
        </label>
        {push && (
          <div className="dialog-message">
            {push.isNew ? (
              <>
                <code>{draft.branch}</code> isn't on <code>{push.remote}</code> yet, so it's pushed there first.
              </>
            ) : (
              <>
                {push.commits} {push.commits === 1 ? "commit isn't" : "commits aren't"} on <code>{push.remote}</code>{" "}
                yet, so {push.commits === 1 ? "it's" : "they're"} pushed first.
              </>
            )}
          </div>
        )}
        {error && (
          <pre className="dialog-error" role="alert">
            {error}
          </pre>
        )}
        <div className="dialog-buttons">
          <button type="button" className="link pull-browser" onClick={() => onBrowser(base.trim())} disabled={busy}>
            Write it on {words.site} instead
          </button>
          <button type="button" className="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={busy || !ready}>
            {busy ? (push ? "Pushing and creating…" : "Creating…") : push ? "Push and create" : "Create"}
          </button>
        </div>
      </form>
    </div>
  );
}
