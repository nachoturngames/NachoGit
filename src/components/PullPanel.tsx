import { useEffect, useMemo, useRef, useState } from "react";
import { ciJobs, compare, fetchPull, pullDetails, reviewPull } from "../api";
import { fullDate, relativeTime } from "../lib/format";
import { plainText, startOf } from "../lib/markup";
import { MERGE_LABEL, PULL_WORDS, pullNumber } from "../lib/pulls";
import { rangeTarget } from "../lib/range";
import type {
  CiJobs,
  Comparison,
  DiffTarget,
  FileChange,
  MergeMethod,
  PullDetails,
  PullRequest,
  PullVerdict,
} from "../types";
import { ChangedFiles } from "./ChangedFiles";
import { JobList } from "./CiJobs";
import { ComparedCommits } from "./ComparedCommits";

/** How long to wait before asking again about what the forge is still working out, and how often at most. */
const RETRY = 3000;
const RETRIES = 10;
/** How often to look at jobs that are still running. */
const JOBS_EVERY = 30_000;
/** How much of a long description or comment to show at first, in lines. */
const BODY_LINES = 14;
const COMMENT_LINES = 5;

interface Props {
  repoPath: string;
  /** As it was last listed. */
  pull: PullRequest;
  /** Whether it's still among the open ones. */
  listed: boolean;
  /** A git operation is running. */
  busy: boolean;
  /** Path of the file open in the diff view, to highlight it. */
  openPath: string | null;
  onOpenFile: (target: DiffTarget) => void;
  /** What it changes is known, maybe anew. */
  onCompared: (result: Comparison) => void;
  onFileMenu: (e: React.MouseEvent, file: FileChange, rev: string) => void;
  onCommit: (id: string) => void;
  onOpenInBrowser: () => void;
  /** Asks whether to merge it; `then` runs once that's done, or under way. */
  onMerge: (details: PullDetails, method: MergeMethod, then: () => void) => void;
  /** GitLab has merged it, some time after it was asked to. */
  onMerged: () => void;
  onClose: () => void;
}

/** One pull request: what it changes, what's said about it, and whether it can be merged. */
export function PullPanel(props: Props) {
  const { repoPath, onMerged } = props;
  const [details, setDetails] = useState<PullDetails | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [asks, setAsks] = useState(0);
  const reload = () => setAsks((n) => n + 1);
  // It can be pointed at another branch, which the list may not know yet.
  const pull = details ? { ...props.pull, base: details.base } : props.pull;
  const words = PULL_WORDS[pull.kind];
  const latest = useRef({ pull, onMerged });
  useEffect(() => {
    latest.current = { pull, onMerged };
  });

  // Listed again with something new about it, it's looked at again too.
  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wasMerging = false;
    async function ask(left: number) {
      try {
        const next = await pullDetails(repoPath, latest.current.pull);
        if (!current) return;
        setDetails(next);
        setError(null);
        if (wasMerging && next.state === "merged") latest.current.onMerged();
        wasMerging = next.state === "merging";
        const unsettled = wasMerging || (next.state === "open" && next.readiness.kind === "checking");
        if (unsettled && left > 0) timer = setTimeout(() => void ask(left - 1), RETRY);
      } catch (e) {
        if (current) setError(String(e));
      }
    }
    void ask(RETRIES);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [repoPath, pull.updated, pull.head, props.listed, asks]);

  const base = details?.baseId;
  const head = details?.head;
  const { changes, error: changesError } = useChanges(repoPath, pull, base, head, asks, props.onCompared);
  const jobs = useJobs(repoPath, pull, head);
  // Compared with all of the other branch, for want of the commit where they split.
  const inexact = changes !== null && changes.unrelated && changes.shallow;
  // Nobody should approve or merge what isn't on screen.
  const seen = changes !== null && !inexact;

  const body = useMemo(() => details && plainText(details.body), [details]);
  const comments = useMemo(() => details?.comments.map((c) => ({ ...c, body: plainText(c.body) })) ?? [], [details]);
  return (
    <aside className="details compare pull-panel" aria-label={words.title}>
      <div className="compare-head">
        <h2 className="panel-title">
          {pull.title} <span className="muted">{pullNumber(pull)}</span>
        </h2>
        <button className="link" onClick={props.onClose}>
          Close
        </button>
      </div>
      <p className="muted pull-from">
        {pull.author ?? "Someone"} wants to merge{" "}
        <b>{pull.fork ? `${pull.source ?? "?"}:${pull.branch}` : pull.branch}</b> into <b>{pull.base}</b> ·{" "}
        <button className="link" onClick={props.onOpenInBrowser}>
          Open on {words.site}
        </button>
      </p>
      {error && (
        <p className="details-error">
          {error}{" "}
          <button className="link" onClick={reload}>
            Try again
          </button>
        </p>
      )}
      {!details && !error && <p className="muted">Loading…</p>}
      {details && (
        <>
          {body && <LongText text={body} lines={BODY_LINES} />}
          <Merging
            pull={pull}
            details={details}
            disabled={props.busy || !seen}
            onMerge={(method) => props.onMerge(details, method, reload)}
            onReload={reload}
          />
          {jobs && jobs.state !== "none" && <JobList list={jobs} />}
          {changesError && (
            <p className="details-error">
              Couldn't get its changes: {changesError}{" "}
              <button className="link" onClick={reload}>
                Get them again
              </button>
            </p>
          )}
          {!changes && !changesError && <p className="muted">Getting its changes…</p>}
          {inexact && (
            <p>
              This clone doesn't have enough history to tell what it changes. Get the full history, or review it on{" "}
              {words.site}.
            </p>
          )}
          {changes && !inexact && (
            <>
              <h2>
                {changes.ahead} commit{changes.ahead === 1 ? "" : "s"}
              </h2>
              <ComparedCommits result={changes} onCommit={props.onCommit} />
              <h2>
                {changes.files.length} changed file{changes.files.length === 1 ? "" : "s"}
              </h2>
              <ChangedFiles
                files={changes.files}
                openPath={props.openPath}
                onOpen={(f) => props.onOpenFile(rangeTarget(changes, f))}
                onMenu={(e, f) => props.onFileMenu(e, f, changes.to)}
              />
            </>
          )}
          {comments.length > 0 && <h2>Comments</h2>}
          {details.moreComments && <p className="muted">Older ones are on {words.site}.</p>}
          {comments.map((c, i) => (
            <div className="pull-comment" key={i}>
              <div className="muted" title={fullDate(Date.parse(c.at) / 1000)}>
                <b>{c.author ?? "Someone"}</b> · {relativeTime(Date.parse(c.at) / 1000)}
              </div>
              <LongText text={c.body} lines={COMMENT_LINES} />
            </div>
          ))}
          <ReviewForm
            details={details}
            unseen={!seen}
            onSend={(verdict, text) =>
              reviewPull(repoPath, pull, { head: details.head, base: details.base, verdict, body: text })
            }
            onSent={reload}
          />
        </>
      )}
    </aside>
  );
}

