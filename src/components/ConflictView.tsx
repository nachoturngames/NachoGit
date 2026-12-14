import { useCallback, useContext, useEffect, useState } from "react";
import { conflictFile, resolveConflict, takeConflictSide } from "../api";
import {
  compose,
  conflictsOf,
  linesToText,
  picked,
  pickOf,
  sideHelp,
  textToLines,
  type Conflict,
  type Pick,
} from "../lib/conflict";
import type { ConflictFile, ConflictSide, OperationKind } from "../types";
import type { DialogSpec } from "./Dialog";
import { Icon } from "./Icon";
import { TabActive } from "./TabActive";

interface Props {
  repoPath: string;
  file: string;
  /** The stopped operation, which decides what ours and theirs mean. */
  operation: OperationKind | null;
  onClose: () => void;
  /** Called once the file is resolved and staged, before status refreshes. */
  onResolved: (file: string) => void;
  /** Refreshes status after a change. */
  onChanged: () => Promise<void>;
  /** Another git operation is running; the buttons wait for it. */
  gitBusy: boolean;
  /** Runs a change under the app's git operation lock, held through the refresh after it. */
  withLock: (label: string, change: () => Promise<string | void>) => Promise<string | void>;
  /** Opens a confirmation dialog. */
  onConfirm: (spec: DialogSpec) => void;
  /** Told whether there are unsaved choices, so leaving from outside can ask first. */
  onEditedChange?: (edited: boolean) => void;
}

/** Unchanged lines shown on each side of a conflict before the rest fold away. */
const CONTEXT = 3;

const PICKS: { pick: Pick; label: string; title: string }[] = [
  { pick: "ours", label: "Ours", title: "Use our lines" },
  { pick: "theirs", label: "Theirs", title: "Use their lines" },
  { pick: "both", label: "Both", title: "Use our lines, then theirs" },
  { pick: "both-reversed", label: "Theirs + ours", title: "Use their lines, then ours" },
];

/**
 * Resolves a conflicted file in the app: each conflict shows both sides,
 * a pick fills in the result, and the result can be edited before saving.
 * Saving writes the file and marks it resolved.
 */
