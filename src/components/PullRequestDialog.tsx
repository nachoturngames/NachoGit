import { useEffect, useRef, useState } from "react";
import { PULL_WORDS } from "../lib/pulls";
import type { NewPull, PullDraft } from "../types";
import { useModal } from "./useModal";

interface Props {
  draft: PullDraft;
  /** Pushes the branch if it has to be, then makes it. Resolve with an error message to keep the dialog open and show it. */
  onCreate: (pull: NewPull) => Promise<string | void>;
  /** Pushes the branch if it has to be, then opens the page to make it on instead. */
  onBrowser: (target: string, base: string) => Promise<string | void>;
  onClose: () => void;
}

/** Asks for what a new pull request, or merge request, needs: a title, a description and where it goes. */
export function PullRequestDialog({ draft, onCreate, onBrowser, onClose }: Props) {
  const words = PULL_WORDS[draft.kind];
  const [title, setTitle] = useState(draft.title);
  const [body, setBody] = useState(draft.body);
  const [project, setProject] = useState(draft.targets[0].project);
  const target = draft.targets.find((t) => t.project === project) ?? draft.targets[0];
  const [base, setBase] = useState(target.base);
  const [asDraft, setAsDraft] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const backdropRef = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);

  useModal(backdropRef, formRef, busy, onClose);
  useEffect(() => {
    // There's no title to write when the rest is done in the browser.
    (titleRef.current ?? formRef.current)?.focus();
    titleRef.current?.select();
  }, []);

  const same = target.from !== null && base.trim() === target.from;
  const placed = base.trim() !== "" && !same;
  const ready = placed && (target.browserOnly || title.trim() !== "");
  const edited =
    title !== draft.title ||
    body !== draft.body ||
    project !== draft.targets[0].project ||
    base !== target.base ||
    asDraft;

  const inBrowser = () => onBrowser(target.project, base.trim());
  const create = () =>
    onCreate({ target: target.project, title: title.trim(), body, base: base.trim(), draft: asDraft });

  async function run(act: () => Promise<string | void>) {
    if (busy) return;
    formRef.current?.focus();
    setBusy(true);
    setError(null);
    try {
      const problem = await act();
      if (problem) setError(problem);
      else onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  function confirm() {
    if (ready) void run(target.browserOnly ? inBrowser : create);
  }

  const { push } = draft;
  const go = target.browserOnly ? `open ${words.site}` : "create";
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
          confirm();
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
              {target.bases.map((name) => (
                <option key={name} value={name} />
              ))}
            </datalist>
          </label>
        </div>
        {draft.targets.length > 1 ? (
          <label className="dialog-field">
            <span>In</span>
            <select
              value={target.project}
              disabled={busy}
              onChange={(e) => {
                const next = draft.targets.find((t) => t.project === e.target.value) ?? target;
                setProject(next.project);
                setBase(next.base);
              }}
            >
              {draft.targets.map((t) => (
                <option key={t.project}>{t.project}</option>
              ))}
            </select>
          </label>
        ) : (
          <div className="dialog-message muted pull-where">In {target.project}</div>
        )}
        {same && (
          <div className="dialog-message" role="status">
            Pick another branch for it to go into.
          </div>
        )}
        {target.browserOnly ? (
          <div className="dialog-message">
            {words.site} only lets {words.one}s from a fork be written in the browser.
          </div>
        ) : (
          <>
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
                    confirm();
                  }
                }}
                disabled={busy}
              />
            </label>
            <label className="dialog-check">
              <input type="checkbox" checked={asDraft} onChange={(e) => setAsDraft(e.target.checked)} disabled={busy} />
              Create it as a draft
            </label>
          </>
        )}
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
          {!target.browserOnly && (
            <button
              type="button"
              className="link pull-browser"
              onClick={() => void run(inBrowser)}
              disabled={busy || !placed}
            >
              Write it on {words.site} instead
            </button>
          )}
          <button type="button" className="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={busy || !ready}>
            {busy ? "Working…" : push ? `Push and ${go}` : go[0].toUpperCase() + go.slice(1)}
          </button>
        </div>
      </form>
    </div>
  );
}
