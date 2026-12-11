import { useState } from "react";
import { commit, commitDetails, stageAll, stageFiles, unstageAll, unstageFiles } from "../api";
import { changeCount } from "../lib/status";
import type { ChangeKind, DiffSource, DiffTarget, StatusEntry, WorkingStatus } from "../types";

interface Props {
  repoPath: string;
  headId: string | null;
  headBranch: string | null;
  status: WorkingStatus;
  /** The file open in the diff view, to highlight it. */
  openFile: DiffTarget | null;
  onOpenFile: (target: DiffTarget) => void;
  /** Called after staging changes, so status refreshes. */
  onChanged: () => Promise<void>;
  /** Called after a successful commit, so history reloads. */
  onCommitted: () => Promise<void>;
  /** Another git operation is running; nothing here can start. */
  gitBusy: boolean;
  /**
   * Runs a change under the app's git operation lock, held through the
   * refresh after it. Resolves with an error message, if any.
   */
  withLock: (label: string, change: () => Promise<string | void>) => Promise<string | void>;
  /** The commit message being written. Kept by the parent so it survives selecting other rows. */
  draft: CommitDraft;
  onDraftChange: (draft: CommitDraft) => void;
}

export interface CommitDraft {
  summary: string;
  description: string;
  amend: boolean;
  /** The HEAD message loaded for amending, to tell whether the user has edited it. */
  amendSource: string | null;
}

export const EMPTY_DRAFT: CommitDraft = { summary: "", description: "", amend: false, amendSource: null };

function draftMessage(d: CommitDraft): string {
  return [d.summary.trim(), d.description.trim()].filter(Boolean).join("\n\n");
}

/** Turns amend off. A prefilled message the user hasn't edited goes with it. */
export function withoutAmend(d: CommitDraft): CommitDraft {
  if (d.amendSource !== null && draftMessage(d) === d.amendSource.trim()) return EMPTY_DRAFT;
  return { ...d, amend: false, amendSource: null };
}

const LETTER: Record<ChangeKind, string> = {
  added: "A",
  modified: "M",
  deleted: "D",
  renamed: "R",
  copied: "C",
  typechange: "T",
  untracked: "U",
  conflicted: "!",
};

const SUMMARY_LIMIT = 72;

