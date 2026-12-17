import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { blame, fileHistory } from "../api";
import { fullDate, relativeTime, shortId } from "../lib/format";
import type { Blame, FileHistory, FileView, HistoryEntry } from "../types";
import type { DialogSpec } from "./Dialog";
import { DiffLayoutButton } from "./DiffLayoutButton";
import { DiffView } from "./DiffView";
import { Icon } from "./Icon";
import { TabActive } from "./TabActive";
import { WhitespaceButton } from "./WhitespaceButton";

interface Props {
  repoPath: string;
  view: FileView;
  /** Switches between history and blame, or to blame another version. */
  onChange: (view: FileView) => void;
  onClose: () => void;
  /** Shows a commit in the graph. */
  onJump: (commitId: string) => void;
  // Passed through to the diff of the commit picked in the history.
  onChanged: () => Promise<void>;
  gitBusy: boolean;
  withLock: (label: string, change: () => Promise<string | void>) => Promise<string | void>;
  onConfirm: (spec: DialogSpec) => void;
}

/**
 * A file's past, in place of the commit graph: the commits that changed it
 * beside the change each made, or blame, which commit last changed each line.
 */
export function FileHistoryView(props: Props) {
  const { view, onChange, onClose } = props;
  // A staged rename's new name isn't in HEAD yet, so there's nothing to blame under it.
  const renamed = view.historyFile != null && view.historyFile !== view.file;

  const active = useContext(TabActive);
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Or macOS takes the window out of full screen too.
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, active]);

  return (
    <div className="diff-view file-history">
      <header className="diff-header">
        <button className="diff-back" onClick={onClose} title="Back to the commit graph (Esc)">
          <Icon name="back" size={14} strokeWidth={2.2} />
          Graph
          <kbd>Esc</kbd>
        </button>
        <div className="diff-title">
          <span className="diff-path" title={view.file}>
            {view.file}
          </span>
          <span className="muted">
            {view.mode === "history"
              ? "Commits that changed this file"
              : view.rev
                ? `Blame at commit ${shortId(view.rev)}`
                : "Blame, with changes not committed yet"}
          </span>
        </div>
        {view.mode === "history" && <WhitespaceButton />}
        {view.mode === "history" && <DiffLayoutButton />}
        <div className="view-switch" role="group" aria-label="Show">
          <button
            aria-pressed={view.mode === "history"}
            onClick={() => view.mode !== "history" && onChange({ ...view, mode: "history" })}
          >
            History
          </button>
          <button
            aria-pressed={view.mode === "blame"}
            disabled={view.mode !== "blame" && renamed && !view.rev}
            title={renamed ? "Renamed and not committed yet: blame a version from the history" : undefined}
            onClick={() => view.mode !== "blame" && onChange({ ...view, mode: "blame" })}
          >
            Blame
          </button>
        </div>
      </header>
      {view.mode === "history" ? <HistoryPane {...props} /> : <BlamePane {...props} />}
    </div>
  );
}

