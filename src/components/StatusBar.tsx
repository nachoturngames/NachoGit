import { relativeTime } from "../lib/format";
import type { RepoSnapshot, WorkingStatus } from "../types";
import { operationTitle } from "../lib/operation";
import { useMinuteTick } from "../useMinuteTick";

interface Props {
  repo: RepoSnapshot;
  status: WorkingStatus | null;
  /** When this session last fetched or pulled, in ms; null if it hasn't. */
  lastFetch: number | null;
  /** Why the last background fetch didn't work; null if it did. */
  fetchProblem: string | null;
  /** Shows the working changes, ready to commit. */
  onShowChanges: () => void;
  /** Opens the menu for fetching and how often it happens by itself. */
  onFetchMenu: (e: React.MouseEvent) => void;
  /** Gets the rest of the history, when only the latest commits are here. */
  onDeepen?: () => void;
  /** How the commands started in the terminal are doing. */
  terminal?: React.ReactNode;
}

/** One line under everything: branch, how it compares with its upstream, and local changes. */
export function StatusBar(props: Props) {
  const { repo, status, lastFetch, fetchProblem, onShowChanges, onFetchMenu, terminal } = props;
  useMinuteTick();

  const branch = status ? status.headBranch : repo.headBranch;
  const upstream = status?.upstream ?? null;
  const ahead = status?.ahead ?? 0;
  const behind = status?.behind ?? 0;
  const staged = status?.staged.length ?? 0;
  const unstaged = (status?.unstaged.length ?? 0) + (status?.conflicted.length ?? 0);

  let tracking: string;
  if (!branch) tracking = "Detached HEAD";
  else if (!upstream) tracking = "No upstream branch";
  else if (status?.upstreamGone) tracking = `${upstream} isn't on the remote`;
  else if (ahead === 0 && behind === 0) tracking = `Up to date with ${upstream}`;
  else
    tracking =
      [ahead > 0 && `↑${ahead} ahead`, behind > 0 && `↓${behind} behind`].filter(Boolean).join(", ") +
      ` of ${upstream}`;

  return (
    <footer className="status-bar">
      <span className="status-branch">
        <span className="status-dot" aria-hidden="true" />
        {branch ?? "detached"}
      </span>
      {status?.operation ? (
        <span className="status-operation">
          {operationTitle(status.operation)}
          {status.conflicted.length > 0 &&
            ` · ${status.conflicted.length} conflict${status.conflicted.length === 1 ? "" : "s"}`}
        </span>
      ) : (
        <span>{tracking}</span>
      )}
      {repo.shallow && (
        <span>
          <button
            className="status-button"
            onClick={props.onDeepen}
            disabled={!props.onDeepen}
            title="Only the latest commits were cloned. Gets the rest of the history."
          >
            Latest commits only · Get the rest
          </button>
        </span>
      )}
      <span>
        {unstaged + staged > 0 ? (
          <button className="status-button" onClick={onShowChanges} title="Show your changes, ready to commit">
            {unstaged} unstaged · {staged} staged
          </button>
        ) : (
          "No changes"
        )}
      </span>
      <span className="status-spacer" />
      {terminal}
      <span>
        <button
          className={`status-button${fetchProblem ? " status-problem" : ""}`}
          onClick={onFetchMenu}
          title={fetchProblem ? `The last fetch in the background failed:\n${fetchProblem}` : "Fetch settings"}
          aria-haspopup="menu"
        >
          {fetchProblem && "Couldn't fetch · "}
          {lastFetch === null ? "Not fetched this session" : `Fetched ${relativeTime(lastFetch / 1000)}`}
        </button>
      </span>
    </footer>
  );
}
