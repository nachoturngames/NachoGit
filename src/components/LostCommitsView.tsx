import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { lostCommits } from "../api";
import { fullDate, relativeTime, shortId } from "../lib/format";
import { whyLost } from "../lib/lost";
import type { LostCommit, LostCommits, StashInfo } from "../types";
import { Icon } from "./Icon";
import { TabActive } from "./TabActive";

interface Props {
  repoPath: string;
  /** Something is shown in front of it. */
  hidden: boolean;
  /** Changes when something may have been lost or brought back. */
  version: string;
  stashes: StashInfo[];
  /** The commit whose details are shown beside it. */
  picked: string | null;
  onPick: (id: string | null) => void;
  onBringBack: (commit: LostCommit) => void;
  gitBusy: boolean;
  onClose: () => void;
}

/** Commits nothing points to any more, in place of the commit graph, with a way to bring each back. */
export function LostCommitsView(props: Props) {
  const { repoPath, hidden, version, stashes, picked, onPick, onClose } = props;
  const [deep, setDeep] = useState(false);
  const [found, setFound] = useState<{ lost: LostCommits; deep: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [looking, setLooking] = useState(true);
  const listRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    let current = true;
    setError(null);
    setLooking(true);
    const search = lostCommits(repoPath, deep);
    search.done
      .then((lost) => current && setFound({ lost, deep }))
      .catch((e) => current && setError(String(e)))
      .finally(() => {
        if (current) setLooking(false);
        current = false;
      });
    return () => {
      // A deep one would go on for minutes.
      if (current) search.cancel();
      current = false;
    };
  }, [repoPath, deep, version]);

  // A stash that was put back is no longer lost, even while looking again.
  const commits = useMemo(() => {
    const kept = new Set(stashes.map((s) => s.id));
    return found?.lost.commits.filter((c) => !kept.has(c.id));
  }, [found, stashes]);

  // The first one, and the next once the one picked is back. One that was
  // never listed is a parent whose details were opened from another's.
  const listed = useRef<LostCommit[]>([]);
  useEffect(() => {
    if (!commits) return;
    const before = listed.current;
    listed.current = commits;
    if (commits.some((c) => c.id === picked)) return;
    if (picked === null || before.some((c) => c.id === picked)) onPick(commits[0]?.id ?? null);
  }, [commits, picked, onPick]);

  const active = useContext(TabActive);
  useEffect(() => {
    if (!active || hidden) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Or macOS takes the window out of full screen too.
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, active, hidden]);

  function onKeyDown(e: React.KeyboardEvent) {
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    // Not from a button in the list.
    if (step === 0 || !commits?.length || e.target !== listRef.current) return;
    e.preventDefault();
    const at = commits.findIndex((c) => c.id === picked);
    const next = Math.max(0, Math.min(commits.length - 1, at + step));
    onPick(commits[next].id);
    listRef.current?.children[next]?.scrollIntoView({ block: "nearest" });
  }

  const searching = !error && looking;
  return (
    <div className="diff-view lost" hidden={hidden}>
      <header className="diff-header">
        <button className="diff-back" onClick={onClose} title="Back to the commit graph (Esc)">
          <Icon name="back" size={14} strokeWidth={2.2} />
          Graph
          <kbd>Esc</kbd>
        </button>
        <div className="diff-title">
          <span className="diff-path">Lost commits</span>
          <span className="muted">Work no branch, tag or stash has any more. Git deletes it after a few weeks.</span>
        </div>
        {!deep && (
          <button
            className="header-btn"
            onClick={() => setDeep(true)}
            title="Goes through everything git still has. It also finds dropped stashes, and can take minutes."
          >
            Search deeper
          </button>
        )}
      </header>
      {error && <p className="diff-message error">{error}</p>}
      {searching && (
        <p className="diff-message muted" role="status">
          {deep ? "Going through everything git still has. This can take minutes…" : "Searching…"}
        </p>
      )}
      {commits?.length === 0 && !searching && (
        <p className="diff-message muted">
          {deep
            ? "Nothing is lost."
            : "Nothing found that was checked out here. Dropped stashes only turn up in a deeper search."}
        </p>
      )}
      {commits && commits.length > 0 && (
        <ul
          ref={listRef}
          className="lost-list"
          role="listbox"
          aria-label="Lost commits"
          tabIndex={0}
          onKeyDown={onKeyDown}
        >
          {commits.map((c) => (
            <li
              key={c.id}
              role="option"
              aria-selected={c.id === picked}
              className={`history-row${c.id === picked ? " active" : ""}`}
              onClick={() => onPick(c.id)}
            >
              <span className="history-summary" title={c.summary}>
                {c.summary} {c.count > 1 && <span className="muted">and {c.count - 1} before it</span>}
              </span>
              <span className="history-meta muted" title={c.left?.action}>
                {whyLost(c)}{" "}
                <span title={fullDate(c.left?.time ?? c.time)}>{relativeTime(c.left?.time ?? c.time)}</span> ·{" "}
                {c.author} · <code>{shortId(c.id)}</code>
              </span>
              <button
                className="secondary"
                disabled={props.gitBusy}
                onClick={(e) => {
                  e.stopPropagation();
                  props.onBringBack(c);
                }}
              >
                {c.stash ? "Put back in stashes" : "Bring back as a branch…"}
              </button>
            </li>
          ))}
          {found?.lost.truncated && (
            <li className="history-more muted">Only the {commits.length} lost most recently are listed.</li>
          )}
        </ul>
      )}
    </div>
  );
}
