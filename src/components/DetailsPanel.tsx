import type { AccountPage, CommitDetails, FileChange, FileStatus, StashInfo } from "../types";
import type { CiFeed } from "../lib/ci";
import { fullDate, shortId } from "../lib/format";
import { CiJobs } from "./CiJobs";

interface Props {
  details: CommitDetails | null;
  /** The stash it is, if it's one. */
  stash?: StashInfo;
  loading: boolean;
  error: string | null;
  onJump: (commitId: string) => void;
  onOpenFile: (file: FileChange) => void;
  /** Right-click on a changed file. */
  onFileMenu?: (e: React.MouseEvent, file: FileChange) => void;
  /** Path of the file open in the diff view, to highlight it. */
  openPath: string | null;
  /** Lists the CI jobs that ran on the commit. */
  ci?: CiFeed | null;
  /** Opens the dialog for signing in to GitHub. */
  onSignIn: (page: AccountPage) => void;
}

const STATUS_LETTER: Record<FileStatus, string> = {
  added: "A",
  modified: "M",
  deleted: "D",
  renamed: "R",
  copied: "C",
};

export function DetailsPanel({
  details,
  stash,
  loading,
  error,
  onJump,
  onOpenFile,
  onFileMenu,
  openPath,
  ci,
  onSignIn,
}: Props) {
  if (error) {
    return (
      <aside className="details">
        <p className="details-error">{error}</p>
      </aside>
    );
  }
  if (!details) {
    return (
      <aside className="details">
        <p className="muted">{loading ? "Loading…" : "Select a commit to see its details."}</p>
      </aside>
    );
  }

  const [summary, ...bodyLines] = details.message.split("\n");
  const body = bodyLines.join("\n").trim();
  const { author, committer } = details;
  // Git makes a stash with other parents and a committer, which say nothing.
  const parents = stash ? details.parents.slice(0, 1) : details.parents;
  const sameCommitter =
    stash !== undefined ||
    (author.name === committer.name && author.email === committer.email && author.time === committer.time);

  return (
    <aside className={`details${loading ? " stale" : ""}`}>
      <div className="details-id">
        <span className="muted">{stash ? stash.name : "commit"}</span>
        <code title={details.id}>{shortId(details.id)}</code>
        <button className="link" onClick={() => navigator.clipboard.writeText(details.id)} title="Copy full SHA">
          Copy
        </button>
      </div>
      <h1 className="details-summary">{summary}</h1>
      {body && <pre className="details-body">{body}</pre>}

      <dl className="details-meta">
        <dt>Author</dt>
        <dd title={author.email}>
          {author.name} <span className="muted">· {fullDate(author.time)}</span>
        </dd>
        {!sameCommitter && (
          <>
            <dt>Committer</dt>
            <dd title={committer.email}>
              {committer.name} <span className="muted">· {fullDate(committer.time)}</span>
            </dd>
          </>
        )}
        <dt>{stash ? "Made on" : parents.length === 1 ? "Parent" : "Parents"}</dt>
        <dd>
          {parents.length === 0 && <span className="muted">none (root commit)</span>}
          {parents.map((p) => (
            <button key={p} className="link mono" onClick={() => onJump(p)} title={p}>
              {shortId(p)}
            </button>
          ))}
        </dd>
      </dl>

      {ci && !stash && <CiJobs key={details.id} ci={ci} id={details.id} onSignIn={onSignIn} />}

      {details.files === null ? (
        <p className="muted">Changed files aren't available: this commit's parent isn't in this shallow clone.</p>
      ) : (
        <>
          <h2>
            {details.files.length} changed file{details.files.length === 1 ? "" : "s"}
            {parents.length > 1 && <span className="muted"> (vs. first parent)</span>}
          </h2>
          <ul className="file-list">
            {details.files.map((f) => (
              <li
                key={f.path}
                className={`file-row${f.path === openPath ? " active" : ""}`}
                onClick={() => onOpenFile(f)}
                onContextMenu={onFileMenu && ((e) => onFileMenu(e, f))}
                title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
              >
                <span className={`file-status ${f.status}`}>{STATUS_LETTER[f.status]}</span>
                <span className="file-path">
                  <span className="file-dir">{dirname(f.path)}</span>
                  {basename(f.path)}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </aside>
  );
}

function dirname(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i + 1);
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}