function HistoryPane({ repoPath, view, onChange, onJump, onChanged, gitBusy, withLock, onConfirm }: Props) {
  const [history, setHistory] = useState<FileHistory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);
  const historyFile = view.historyFile ?? view.file;

  useEffect(() => {
    let current = true;
    setHistory(null);
    setError(null);
    setPicked(0);
    fileHistory(repoPath, historyFile)
      .then((h) => current && setHistory(h))
      .catch((e) => current && setError(String(e)));
    return () => {
      current = false;
    };
  }, [repoPath, historyFile]);

  const entry: HistoryEntry | undefined = history?.entries[picked];
  const target = useMemo(
    () => entry && { kind: "commit" as const, id: entry.id, file: entry.path, oldFile: entry.oldPath },
    [entry],
  );

  function onKeyDown(e: React.KeyboardEvent) {
    if (!history) return;
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (step === 0) return;
    e.preventDefault();
    const next = Math.max(0, Math.min(history.entries.length - 1, picked + step));
    setPicked(next);
    // This pane's own row: a hidden tab's history may have the same index.
    listRef.current?.children[next]?.scrollIntoView({ block: "nearest" });
  }

  if (error) return <p className="diff-message error">{error}</p>;
  if (!history) return <p className="diff-message muted">Loading…</p>;
  if (history.entries.length === 0) {
    return <p className="diff-message muted">No commit has changed this file yet.</p>;
  }

  return (
    <div className="history-split">
      <ul ref={listRef} className="history-list" role="listbox" aria-label="Commits" tabIndex={0} onKeyDown={onKeyDown}>
        {history.entries.map((e, i) => (
          <li
            key={e.id}
            role="option"
            aria-selected={i === picked}
            className={`history-row${i === picked ? " active" : ""}`}
            onClick={() => setPicked(i)}
            title={`${e.summary}\n${e.author} · ${fullDate(e.time)}`}
          >
            <span className="history-summary">{e.summary}</span>
            <span className="history-meta muted">
              {e.author} · {relativeTime(e.time)} · <code>{shortId(e.id)}</code>
            </span>
            {e.oldPath && (
              <span className="history-rename muted">
                {e.status === "copied" ? "Copied" : "Renamed"} from {e.oldPath}
              </span>
            )}
            {e.status === "added" && <span className="history-rename muted">Added</span>}
            {e.status === "deleted" && <span className="history-rename muted">Deleted</span>}
          </li>
        ))}
        {history.truncated && (
          <li className="history-more muted">Only the latest {history.entries.length} commits are listed.</li>
        )}
      </ul>
      {entry && target && (
        <section className="history-change" aria-label={`Change in ${shortId(entry.id)}`}>
          <div className="history-change-head">
            <span className="history-change-title" title={entry.summary}>
              {entry.summary}
            </span>
            <button className="link" onClick={() => onJump(entry.id)}>
              Show in graph
            </button>
            {entry.status !== "deleted" && (
              <button
                className="link"
                onClick={() => onChange({ ...view, mode: "blame", rev: entry.id, revFile: entry.path })}
              >
                Blame this version
              </button>
            )}
          </div>
          <DiffView
            embedded
            repoPath={repoPath}
            target={target}
            onClose={() => {}}
            onChanged={onChanged}
            gitBusy={gitBusy}
            withLock={withLock}
            onConfirm={onConfirm}
          />
        </section>
      )}
    </div>
  );
}

function BlamePane({ repoPath, view, onChange, onJump }: Props) {
  const [data, setData] = useState<Blame | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    setData(null);
    setError(null);
    // A past version under the name it had then; else the file in the working folder.
    const file = view.rev ? (view.revFile ?? view.historyFile ?? view.file) : view.file;
    blame(repoPath, file, view.rev)
      .then((b) => current && setData(b))
      .catch((e) => current && setError(String(e)));
    return () => {
      current = false;
    };
  }, [repoPath, view.file, view.historyFile, view.rev, view.revFile]);

  // Newer commits get a stronger mark beside their lines.
  const heat = useMemo(() => {
    if (!data) return [];
    const times = [...new Set(data.commits.map((c) => c.time))].sort((a, b) => a - b);
    return data.commits.map((c) =>
      c.uncommitted || times.length < 2 ? 1 : 0.15 + (0.85 * times.indexOf(c.time)) / (times.length - 1),
    );
  }, [data]);

  return (
    <div className="diff-body blame">
      {view.rev && (
        <p className="diff-hint muted">
          This is the file as it was in {shortId(view.rev)}
          {view.revFile && view.revFile !== view.file && (
            <>
              , named <code>{view.revFile}</code>
            </>
          )}
          .{" "}
          {!(view.historyFile != null && view.historyFile !== view.file) && (
            <button className="link" onClick={() => onChange({ ...view, rev: null, revFile: null })}>
              Blame the version in the working folder
            </button>
          )}
        </p>
      )}
      {error && <p className="diff-message error">{error}</p>}
      {!data && !error && <p className="diff-message muted">Loading…</p>}
      {data && data.lines.length === 0 && <p className="diff-message muted">This file is empty.</p>}
      {data && data.lines.length > 0 && (
        <table className="hunk-lines blame-lines">
          <tbody>
            {data.lines.map((line, i) => {
              const c = data.commits[line.commit];
              const first = i === 0 || data.lines[i - 1].commit !== line.commit;
              return (
                <tr key={i} className={`line context${first ? " blame-start" : ""}`}>
                  <td className="blame-who" style={{ "--heat": heat[line.commit] } as React.CSSProperties}>
                    {first &&
                      (c.uncommitted ? (
                        <span className="blame-commit muted">Not committed yet</span>
                      ) : (
                        <button
                          className="blame-commit"
                          onClick={() => onJump(c.id)}
                          title={`${c.summary}\n${c.author} · ${fullDate(c.time)}\nShow this commit in the graph`}
                        >
                          <code>{shortId(c.id)}</code>
                          <span className="blame-author">{c.author}</span>
                          <span className="muted">{relativeTime(c.time)}</span>
                        </button>
                      ))}
                  </td>
                  <td className="ln">{i + 1}</td>
                  <td className="text">{line.text}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {data?.truncated && (
        <p className="diff-message muted">Blame cut short: only the first {data.lines.length} lines are shown.</p>
      )}
    </div>
  );
}