export function ConflictView({
  repoPath,
  file,
  operation,
  onClose,
  onResolved,
  onChanged,
  gitBusy,
  withLock,
  onConfirm,
  onEditedChange,
}: Props) {
  const [data, setData] = useState<ConflictFile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Each conflict's result lines, in order; null until picked or typed. */
  const [results, setResults] = useState<(string[] | null)[]>([]);
  /** Common regions unfolded in full, by index. */
  const [unfolded, setUnfolded] = useState<Set<number>>(new Set());

  /** Shows a freshly read file, with nothing picked yet. */
  const show = useCallback((d: ConflictFile) => {
    setData(d);
    setResults(conflictsOf(d.regions ?? []).map(() => null));
    setUnfolded(new Set());
  }, []);

  /**
   * Reads the file again. Given the fingerprint it had, the choices made so
   * far stay if it hasn't changed, so a refused save can be put right.
   */
  const reload = useCallback(
    async (keepIfUnchanged?: string) => {
      try {
        const d = await conflictFile(repoPath, file);
        if (d.fingerprint === keepIfUnchanged) setData(d);
        else show(d);
      } catch (e) {
        setError(String(e));
      }
    },
    [repoPath, file, show],
  );

  useEffect(() => {
    let current = true;
    setData(null);
    setError(null);
    conflictFile(repoPath, file)
      .then((d) => current && show(d))
      .catch((e) => current && setError(String(e)));
    return () => {
      current = false;
    };
  }, [repoPath, file, show]);

  const edited = results.some((r) => r !== null);
  useEffect(() => onEditedChange?.(edited), [edited, onEditedChange]);
  useEffect(() => () => onEditedChange?.(false), [onEditedChange]);

  const leave = useCallback(() => {
    if (!edited) return onClose();
    onConfirm({
      title: "Leave without saving?",
      message: `Your choices for ${file} aren't saved yet.`,
      confirmLabel: "Leave",
      danger: true,
      onConfirm: () => onClose(),
    });
  }, [edited, file, onClose, onConfirm]);

  const active = useContext(TabActive);
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      // Esc in the result box shouldn't throw the edits away.
      if (e.key === "Escape" && !(e.target instanceof HTMLTextAreaElement)) leave();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [leave, active]);

  async function run(label: string, action: () => Promise<void>) {
    setBusy(true);
    try {
      const problem = await withLock(label, async () => {
        try {
          await action();
        } catch (e) {
          // Git may have changed the file before it failed.
          await onChanged();
          await reload(data?.fingerprint);
          return String(e);
        }
        onResolved(file);
        await onChanged();
      });
      if (problem) setError(problem);
    } finally {
      setBusy(false);
    }
  }

  function save() {
    if (!data) return;
    const text = compose(data, results);
    if (text === null) return;
    void run("Saving resolution…", () => resolveConflict(repoPath, file, text, data.fingerprint));
  }

  function takeSide(side: ConflictSide) {
    if (!data) return;
    const { fingerprint } = data;
    const go = () => void run(`Taking ${side}…`, () => takeConflictSide(repoPath, file, side, fingerprint));
    if (!edited) return go();
    onConfirm({
      title: `${sideLabel(side)} for the whole file?`,
      message: `Your choices for ${file} aren't saved and will be lost.`,
      confirmLabel: sideLabel(side),
      danger: true,
      onConfirm: () => go(),
    });
  }

  function setResult(i: number, lines: string[] | null) {
    setResults((r) => r.map((old, j) => (j === i ? lines : old)));
  }

  const regions = data?.regions ?? null;
  const conflicts = regions ? conflictsOf(regions) : [];
  // Each region's place among the conflicts; -1 for common lines.
  let count = 0;
  const conflictIndex = regions?.map((r) => (r.kind === "conflict" ? count++ : -1)) ?? [];
  const resolved = results.filter((r) => r !== null).length;
  const ready = regions !== null && resolved === conflicts.length;
  const locked = busy || gitBusy;
  const sideLabel = (side: ConflictSide) => {
    const present = side === "ours" ? data?.inOurs : data?.inTheirs;
    const name = side === "ours" ? "ours" : "theirs";
    return present === false ? `Delete file (${name})` : `Take ${name}`;
  };

  return (
    <div className="diff-view conflict-view">
      <header className="diff-header">
        <button className="diff-back" onClick={leave} title="Back to the commit graph (Esc)">
          <Icon name="back" size={14} strokeWidth={2.2} />
          Graph
          <kbd>Esc</kbd>
        </button>
        <div className="diff-title">
          <span className="diff-path" title={file}>
            {file}
          </span>
          <span className="muted">
            {conflicts.length > 0 ? `Conflict: ${resolved} of ${conflicts.length} resolved` : "Conflict"}
          </span>
        </div>
        {!data?.submodule && (
          <>
            <button
              className="secondary-btn"
              onClick={() => takeSide("ours")}
              disabled={!data || locked}
              title="Resolve the whole file with our version"
            >
              {sideLabel("ours")}
            </button>
            <button
              className="secondary-btn"
              onClick={() => takeSide("theirs")}
              disabled={!data || locked}
              title="Resolve the whole file with their version"
            >
              {sideLabel("theirs")}
            </button>
          </>
        )}
        {data?.regions && (
          <button
            className="stage-btn"
            onClick={save}
            disabled={!ready || locked}
            title={ready ? "Save the file and mark it resolved" : "Resolve every conflict first"}
          >
            Save and mark resolved
          </button>
        )}
      </header>

      <div className="diff-body">
        {error && <p className="diff-message error">{error}</p>}
        {!data && !error && <p className="diff-message muted">Loading…</p>}
        {data && !data.regions && (
          <p className="diff-message muted">
            {data.reason}
            {!data.submodule &&
              " Take one side for the whole file, or resolve it in your editor and mark it resolved in Working changes."}
          </p>
        )}
        {data?.regions && conflicts.length === 0 && (
          <p className="diff-message muted">
            No conflict markers left in this file. Save it to mark it resolved as it is.
          </p>
        )}
        {data?.regions && conflicts.length > 0 && <p className="diff-hint muted">{sideHelp(operation)}</p>}
        {regions?.map((region, i) => {
          if (region.kind === "common") {
            return (
              <CommonLines
                key={i}
                lines={region.lines}
                before={i > 0}
                after={i < regions.length - 1}
                unfolded={unfolded.has(i)}
                onUnfold={() => setUnfolded((u) => new Set(u).add(i))}
              />
            );
          }
          const n = conflictIndex[i];
          return (
            <ConflictBlock
              key={i}
              index={n}
              conflict={region}
              result={results[n] ?? null}
              onResult={(lines) => setResult(n, lines)}
              disabled={locked}
            />
          );
        })}
      </div>
    </div>
  );
}

