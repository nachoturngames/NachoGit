import { Fragment, useEffect, useMemo, useState } from "react";
import {
  commit,
  commitDetails,
  commitTemplate,
  discardFiles,
  stageAll,
  stageFiles,
  unstageAll,
  unstageFiles,
} from "../api";
import { COMMIT_TYPES, typeOf, withType } from "../lib/conventional";
import { closesLine, mentionsIssue } from "../lib/issues";
import { discardPrompt } from "../lib/discard";
import {
  draftMessage,
  EMPTY_DRAFT,
  fromTemplate,
  isUntouchedTemplate,
  withoutAmend,
  type CommitDraft,
} from "../lib/draft";
import { MOD } from "../lib/platform";
import { metaWarning, stageCompanionsLabel } from "../lib/unity";
import { changeCount } from "../lib/status";
import type {
  ChangeKind,
  CommitTemplate,
  DiffSource,
  Issue,
  DiffTarget,
  FileLock,
  Identity,
  MissingMeta,
  StatusEntry,
  UndoStep,
  WorkingStatus,
} from "../types";
import { holder, otherHolder } from "../lockActions";
import { Icon } from "./Icon";
import type { DialogSpec } from "./Dialog";

interface Props {
  repoPath: string;
  headId: string | null;
  headBranch: string | null;
  status: WorkingStatus;
  /** The file open in the diff view, to highlight it. */
  openFile: DiffTarget | null;
  onOpenFile: (target: DiffTarget) => void;
  /** Right-click on a file. */
  onFileMenu?: (e: React.MouseEvent, entry: StatusEntry) => void;
  /** Called after staging changes, so status refreshes. */
  onChanged: () => Promise<void>;
  /** Called after a successful commit with how to undo it, so history reloads. */
  onCommitted: (step: UndoStep | null) => Promise<void>;
  /** Another git operation is running; nothing here can start. */
  gitBusy: boolean;
  /**
   * Runs a change under the app's git operation lock, held through the
   * refresh after it. Resolves with an error message, if any.
   */
  withLock: (label: string, change: () => Promise<string | void>) => Promise<string | void>;
  /** Opens a confirmation dialog. */
  onConfirm: (spec: DialogSpec) => void;
  /** Called with the paths whose unstaged changes were just discarded. */
  onDiscarded: (files: string[]) => void;
  /** The commit message being written. Kept by the parent so it survives selecting other rows. */
  draft: CommitDraft;
  onDraftChange: (draft: CommitDraft) => void;
  /** What's staged in a Unity project without its `.meta`. */
  missingMetas?: MissingMeta[];
  /** Files locked with Git LFS. */
  locks?: FileLock[];
  /** Who the commit is made as, once that's known. */
  identity?: Identity | null;
  /** Asks who commits here are made as. */
  onIdentity?: () => void;
  /** The branch's commits follow Conventional Commits, so offer their types. */
  conventional?: boolean;
  /** The open issue the checked-out branch is named after, to offer closing it. */
  issue?: Issue | null;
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
  // Once the user has written, a template that comes later doesn't replace it, not even when they cleared it.
  const update = (change: Partial<CommitDraft>) =>
    props.onDraftChange({ ...props.draft, ...(props.draft.template === undefined && { template: "" }), ...change });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [template, setTemplate] = useState<CommitTemplate | null>(null);

  useEffect(() => {
    let current = true;
    commitTemplate(repoPath).then(
      (t) => current && setTemplate(t),
      // A template that can't be read is git's to complain about at commit time.
      () => current && setTemplate(null),
    );
    return () => {
      current = false;
    };
  }, [repoPath]);

  // A new message starts from the template, once: clearing it leaves it clear.
  const { draft, onDraftChange } = props;
  useEffect(() => {
    const fresh = draft.template === undefined && !draft.summary && !draft.description && !draft.amend;
    if (fresh && template?.text) onDraftChange(fromTemplate(template.text));
  }, [draft, template, onDraftChange]);

  const lockOf = useMemo(() => new Map((props.locks ?? []).map((l) => [l.path, l])), [props.locks]);
  // Their change can't be pushed while someone else has the lock.
  const taken = [...new Set([...status.staged, ...status.unstaged].map((e) => e.path))].flatMap((path) => {
    const lock = lockOf.get(path);
    return lock && !lock.ours ? [lock] : [];
  });

  const missingMetas = props.missingMetas ?? [];
  const unstagedPaths = new Set(missingMetas.length > 0 ? status.unstaged.map((e) => e.path) : []);
  const metasToStage = missingMetas.map((m) => m.meta).filter((meta) => unstagedPaths.has(meta));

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

