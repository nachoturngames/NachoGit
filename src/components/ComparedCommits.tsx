import { fullDate, relativeTime, shortId } from "../lib/format";
import type { Comparison } from "../types";

interface Props {
  result: Comparison;
  /** Shows one in the graph. */
  onCommit: (id: string) => void;
}

/** The commits one side of a comparison has and the other doesn't. */
export function ComparedCommits({ result, onCommit }: Props) {
  return (
    <ul className="compare-commits">
      {result.commits.map((c) => (
        <li key={c.id}>
          <button
            onClick={() => onCommit(c.id)}
            title={`${c.summary}\n${c.author} · ${fullDate(c.time)}\nShow this commit in the graph`}
          >
            <span className="history-summary">{c.summary}</span>
            <span className="history-meta muted">
              {c.author} · {relativeTime(c.time)} · <code>{shortId(c.id)}</code>
            </span>
          </button>
        </li>
      ))}
      {result.ahead > result.commits.length && (
        <li className="muted">Only the latest {result.commits.length} are listed.</li>
      )}
    </ul>
  );
}
