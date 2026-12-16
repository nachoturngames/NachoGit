import type { SearchRun } from "../useCommitSearch";

interface Props {
  query: string;
  run: SearchRun | null;
  matches: number;
  onSearchCode: () => void;
  onSearchMessages: () => void;
  onStop: () => void;
}

const commits = (n: number) => `${n.toLocaleString()} ${n === 1 ? "commit" : "commits"}`;

/** Says what a commit search looks in while there's one, and offers to look in changed code instead. */
export function SearchStrip({ query, run, matches, onSearchCode, onSearchMessages, onStop }: Props) {
  if (run?.kind !== "code") {
    return (
      <div className="search-strip" role="status" aria-label="Commit search">
        <span>
          {run?.state === "failed"
            ? `Couldn't search whole messages: ${run.error}`
            : run?.state === "done"
              ? "Searched messages, authors and IDs"
              : "Searching messages, authors and IDs…"}
        </span>
        <button className="link" title="Commits that added or removed this text" onClick={onSearchCode}>
          Search changed code
        </button>
      </div>
    );
  }
  const what = <code>{query.trim()}</code>;
  return (
    <div className="search-strip" role="status" aria-label="Commit search">
      <span>
        {run.state === "running" && (
          <>
            Looking for commits that added or removed {what}… {matches > 0 && `${commits(matches)} so far`}
          </>
        )}
        {run.state === "done" && (
          <>
            {matches > 0 ? commits(matches) : "No commits"} added or removed {what}, matching case
          </>
        )}
        {run.state === "stopped" && (
          <>
            Stopped early. {matches > 0 ? commits(matches) : "No commits"} found that added or removed {what}
          </>
        )}
        {run.state === "failed" && `Couldn't search changed code: ${run.error}`}
      </span>
      {run.state === "running" && (
        <button className="link" onClick={onStop}>
          Stop
        </button>
      )}
      {(run.state === "stopped" || run.state === "failed") && (
        <button className="link" onClick={onSearchCode}>
          Search again
        </button>
      )}
      <button className="link" onClick={onSearchMessages}>
        Back to messages
      </button>
    </div>
  );
}