/** Unchanged lines between conflicts, folded to a few on each side when long. */
function CommonLines({
  lines,
  before,
  after,
  unfolded,
  onUnfold,
}: {
  lines: string[];
  /** A conflict comes before these lines. */
  before: boolean;
  /** A conflict comes after these lines. */
  after: boolean;
  unfolded: boolean;
  onUnfold: () => void;
}) {
  const head = before ? CONTEXT : 0;
  const tail = after ? CONTEXT : 0;
  const hidden = lines.length - head - tail;
  const fold = !unfolded && hidden > 1;
  const shown = fold ? [lines.slice(0, head), lines.slice(lines.length - tail)] : [lines];
  return (
    <div className="conflict-common">
      {shown.map((part, k) => (
        <div key={k}>
          {k === 1 && (
            <button className="link conflict-fold" onClick={onUnfold}>
              Show {hidden} unchanged line{hidden === 1 ? "" : "s"}
            </button>
          )}
          <Lines lines={part} className="context" />
        </div>
      ))}
    </div>
  );
}

function ConflictBlock({
  index,
  conflict,
  result,
  onResult,
  disabled,
}: {
  index: number;
  conflict: Conflict;
  result: string[] | null;
  onResult: (lines: string[] | null) => void;
  disabled: boolean;
}) {
  const current = pickOf(conflict, result);
  return (
    <section className={`hunk conflict${result ? " resolved" : ""}`} aria-label={`Conflict ${index + 1}`}>
      <div className="hunk-header">
        <span>
          Conflict {index + 1}
          <span className="muted"> · {result ? "resolved" : "pick a side or edit the result"}</span>
        </span>
        <span className="hunk-actions conflict-picks" role="group" aria-label="Use">
          {PICKS.map(({ pick, label, title }) => (
            <button
              key={pick}
              className={`pick-btn${current === pick ? " on" : ""}`}
              aria-pressed={current === pick}
              title={title}
              disabled={disabled}
              onClick={() => onResult(picked(conflict, pick))}
            >
              {label}
            </button>
          ))}
        </span>
      </div>
      <div className="conflict-sides">
        <div className="conflict-side ours">
          <div className="conflict-side-title">
            Ours <span className="muted">{conflict.oursLabel}</span>
          </div>
          <Lines lines={conflict.ours} className="ours" />
        </div>
        <div className="conflict-side theirs">
          <div className="conflict-side-title">
            Theirs <span className="muted">{conflict.theirsLabel}</span>
          </div>
          <Lines lines={conflict.theirs} className="theirs" />
        </div>
      </div>
      {conflict.base && (
        <details className="conflict-base">
          <summary>Before either change ({conflict.base.length} lines)</summary>
          <Lines lines={conflict.base} className="context" />
        </details>
      )}
      <label className="conflict-result">
        <span className="conflict-side-title">Result</span>
        <textarea
          value={result ? linesToText(result) : ""}
          placeholder="Pick a side above, or type the result here. Leave it empty to drop these lines."
          rows={Math.max(2, Math.min(20, (result?.length ?? 0) + 1))}
          spellCheck={false}
          disabled={disabled}
          onChange={(e) => onResult(textToLines(e.target.value))}
        />
      </label>
      {result && (
        <div className="conflict-reset">
          <button className="link" disabled={disabled} onClick={() => onResult(null)}>
            Start this conflict over
          </button>
        </div>
      )}
    </section>
  );
}

function Lines({ lines, className }: { lines: string[]; className: string }) {
  if (lines.length === 0) return <p className="conflict-empty muted">No lines</p>;
  return (
    <table className="hunk-lines">
      <tbody>
        {lines.map((line, i) => (
          <tr key={i} className={`line ${className}`}>
            <td className="text">{line}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