/** Text that someone wrote, cut short until asked for all of it. Bots write pages. */
function LongText({ text, lines }: { text: string; lines: number }) {
  const [all, setAll] = useState(false);
  const start = useMemo(() => startOf(text, lines), [text, lines]);
  return (
    <div className="pull-text">
      <p>{all ? text : (start ?? text)}</p>
      {start !== null && (
        <button className="link" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? "Show less" : "Show more"}
        </button>
      )}
    </div>
  );
}

/** Gets a pull request's commits and compares them with where they'd go. */
function useChanges(
  repoPath: string,
  pull: PullRequest,
  base: string | undefined,
  head: string | undefined,
  asks: number,
  onCompared: (result: Comparison) => void,
) {
  const [answer, setAnswer] = useState<{ key: string; result: Comparison | null; error: string | null } | null>(null);
  const key = `${base}..${head}`;
  const latest = useRef({ pull, onCompared });
  useEffect(() => {
    latest.current = { pull, onCompared };
  });
  useEffect(() => {
    if (!base || !head) return;
    let current = true;
    const done = (result: Comparison | null, error: string | null) =>
      current && setAnswer({ key: `${base}..${head}`, result, error });
    fetchPull(repoPath, latest.current.pull, base, head)
      .then(() => compare(repoPath, base, head, false))
      .then((result) => {
        done(result, null);
        if (current) latest.current.onCompared(result);
      })
      .catch((e) => done(null, String(e)));
    return () => {
      current = false;
    };
  }, [repoPath, base, head, asks]);
  const now = answer?.key === key ? answer : null;
  return { changes: now?.result ?? null, error: now?.error ?? null };
}

/**
 * What ran on its newest commit. The marks in the graph don't know, as the branch of one from a fork isn't on any
 * remote here.
 */