  function confirmDiscard(entries: StatusEntry[]) {
    const files = entries.map((e) => e.path);
    props.onConfirm({
      ...discardPrompt(entries),
      danger: true,
      onConfirm: () =>
        props.withLock("Discarding changes…", async () => {
          try {
            await discardFiles(repoPath, files);
          } catch (e) {
            // Some files may have been put back before git failed on another.
            props.onDiscarded(files);
            await props.onChanged();
            return String(e);
          }
          props.onDiscarded(files);
          await props.onChanged();
        }),
    });
  }

  function open(entry: StatusEntry, source: DiffSource) {
    props.onOpenFile({
      kind: "working",
      file: entry.path,
      oldFile: entry.oldPath,
      source: entry.status === "untracked" ? "untracked" : source,
      status: entry.status,
    });
  }

  async function toggleAmend(on: boolean) {
    // The new-message template isn't the user's: amending starts from the previous message instead.
    const empty = (!summary && !description) || isUntouchedTemplate(props.draft);
    if (on && empty && props.headId) {
      try {
        const head = await commitDetails(repoPath, props.headId);
        const [first, ...rest] = head.message.split("\n");
        update({
          amend: true,
          summary: first,
          description: rest.join("\n").trim(),
          amendSource: head.message,
          template: "",
        });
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
    let step: UndoStep | null = null;
    void run(
      async () => {
        step = await commit(repoPath, message, amend, props.headId);
      },
      async () => {
        props.onDraftChange(EMPTY_DRAFT);
        await props.onCommitted(step);
      },
      "Committing…",
    );
  }

  const canCommit =
    !locked &&
    summary.trim() !== "" &&
    !isUntouchedTemplate(props.draft) &&
    (status.staged.length > 0 || amend) &&
    status.conflicted.length === 0;
  // A type the list doesn't have stays shown as it is.
  const type = typeOf(summary);
  const types: readonly string[] =
    !type || (COMMIT_TYPES as readonly string[]).includes(type) ? COMMIT_TYPES : [...COMMIT_TYPES, type];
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
        <FileSection
          title="Conflicts"
          items={status.conflicted}
          row={(e) => (
            <FileRow
              entry={e}
              lock={lockOf.get(e.path)}
              onMenu={props.onFileMenu}
              active={isOpen(e, "unstaged")}
              onOpen={() => open(e, "unstaged")}
              action="Mark resolved"
              actionClass="stage-btn"
              onAction={() => run(() => stageFiles(repoPath, [e.path]))}
              disabled={locked}
            />
          )}
        />
      )}

      <FileSection
        title="Unstaged"
        items={status.unstaged}
        actions={
          status.unstaged.length > 0
            ? [
                { label: "Discard all", onClick: () => confirmDiscard(status.unstaged) },
                { label: "Stage all", onClick: () => run(() => stageAll(repoPath)) },
              ]
            : []
        }
        disabled={locked}
        row={(e) => (
          <FileRow
            entry={e}
            lock={lockOf.get(e.path)}
            onMenu={props.onFileMenu}
            active={isOpen(e, "unstaged")}
            onOpen={() => open(e, "unstaged")}
            action="Stage"
            actionClass="stage-btn"
            onAction={() => run(() => stageFiles(repoPath, filesOf(e)))}
            onDiscard={() => confirmDiscard([e])}
            disabled={locked}
          />
        )}
      />

      <FileSection
        title="Staged"
        items={status.staged}
        actions={
          status.staged.length > 0 ? [{ label: "Unstage all", onClick: () => run(() => unstageAll(repoPath)) }] : []
        }
        disabled={locked}
        row={(e) => (
          <FileRow
            entry={e}
            lock={lockOf.get(e.path)}
            onMenu={props.onFileMenu}
            active={isOpen(e, "staged")}
            onOpen={() => open(e, "staged")}
            action="Unstage"
            actionClass="unstage-btn"
            onAction={() => run(() => unstageFiles(repoPath, filesOf(e)))}
            disabled={locked}
          />
        )}
      />

