import { operationTitle } from "../lib/operation";
import type { OperationStep, RepoOperation } from "../types";

interface Props {
  /** None for conflicts left by applying a stash, which only need resolving. */
  operation: RepoOperation | null;
  /** Files still in conflict. */
  conflicted: string[];
  /** A git operation is running; the buttons wait for it. */
  busy: boolean;
  onStep: (step: OperationStep) => void;
  /** Conflicts were resolved here since it stopped, and can be looked over. */
  resolved?: boolean;
  /** Opens the conflict resolver, on `file` if given. */
  onResolve: (file: string | null) => void;
}

/**
 * Shown while a merge, rebase, cherry-pick or revert is stopped halfway: what's
 * in conflict, and buttons to continue, skip the commit (not for a merge) or abort.
 * Conflicts without an operation get only the way to resolve them.
 */
export function OperationBanner({ operation, conflicted, busy, resolved, onStep, onResolve }: Props) {
  const n = conflicted.length;
  const noun = operation?.kind;
  return (
    <div className="operation-banner" role="status" aria-label={noun ? `${noun} in progress` : "Conflicts"}>
      <div className="operation-body">
        <strong>{operation ? operationTitle(operation) : "Conflicts to resolve"}</strong>
        {n > 0 ? (
          <>
            <span>
              {n === 1 ? "1 file has" : `${n} files have`} conflicts. Resolve {n === 1 ? "it" : "them"} here or in your
              editor{operation && ", then continue"}.
            </span>
            <ul className="operation-files">
              {conflicted.map((f) => (
                <li key={f}>
                  <button className="link" onClick={() => onResolve(f)} title="Resolve the conflict">
                    {f}
                  </button>
                </li>
              ))}
            </ul>
          </>
        ) : (
          <span>
            No conflicts left. Continue to {noun === "rebase" ? "carry on with the rebase" : `commit the ${noun}`}.
          </span>
        )}
      </div>
      <div className="banner-actions">
        {n > 0 && (
          <button className="primary" onClick={() => onResolve(null)}>
            Resolve conflicts
          </button>
        )}
        {operation && (
          <>
            <button className={n > 0 ? "secondary" : "primary"} disabled={busy} onClick={() => onStep("continue")}>
              Continue
            </button>
            {n === 0 && resolved && (
              <button
                className="secondary"
                onClick={() => onResolve(null)}
                title="Look over the files you resolved, or change them"
              >
                Review files
              </button>
            )}
            {noun !== "merge" && (
              <button
                className="secondary"
                disabled={busy}
                onClick={() => onStep("skip")}
                title={`Leave out the commit the ${noun} stopped on`}
              >
                Skip commit
              </button>
            )}
            <button className="secondary" disabled={busy} onClick={() => onStep("abort")}>
              Abort {noun}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