function useJobs(repoPath: string, pull: PullRequest, head: string | undefined): CiJobs | null {
  const [answer, setAnswer] = useState<{ head: string; jobs: CiJobs | null } | null>(null);
  const latest = useRef(pull);
  useEffect(() => {
    latest.current = pull;
  });
  useEffect(() => {
    if (!head) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function ask(head: string) {
      // The backend logs why, if it can't tell.
      const jobs = await ciJobs(repoPath, head, latest.current).catch(() => undefined);
      if (!current) return;
      const retryIn = jobs === undefined ? JOBS_EVERY / 1000 : (jobs?.retryIn ?? null);
      // Better what was known before than nothing, while the forge can't be reached.
      const missing = retryIn !== null && !jobs?.jobs.length;
      setAnswer((before) => (missing && before?.head === head ? before : { head, jobs: jobs ?? null }));
      const running = jobs?.state === "pending" || jobs?.jobs.some((j) => j.state === "running");
      if (retryIn !== null) timer = setTimeout(() => void ask(head), Math.max(retryIn * 1000, RETRY));
      else if (running) timer = setTimeout(() => void ask(head), JOBS_EVERY);
    }
    void ask(head);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [repoPath, head]);
  return answer !== null && answer.head === head ? answer.jobs : null;
}

interface MergingProps {
  pull: PullRequest;
  details: PullDetails;
  disabled: boolean;
  onMerge: (method: MergeMethod) => void;
  onReload: () => void;
}

/** Who approved it, whether it can be merged, and the button for that. */
function Merging({ pull, details, disabled, onMerge, onReload }: MergingProps) {
  const { state, readiness, reviews, methods } = details;
  const [picked, setPicked] = useState<MergeMethod | null>(null);
  const method = picked !== null && methods.includes(picked) ? picked : methods[0];
  const names = (approved: boolean) =>
    reviews
      .filter((r) => r.approved === approved)
      .map((r) => r.author ?? "Someone")
      .join(", ");
  const [yes, no] = [names(true), names(false)];
  return (
    <section className="pull-merge" aria-label="Merging">
      {yes && <p className="pull-approved">Approved by {yes}</p>}
      {no && <p className="details-error">{no} asked for changes</p>}
      {state === "merged" && <p>It has been merged.</p>}
      {state === "closed" && <p className="muted">It was closed without being merged.</p>}
      {state === "merging" && <p className="muted">It's being merged…</p>}
      {state === "open" && (
        <>
          {readiness.kind === "checking" && (
            <p className="muted">
              Checking whether it can be merged…{" "}
              <button className="link" onClick={onReload}>
                Check again
              </button>
            </p>
          )}
          {readiness.kind === "blocked" && <p>{readiness.why}</p>}
          {readiness.kind === "ready" && readiness.but && <p>{readiness.but}</p>}
          {!details.canMerge && <p className="muted">Your account can't merge into {pull.project}.</p>}
          {details.canMerge && readiness.kind === "ready" && method && (
            <div className="pull-buttons">
              {methods.length > 1 && (
                <select
                  aria-label="How to merge"
                  value={method}
                  onChange={(e) => setPicked(e.target.value as MergeMethod)}
                >
                  {methods.map((m) => (
                    <option key={m} value={m}>
                      {MERGE_LABEL[m]}
                    </option>
                  ))}
                </select>
              )}
              <button className="primary" disabled={disabled} onClick={() => onMerge(method)}>
                Merge…
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

interface ReviewProps {
  details: PullDetails;
  /** Its changes aren't on screen yet. */
  unseen: boolean;
  onSend: (verdict: PullVerdict, text: string) => Promise<void>;
  onSent: () => void;
}

/** Where to write about it, and approve it or ask for changes. */
function ReviewForm({ details, unseen, onSend, onSent }: ReviewProps) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const open = details.state === "open";
  const empty = text.trim() === "";

  async function send(verdict: PullVerdict) {
    setSending(true);
    setError(null);
    try {
      await onSend(verdict, text);
      setText("");
    } catch (e) {
      setError(String(e));
    } finally {
      setSending(false);
      // Part of it may have gone through.
      onSent();
    }
  }

  return (
    <section className="pull-review" aria-label="Review">
      <h2>{open && !details.mine ? "Your review" : "Add a comment"}</h2>
      <textarea
        aria-label="Comment"
        rows={4}
        value={text}
        disabled={sending}
        placeholder="Everyone who can see it can read this"
        onChange={(e) => setText(e.target.value)}
      />
      {error && <p className="details-error">{error}</p>}
      <div className="pull-buttons">
        <button className="secondary" disabled={sending || empty} onClick={() => void send("comment")}>
          Comment
        </button>
        {open && details.canRequestChanges && (
          <button
            className="secondary"
            disabled={sending || empty || unseen}
            title={empty ? "Write what should change first" : undefined}
            onClick={() => void send("requestChanges")}
          >
            Request changes
          </button>
        )}
        {open && details.canApprove && (
          <button className="primary" disabled={sending || unseen} onClick={() => void send("approve")}>
            Approve
          </button>
        )}
      </div>
    </section>
  );
}