      <div className="commit-box">
        <div className="commit-label-row">
          <label className="field-label" htmlFor="commit-summary">
            Commit message
          </label>
          {props.conventional && (
            <select
              className="commit-type"
              aria-label="Commit type"
              title="Conventional Commits type"
              value={typeOf(summary)}
              onChange={(e) => update({ summary: withType(summary, e.target.value) })}
            >
              <option value="">No type</option>
              {types.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          )}
        </div>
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
          placeholder={template?.hints || "Description (optional)"}
          rows={4}
          value={description}
          onChange={(e) => update({ description: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && canCommit) doCommit();
          }}
        />
        {props.issue && !mentionsIssue(message, props.issue) && (
          <button
            type="button"
            className="link commit-issue"
            title={`#${props.issue.number} ${props.issue.title}`}
            onClick={() => {
              const line = closesLine(props.issue!);
              update({ description: description.trim() ? `${description.trimEnd()}\n\n${line}` : line });
            }}
          >
            Add “{closesLine(props.issue)}”
          </button>
        )}
        <label className="amend">
          <input
            type="checkbox"
            checked={amend}
            disabled={!props.headId || locked}
            onChange={(e) => void toggleAmend(e.target.checked)}
          />
          Amend previous commit
        </label>
        {missingMetas.length > 0 && (
          <div className="commit-warning" role="status">
            <span title={missingMetas.map((m) => m.meta).join("\n")}>{metaWarning(missingMetas)}</span>{" "}
            {metasToStage.length > 0 && (
              <button
                type="button"
                className="link"
                disabled={locked}
                onClick={() => run(() => stageFiles(repoPath, metasToStage))}
              >
                {stageCompanionsLabel(metasToStage, missingMetas)}
              </button>
            )}
          </div>
        )}
        {taken.length > 0 && (
          <p className="commit-warning" role="status">
            {taken.length === 1
              ? `${otherHolder(taken[0])} has locked ${taken[0].path.slice(taken[0].path.lastIndexOf("/") + 1)}`
              : `Others have locked ${taken.length} of these files`}
            . Talk to them first: you can't push your change to a file someone else has locked.
          </p>
        )}
        {props.identity && (
          <div className="commit-identity muted">
            {props.identity.name && props.identity.email ? (
              <span title={`${props.identity.name} <${props.identity.email}>`}>
                {amend ? "Keeps its author, committed as" : "As"} {props.identity.name} &lt;{props.identity.email}&gt;
              </span>
            ) : (
              <span>Git doesn't have your name and email yet.</span>
            )}
            <button type="button" className="link" onClick={props.onIdentity}>
              {props.identity.name && props.identity.email ? "Change…" : "Set…"}
            </button>
          </div>
        )}
        {error && <p className="commit-error">{error}</p>}
        {status.conflicted.length > 0 && <p className="muted">Resolve conflicts before committing.</p>}
        <button className="primary commit-btn" disabled={!canCommit} onClick={doCommit} title={`Commit (${MOD}↵)`}>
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

/** Rows a file list shows before asking; more makes every keystroke in the commit message slow. */
export const ROWS_PER_PAGE = 500;

function FileSection(props: {
  title: string;
  items: StatusEntry[];
  row: (entry: StatusEntry) => React.ReactNode;
  actions?: { label: string; onClick: () => void }[];
  disabled?: boolean;
}) {
  const [shown, setShown] = useState(ROWS_PER_PAGE);
  const count = props.items.length;
  const hidden = count - shown;
  return (
    <section className="file-section">
      <div className="file-section-head">
        <h2>
          {props.title} ({count})
        </h2>
        {props.actions && props.actions.length > 0 && (
          <span className="file-section-actions">
            {props.actions.map((a) => (
              <button key={a.label} className="link" onClick={a.onClick} disabled={props.disabled}>
                {a.label}
              </button>
            ))}
          </span>
        )}
      </div>
      {count === 0 ? (
        <p className="muted empty-list">None</p>
      ) : (
        <ul className="file-list">
          {props.items.slice(0, shown).map((e) => (
            <Fragment key={e.path}>{props.row(e)}</Fragment>
          ))}
          {hidden > 0 && (
            <li className="file-list-more">
              <button className="link" onClick={() => setShown((n) => n + ROWS_PER_PAGE)}>
                Show {Math.min(hidden, ROWS_PER_PAGE)} more of {hidden}
              </button>
            </li>
          )}
        </ul>
      )}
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
  /** Offers to throw the file's unstaged changes away. */
  onDiscard?: () => void;
  onMenu?: (e: React.MouseEvent, entry: StatusEntry) => void;
  disabled: boolean;
  lock?: FileLock;
}) {
  const { entry } = props;
  const slash = entry.path.lastIndexOf("/");
  return (
    <li
      className={`file-row${props.active ? " active" : ""}`}
      onClick={props.onOpen}
      onContextMenu={props.onMenu && ((e) => props.onMenu?.(e, entry))}
      title={entry.oldPath ? `${entry.oldPath} → ${entry.path}` : entry.path}
    >
      <span className={`file-status ${entry.status}`}>{LETTER[entry.status]}</span>
      <span className="file-path">
        <span className="file-dir">{slash < 0 ? "" : entry.path.slice(0, slash + 1)}</span>
        <span>{entry.path.slice(slash + 1)}</span>
      </span>
      {props.lock && (
        <span className={`lock-mark${props.lock.ours ? "" : " theirs"}`} title={`Locked by ${holder(props.lock)}`}>
          <Icon name="lock" size={12} />
        </span>
      )}
      {props.onDiscard && (
        <button
          className="row-action discard-btn"
          disabled={props.disabled}
          aria-label={`Discard ${entry.path}`}
          title={entry.status === "untracked" ? "Delete this new file" : "Discard unstaged changes"}
          onClick={(e) => {
            e.stopPropagation();
            props.onDiscard?.();
          }}
        >
          Discard
        </button>
      )}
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
