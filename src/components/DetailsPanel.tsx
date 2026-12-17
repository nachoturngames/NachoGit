import { useEffect, useId, useState } from "react";
import type { AccountPage, CommitDetails, FileChange, StashInfo } from "../types";
import type { CiFeed } from "../lib/ci";
import { setDetailsTab, useDetailsTab, type DetailsTab } from "../lib/detailsTab";
import { fullDate, relativeTime, shortId } from "../lib/format";
import { ChangedFiles } from "./ChangedFiles";
import { useCiTab } from "../useCiTab";
import { CiJobs, CiTabMark } from "./CiJobs";
import { Icon } from "./Icon";
import { SignatureRow } from "./SignatureRow";

interface Props {
  repoPath: string;
  /** Changes each time the repository is read again. */
  version?: unknown;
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

export function DetailsPanel(props: Props) {
  const { details, loading, error } = props;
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
  return <Commit {...props} details={details} />;
}

/** A commit or stash: what it is on top, and the tab last picked below. */
function Commit({ details, stash, loading, ci, ...props }: Props & { details: CommitDetails }) {
  const [summary, ...bodyLines] = details.message.split("\n");
  const { author } = details;
  // CI never runs on a stash.
  const ciTab = useCiTab(stash ? null : ci, details.id);
  const tabs: DetailsTab[] = ciTab ? ["files", "ci", "info"] : ["files", "info"];
  const picked = useDetailsTab();
  // Each open repository has a panel of its own.
  const ids = useId();
  // Without CI here, the pick still holds for the next commit.
  const tab = tabs.includes(picked) ? picked : "files";

  const label: Record<DetailsTab, React.ReactNode> = {
    files: <>Files {details.files && <span className="muted">{details.files.length}</span>}</>,
    ci: <>CI {ciTab && <CiTabMark {...ciTab} />}</>,
    info: "Info",
  };

  function onKeyDown(e: React.KeyboardEvent) {
    const by = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!by) return;
    e.preventDefault();
    const next = tabs[(tabs.indexOf(tab) + by + tabs.length) % tabs.length];
    setDetailsTab(next);
    document.getElementById(`${ids}${next}`)?.focus();
  }

  return (
    <aside className={`details commit-details${loading ? " stale" : ""}`}>
      <h1 className="details-summary" title={summary}>
        {summary}
      </h1>
      <div className="details-byline">
        <span className="details-who" title={`${author.name} <${author.email}>\n${fullDate(author.time)}`}>
          {stash ? stash.name : author.name} <span className="muted">· {relativeTime(author.time)}</span>
        </span>
        <CopyId key={details.id} id={details.id} />
      </div>
      <div className="details-tabs" role="tablist" aria-label="Commit details" onKeyDown={onKeyDown}>
        {tabs.map((t) => (
          <button
            key={t}
            id={`${ids}${t}`}
            role="tab"
            aria-selected={t === tab}
            aria-controls={`${ids}panel`}
            tabIndex={t === tab ? 0 : -1}
            // Keeps the focus in the graph, where the arrow keys go to the next commit.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setDetailsTab(t)}
          >
            {label[t]}
          </button>
        ))}
      </div>
      <div
        key={`${details.id} ${tab}`}
        id={`${ids}panel`}
        className="details-tab-panel"
        role="tabpanel"
        aria-labelledby={`${ids}${tab}`}
      >
        {tab === "files" && <Files details={details} stash={stash} {...props} />}
        {tab === "ci" && ci && <CiJobs ci={ci} id={details.id} onSignIn={props.onSignIn} />}
        {tab === "info" && <Info details={details} stash={stash} body={bodyLines.join("\n").trim()} {...props} />}
      </div>
    </aside>
  );
}

function CopyId({ id }: { id: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <button
      className="details-sha"
      title={`${id}\nClick to copy`}
      aria-label={copied ? "Copied" : `Copy ${shortId(id)} in full`}
      onClick={() =>
        navigator.clipboard.writeText(id).then(
          () => setCopied(true),
          () => {},
        )
      }
    >
      <code>{shortId(id)}</code>
      <Icon name={copied ? "check" : "copy"} size={12} />
    </button>
  );
}

type PartProps = Omit<Props, "details" | "loading" | "ci"> & { details: CommitDetails };

function Files({ details, stash, openPath, onOpenFile, onFileMenu }: PartProps) {
  const { files, parents } = details;
  if (files === null) {
    return <p className="muted">Changed files aren't available: this commit's parent isn't in this shallow clone.</p>;
  }
  if (files.length === 0) {
    const merge = parents.length > 1 && !stash;
    return <p className="muted">{merge ? "Nothing changed from its first parent." : "No files changed."}</p>;
  }
  return <ChangedFiles files={files} openPath={openPath} onOpen={onOpenFile} onMenu={onFileMenu} />;
}

function Info({ details, stash, body, repoPath, version, onJump }: PartProps & { body: string }) {
  const { author, committer } = details;
  // Git makes a stash with other parents and a committer, which say nothing.
  const parents = stash ? details.parents.slice(0, 1) : details.parents;
  const sameCommitter =
    stash !== undefined ||
    (author.name === committer.name && author.email === committer.email && author.time === committer.time);
  return (
    <>
      {body && <pre className="details-body">{body}</pre>}
      <dl className="details-meta">
        <dt>Date</dt>
        <dd>{fullDate(author.time)}</dd>
        {!sameCommitter && (
          <>
            <dt>Committer</dt>
            <dd title={committer.email}>
              {committer.name} <span className="muted">· {fullDate(committer.time)}</span>
            </dd>
          </>
        )}
        {details.signed && !stash && <SignatureRow repoPath={repoPath} id={details.id} version={version} />}
        <dt>{stash ? "Made on" : parents.length === 1 ? "Parent" : "Parents"}</dt>
        <dd className="details-parents">
          {parents.length === 0 && <span className="muted">None, it's the first commit</span>}
          {parents.map((p) => (
            <button key={p} className="link mono" onClick={() => onJump(p)} title={`${p}\nClick to go to it`}>
              {shortId(p)}
            </button>
          ))}
        </dd>
      </dl>
    </>
  );
}