export function StagingPanel(props: Props) {
  const { repoPath, status } = props;
  const { summary, description, amend } = props.draft;
  const update = (change: Partial<CommitDraft>) => props.onDraftChange({ ...props.draft, ...change });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const total = changeCount(status);
  const message = draftMessage(props.draft);

  const locked = busy || props.gitBusy;

  async function run(
    action: () => Promise<void>,
    after: () => Promise<void> = props.onChanged,
    label = "Updating changes…",
  ) {
    setBusy(true);
    setError(null);
    try {
      const problem = await props.withLock(label, async () => {
        try {
          await action();
        } catch (e) {
          return String(e);
        }
        await after();
      });
      if (problem) setError(problem);
    } finally {
      setBusy(false);
    }
  }

  const filesOf = (e: StatusEntry) => (e.oldPath ? [e.oldPath, e.path] : [e.path]);

  function open(entry: StatusEntry, source: DiffSource) {
    props.onOpenFile({
      kind: "working",
      file: entry.path,
      oldFile: entry.oldPath,
      source: entry.status === "untracked" ? "untracked" : source,
    });
  }

  async function toggleAmend(on: boolean) {
    if (on && !summary && !description && props.headId) {
      try {
        const head = await commitDetails(repoPath, props.headId);
        const [first, ...rest] = head.message.split("\n");
        update({ amend: true, summary: first, description: rest.join("\n").trim(), amendSource: head.message });
      } catch (e) {
        update({ amend: true });
        setError(String(e));
      }
    } else if (!on) {
      props.onDraftChange(withoutAmend(props.draft));
    } else {
      update({ amend: on });
    }
  }

  function doCommit() {
    void run(
      () => commit(repoPath, message, amend, props.headId),
      async () => {
        props.onDraftChange(EMPTY_DRAFT);
        await props.onCommitted();
      },
      "Committing…",
    );
  }

  const canCommit = !locked && summary.trim() !== "" && (status.staged.length > 0 || amend) && status.conflicted.length === 0;
  const isOpen = (e: StatusEntry, source: DiffSource) =>
    props.openFile?.kind === "working" &&
    props.openFile.file === e.path &&
    (props.openFile.source === source || (source === "unstaged" && props.openFile.source === "untracked"));

  return (
    <aside className="details staging">
      <div className="staging-head">
        <h2 className="panel-title">Working changes</h2>
        <span className="muted">
          {total} file{total === 1 ? "" : "s"}
        </span>
      </div>

      {status.conflicted.length > 0 && (
        <FileSection title="Conflicts" count={status.conflicted.length}>
          {status.conflicted.map((e) => (
            <FileRow
              key={e.path}
              entry={e}
              active={isOpen(e, "unstaged")}
              onOpen={() => open(e, "unstaged")}
              action="Mark resolved"
              actionClass="stage-btn"
              onAction={() => run(() => stageFiles(repoPath, [e.path]))}
              disabled={locked}
            />
          ))}
        </FileSection>
      )}

      <FileSection
        title="Unstaged"
        count={status.unstaged.length}
        action={status.unstaged.length > 0 ? { label: "Stage all", onClick: () => run(() => stageAll(repoPath)) } : null}
        disabled={locked}
      >
        {status.unstaged.map((e) => (
          <FileRow
            key={e.path}
            entry={e}
            active={isOpen(e, "unstaged")}
            onOpen={() => open(e, "unstaged")}
            action="Stage"
            actionClass="stage-btn"
            onAction={() => run(() => stageFiles(repoPath, filesOf(e)))}
            disabled={locked}
          />
        ))}
      </FileSection>

      <FileSection
        title="Staged"
        count={status.staged.length}
        action={
          status.staged.length > 0 ? { label: "Unstage all", onClick: () => run(() => unstageAll(repoPath)) } : null
        }
        disabled={locked}
      >
        {status.staged.map((e) => (
          <FileRow
            key={e.path}
            entry={e}
            active={isOpen(e, "staged")}
            onOpen={() => open(e, "staged")}
            action="Unstage"
            actionClass="unstage-btn"
            onAction={() => run(() => unstageFiles(repoPath, filesOf(e)))}
            disabled={locked}
          />
        ))}
      </FileSection>

      <div className="commit-box">
        <label className="field-label" htmlFor="commit-summary">
          Commit message
        </label>
        <div className="summary-field">
          <input
            id="commit-summary"
            placeholder="Summary"
            value={summary}
            onChange={(e) => update({ summary: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && canCommit) doCommit();
            }}
            spellCheck
          />
          <span className={`char-count${summary.length > SUMMARY_LIMIT ? " over" : ""}`}>
            {SUMMARY_LIMIT - summary.length}
          </span>
        </div>
        <textarea
          aria-label="Description"
          placeholder="Description (optional)"
          rows={4}
          value={description}
          onChange={(e) => update({ description: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && canCommit) doCommit();
          }}
        />
        <label className="amend">
          <input
            type="checkbox"
            checked={amend}
            disabled={!props.headId || locked}
            onChange={(e) => void toggleAmend(e.target.checked)}
          />
          Amend previous commit
        </label>
        {error && <p className="commit-error">{error}</p>}
        {status.conflicted.length > 0 && <p className="muted">Resolve conflicts before committing.</p>}
        <button className="primary commit-btn" disabled={!canCommit} onClick={doCommit} title="⌘/Ctrl + Enter">
          {busy
            ? "Working…"
            : amend
              ? "Amend previous commit"
              : `Commit ${status.staged.length} file${status.staged.length === 1 ? "" : "s"}${props.headBranch ? ` to ${props.headBranch}` : ""}`}
        </button>
      </div>
    </aside>
  );
}

function FileSection(props: {
  title: string;
  count: number;
  action?: { label: string; onClick: () => void } | null;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <section className="file-section">
      <div className="file-section-head">
        <h2>
          {props.title} ({props.count})
        </h2>
        {props.action && (
          <button className="link" onClick={props.action.onClick} disabled={props.disabled}>
            {props.action.label}
          </button>
        )}
      </div>
      {props.count === 0 ? <p className="muted empty-list">None</p> : <ul className="file-list">{props.children}</ul>}
    </section>
  );
}

function FileRow(props: {
  entry: StatusEntry;
  active: boolean;
  onOpen: () => void;
  action: string;
  actionClass: string;
  onAction: () => void;
  disabled: boolean;
}) {
  const { entry } = props;
  const slash = entry.path.lastIndexOf("/");
  return (
    <li
      className={`file-row${props.active ? " active" : ""}`}
      onClick={props.onOpen}
      title={entry.oldPath ? `${entry.oldPath} → ${entry.path}` : entry.path}
    >
      <span className={`file-status ${entry.status}`}>{LETTER[entry.status]}</span>
      <span className="file-path">
        <span className="file-dir">{slash < 0 ? "" : entry.path.slice(0, slash + 1)}</span>
        {entry.path.slice(slash + 1)}
      </span>
      <button
        className={`row-action ${props.actionClass}`}
        disabled={props.disabled}
        onClick={(e) => {
          e.stopPropagation();
          props.onAction();
        }}
      >
        {props.action}
      </button>
    </li>
  );
}
