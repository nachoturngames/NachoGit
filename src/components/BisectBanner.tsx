import { shortId } from "../lib/format";
import type { Bisect, BisectCommit, Verdict } from "../types";

interface Props {
  bisect: Bisect;
  /** A git operation is running; the buttons wait for it. */
  busy: boolean;
  onMark: (verdict: Verdict) => void;
  onStop: () => void;
  /** Shows a commit in the graph. */
  onShow: (id: string) => void;
}

/** Shown while looking for the commit that broke something: what to try, and how it went. */
export function BisectBanner({ bisect, busy, onMark, onStop, onShow }: Props) {
  const { current, left, tries, found, suspects } = bisect;
  const back = /^[0-9a-f]{40,}$/.test(bisect.start) ? shortId(bisect.start) : bisect.start;
  const commit = (c: BisectCommit) => (
    <button className="link" onClick={() => onShow(c.id)} title={`Show ${shortId(c.id)} by ${c.author}`}>
      {c.summary || shortId(c.id)}
    </button>
  );
  const over = found !== null || suspects.length > 0 || bisect.contradiction;
  const unlisted = (left ?? 0) - suspects.length;

  let title = "Finding the commit that broke it";
  let text: React.ReactNode;
  if (bisect.contradiction) {
    title = "None of these commits can have broken it";
    text = <span>Going by what was said of them, that is. Go back, and start again.</span>;
  } else if (found) {
    title = "Found the commit that broke it";
    text = (
      <span>
        {commit(found)} by {found.author}
      </span>
    );
  } else if (suspects.length > 0) {
    title = "Can't narrow it down any further";
    text = (
      <>
        <span>The rest were skipped. It's one of these:</span>
        <ul className="operation-files">
          {suspects.map((c) => (
            <li key={c.id}>{commit(c)}</li>
          ))}
          {unlisted > 0 && <li>or one of {unlisted} older ones</li>}
        </ul>
      </>
    );
  } else if (left === null) {
    text = <span>Right-click a commit that works, and one that doesn't, to say so.</span>;
  } else {
    text = (
      <span>
        {commit(current)} is {bisect.checkedOut ? "checked out" : "next"}. Try it, then say how it went. It's one of{" "}
        {left} commits, about {tries === 1 ? "1 try" : `${tries} tries`} to go.
      </span>
    );
  }

  return (
    <div className="operation-banner" role="status" aria-label="Finding the commit that broke it">
      <div className="operation-body">
        <strong>{title}</strong>
        {text}
      </div>
      <div className="banner-actions">
        {!over && (
          <>
            <button className="primary" disabled={busy} onClick={() => onMark("good")}>
              It works
            </button>
            <button className="primary" disabled={busy} onClick={() => onMark("bad")}>
              It's broken
            </button>
            {left !== null && (
              <button
                className="secondary"
                disabled={busy}
                onClick={() => onMark("skip")}
                title="Tries another one, such as when this one doesn't build"
              >
                Can't tell
              </button>
            )}
          </>
        )}
        <button className={over ? "primary" : "secondary"} disabled={busy} onClick={onStop}>
          {over ? `Go back to ${back}` : "Stop"}
        </button>
      </div>
    </div>
  );
}
