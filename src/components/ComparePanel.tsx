import { useEffect, useState } from "react";
import { compare } from "../api";
import { fullDate, relativeTime, shortId } from "../lib/format";
import type { CompareSpec, Comparison, DiffTarget, FileChange } from "../types";
import { ChangedFiles } from "./ChangedFiles";
import { Icon } from "./Icon";

interface Props {
  repoPath: string;
  spec: CompareSpec;
  onChange: (spec: CompareSpec) => void;
  /** Changes when a branch may have moved, so the two are compared again. */
  version: unknown;
  /** Path of the file open in the diff view, to highlight it. */
  openPath: string | null;
  onOpenFile: (target: DiffTarget) => void;
  onFileMenu: (e: React.MouseEvent, file: FileChange, rev: string) => void;
  onCommit: (id: string) => void;
  onClose: () => void;
}

/** What one branch, tag or commit has that another doesn't. */
export function ComparePanel(props: Props) {
  const { repoPath, spec, version } = props;
  const { base, head, direct } = spec;
  // With what it's the answer to, so an older one shows as such until the next is there.
  const [answer, setAnswer] = useState<{ spec: CompareSpec; result: Comparison } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    compare(repoPath, spec.base.rev, spec.head.rev, spec.direct)
      .then((next) => {
        if (!current) return;
        setAnswer({ spec, result: next });
        setError(null);
      })
      .catch((e) => current && setError(String(e)));
    return () => {
      current = false;
    };
  }, [repoPath, spec, version]);
  const result = answer?.result;

  return (
    <aside className={`details compare${answer && answer.spec !== spec ? " stale" : ""}`} aria-label="Comparison">
      <div className="compare-head">
        <h2 className="panel-title">Compare</h2>
        <button className="link" onClick={props.onClose}>
          Close
        </button>
      </div>
      <div className="compare-sides">
        <dl>
          <dt>In</dt>
          <dd title={head.label}>{head.label}</dd>
          <dt>Not in</dt>
          <dd title={base.label}>{base.label}</dd>
        </dl>
        <button
          className="header-btn icon-btn"
          aria-label="Swap sides"
          title={`Show what ${base.label} has that ${head.label} doesn't`}
          onClick={() => props.onChange({ ...spec, base: head, head: base })}
        >
          <Icon name="swap" size={15} />
        </button>
      </div>
      <label className="compare-direct">
        <input
          type="checkbox"
          checked={direct}
          onChange={(e) => props.onChange({ ...spec, direct: e.target.checked })}
        />
        Show every difference, not only changes since they split
      </label>

      {error && <p className="details-error">{error}</p>}
      {!result && !error && <p className="muted">Comparing…</p>}
      {result && !error && (
        <>
          {result.unrelated && !result.shallow && <p className="muted">These two have no commit in common.</p>}
          {result.unrelated && result.shallow && (
            <p className="muted">
              This clone doesn't go back to where these two split. Below is every difference between them, whichever
              side it's from, until you get the rest of the history.
            </p>
          )}
          <h2>
            {result.ahead}
            {result.unrelated && result.shallow ? " or more" : ""} commit{result.ahead === 1 ? "" : "s"}
            {result.behind > 0 && <span className="muted"> ({result.behind} the other way)</span>}
          </h2>
          {result.commits.length === 0 ? (
            <p className="muted empty-list">
              {base.label} has every commit that {head.label} has.
            </p>
          ) : (
            <ul className="compare-commits">
              {result.commits.map((c) => (
                <li key={c.id}>
                  <button
                    onClick={() => props.onCommit(c.id)}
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
          )}
          <h2>
            {result.files.length} changed file{result.files.length === 1 ? "" : "s"}
          </h2>
          <ChangedFiles
            files={result.files}
            openPath={props.openPath}
            onOpen={(f) =>
              props.onOpenFile({
                kind: "range",
                from: result.from,
                to: result.to,
                file: f.path,
                // A copy's source may have changed too, and that isn't this file's change.
                oldFile: f.status === "renamed" ? f.oldPath : null,
              })
            }
            onMenu={(e, f) => props.onFileMenu(e, f, result.to)}
          />
        </>
      )}
    </aside>
  );
}
