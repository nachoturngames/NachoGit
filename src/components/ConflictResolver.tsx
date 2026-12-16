import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { conflictFile, resolveConflict, stageFiles, takeConflictSide } from "../api";
import { compose, conflictIndexes, initial, isSettled, openCount, SIDES, type Resolution } from "../lib/conflict";
import { finishLabel, resolverTitle, sideNames } from "../lib/conflictSides";
import { IS_MAC, MOD } from "../lib/platform";
import type {
  ConflictFile,
  ConflictRegion,
  ConflictSide,
  OperationStep,
  RefInfo,
  RepoOperation,
  WorkingStatus,
} from "../types";
import { Badge, ConflictMerge } from "./ConflictMerge";
import { ConflictWhole } from "./ConflictWhole";
import type { DialogSpec } from "./Dialog";
import { Icon } from "./Icon";

/** Asks for the resolver to open, on a file or wherever it was. */
export interface ResolveRequest {
  file: string | null;
}

interface Props {
  repoPath: string;
  status: WorkingStatus;
  refs: RefInfo[];
  /** Set while the resolver is on screen. A new one moves it to its file. */
  request: ResolveRequest | null;
  onClose: () => void;
  /** Refreshes status after a change. */
  onChanged: () => Promise<void>;
  /** Continues, skips a commit of, or aborts the operation. */
  onStep: (step: OperationStep) => void;
  /** Another git operation is running; the buttons wait for it. */
  gitBusy: boolean;
  /** Runs a change under the app's git operation lock, held through the refresh after it. */
  withLock: (label: string, change: () => Promise<string | void>) => Promise<string | void>;
  onConfirm: (spec: DialogSpec) => void;
  /** Counts the times files may have changed on disk. */
  filesVersion: number;
  /** The repository's tab is on screen. */
  active: boolean;
}

/** What's been chosen for a file: its lines, or a side whole. */
type Choice = { lines: Resolution } | { whole: ConflictSide | null };

interface FileState {
  data: ConflictFile;
  choice: Choice;
  /** The choice as first shown or last saved; any other isn't saved yet. */
  saved: Choice;
  past: Choice[];
  future: Choice[];
  /** The conflict on screen, counting from 0. */
  current: number;
  /** Counts the times the file was read anew, so its view starts over. */
  version: number;
  /** Changed on disk while there were unsaved choices; this is how it is now. */
  newer: ConflictFile | null;
  error: string | null;
}

/** The file's regions if its lines can be mixed: both sides have it, as text. */
const mixable = (data: ConflictFile): ConflictRegion[] | null => (data.inOurs && data.inTheirs ? data.regions : null);

function fresh(data: ConflictFile, version = 0): FileState {
  const regions = mixable(data);
  const choice: Choice = regions ? { lines: initial(regions) } : { whole: null };
  return {
    data,
    choice,
    saved: choice,
    past: [],
    future: [],
    current: 0,
    version,
    newer: null,
    error: null,
  };
}

const unsaved = (state: FileState | undefined): boolean => state !== undefined && state.choice !== state.saved;

/** What's kept for a file. Paths can be named like an object's own methods. */
const of = <T,>(all: Record<string, T>, path: string): T | undefined =>
  Object.prototype.hasOwnProperty.call(all, path) ? all[path] : undefined;

/** How many of a file's conflicts are open, of how many. */
function progress({ data, choice }: FileState): { open: number; total: number } {
  const regions = mixable(data);
  if (regions && "lines" in choice) {
    return { open: openCount(regions, choice.lines), total: conflictIndexes(regions).length };
  }
  return { open: "whole" in choice && choice.whole ? 0 : 1, total: 1 };
}

/** Typing in bursts closer together than this undoes as one change. */
const TYPING_PAUSE = 1000;

/** Files read ahead, to show how many conflicts each has. */
const READ_AHEAD = 50;

/**
 * Resolves the files a merge, rebase, cherry-pick, revert or stash left in
 * conflict. It stays mounted while there's something to resolve, so going
 * back to the graph keeps what was chosen.
 */
export function ConflictResolver({
  repoPath,
  status,
  refs,
  request,
  onClose,
  onChanged,
  onStep,
  gitBusy,
  withLock,
  onConfirm,
  filesVersion,
  active,
}: Props) {
  const op: RepoOperation | null = status.operation;
  const statusRef = useRef(status);
  statusRef.current = status;
  const open = request !== null;
  const conflicted = useMemo(() => new Set(status.conflicted.map((e) => e.path)), [status.conflicted]);
  /** Every file seen in conflict, resolved since or not, in order. */
  const [seen, setSeen] = useState<string[]>([]);
  const files = useMemo(() => {
    const all = new Set([...seen, ...conflicted]);
    return [...all].sort((a, b) => (a < b ? -1 : 1));
  }, [seen, conflicted]);
  useEffect(() => {
    if (files.length !== seen.length) setSeen(files);
  }, [files, seen]);

  const [states, setStates] = useState<Record<string, FileState>>({});
  const statesRef = useRef(states);
  statesRef.current = states;
  const update = useCallback((path: string, change: (state: FileState) => FileState) => {
    setStates((all) => {
      const state = of(all, path);
      return state ? { ...all, [path]: change(state) } : all;
    });
  }, []);

  /** Why a file couldn't be read. */
  const [unread, setUnread] = useState<Record<string, string>>({});
  /** The file on screen; null for the last screen. */
  const [at, setAt] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [share, setShare] = useState(0.55);
  const [announced, setAnnounced] = useState("");
  const locked = saving || gitBusy;

  /** The file saved last, until the status that still has it in conflict is replaced. */
  const [ahead, setAhead] = useState<{ path: string; status: WorkingStatus } | null>(null);
  const done = (path: string) =>
    (!conflicted.has(path) || (ahead?.path === path && ahead.status === status)) && !unsaved(of(states, path));

  // ---------- Reading files ----------

  /** Counts reads and saves of each file, so a read that a save overtook is dropped. */
  const reads = useRef(new Map<string, number>());
  const bump = (path: string) => {
    const n = (reads.current.get(path) ?? 0) + 1;
    reads.current.set(path, n);
    return n;
  };
  /** Reads a file. One already shown changes only if the file did. */
  const read = useCallback(
    async (path: string) => {
      const n = bump(path);
      try {
        const data = await conflictFile(repoPath, path);
        if (reads.current.get(path) !== n) return;
        setUnread((all) =>
          of(all, path) !== undefined ? Object.fromEntries(Object.entries(all).filter(([p]) => p !== path)) : all,
        );
        setStates((all) => {
          const old = of(all, path);
          if (old?.data.fingerprint === data.fingerprint) {
            return old.newer ? { ...all, [path]: { ...old, newer: null } } : all;
          }
          if (old && unsaved(old)) return { ...all, [path]: { ...old, newer: data } };
          return { ...all, [path]: fresh(data, (old?.version ?? -1) + 1) };
        });
      } catch (e) {
        if (reads.current.get(path) !== n) return;
        setUnread((all) => ({ ...all, [path]: String(e) }));
      }
    },
    [repoPath],
  );

  // The file on screen is read again whenever it may have changed.
  useEffect(() => {
    if (open && at) void read(at);
  }, [open, at, filesVersion, read]);

  // The others are read one at a time, for the counts in the list.
  const waiting = open
    ? files.slice(0, READ_AHEAD).find((f) => f !== at && !of(states, f) && !of(unread, f))
    : undefined;
  useEffect(() => {
    if (waiting) void read(waiting);
  }, [waiting, read]);

  // ---------- Moving between files ----------

  const firstLeft = (after?: string, except?: string) => {
    const left = files.filter((f) => f !== except && !done(f));
    return left.find((f) => after !== undefined && f > after) ?? left[0] ?? null;
  };
  const latestLeft = useRef(firstLeft);
  latestLeft.current = firstLeft;
  const [asked, setAsked] = useState<ResolveRequest | null>(null);
  if (request && request !== asked) {
    setAsked(request);
    if (request.file && files.includes(request.file)) setAt(request.file);
  }
  // Not on a file: on the first one left, if any.
  const start = open && at === null && !saving ? firstLeft() : null;
  if (start) setAt(start);

  // ---------- Choosing ----------

  const state = at ? of(states, at) : undefined;
  const unreadable = at ? of(unread, at) : undefined;
  const typedAt = useRef<{ path: string; time: number } | null>(null);

  const choose = (choice: Choice, typing = false) => {
    if (!at) return;
    const now = Date.now();
    const burst = typing && typedAt.current?.path === at && now - typedAt.current.time < TYPING_PAUSE;
    typedAt.current = typing ? { path: at, time: now } : null;
    update(at, (s) => ({
      ...s,
      choice,
      past: burst && s.past.length > 0 ? s.past : [...s.past, s.choice],
      future: [],
      error: null,
    }));
  };
  const undo = () => {
    typedAt.current = null;
    if (!at) return;
    update(at, (s) =>
      s.past.length === 0
        ? s
        : { ...s, choice: s.past[s.past.length - 1], past: s.past.slice(0, -1), future: [s.choice, ...s.future] },
    );
  };
  const redo = () => {
    typedAt.current = null;
    if (!at) return;
    update(at, (s) =>
      s.future.length === 0 ? s : { ...s, choice: s.future[0], past: [...s.past, s.choice], future: s.future.slice(1) },
    );
  };

  /** Files resolved once and changed again since. Git knows only the version saved. */
  const reopened = files.filter((f) => !conflicted.has(f) && unsaved(of(states, f)));

  /** Goes back to the graph. Choices for files still in conflict wait there; changes to resolved ones wouldn't. */
  const close = () => {
    if (reopened.length === 0) return onClose();
    const [it, stays] = reopened.length === 1 ? [reopened[0], "It stays"] : [`${reopened.length} files`, "They stay"];
    onConfirm({
      title: "Leave without saving?",
      message: `Your latest changes to ${it} aren't saved. ${stays} as in your folder now.`,
      confirmLabel: "Leave",
      danger: true,
      onConfirm: () => {
        for (const path of reopened) update(path, (s) => ({ ...s, choice: s.saved, future: [], newer: null }));
        onClose();
      },
    });
  };

  const startOver = (path: string) =>
    update(path, (s) => (s.newer ? fresh(s.newer, s.version + 1) : { ...s, choice: s.saved, past: [], future: [] }));

  // ---------- Saving ----------

  /** Runs a change to the file on screen, then opens the next one to settle. It gives the new fingerprint, or null if it staged the file as it is. */
  async function settle(path: string, label: string, change: () => Promise<string | null>) {
    // What's saved, whatever is chosen while that runs.
    const choice = of(statesRef.current, path)?.choice;
    setSaving(true);
    try {
      const problem = await withLock(label, async () => {
        bump(path);
        try {
          const fingerprint = await change();
          bump(path);
          update(path, (s) => {
            const now = { ...s, newer: null, error: null };
            if (fingerprint !== null) {
              return { ...now, data: { ...s.data, fingerprint }, saved: choice ?? s.choice };
            }
            // Staged as it is, whichever side was picked before.
            const saved: Choice = { whole: null };
            return s.choice === choice
              ? { ...now, saved, choice: saved, past: [...s.past, s.choice] }
              : { ...now, saved };
          });
        } catch (e) {
          // It may have changed since it was read, or git changed it before failing.
          await onChanged();
          await read(path);
          return String(e);
        }
        setAhead({ path, status: statusRef.current });
        setAnnounced(`${path} is resolved`);
        const next = latestLeft.current(path, path);
        setAt((now) => (now === path ? next : now));
        await onChanged();
      });
      if (problem) update(path, (s) => ({ ...s, error: problem }));
    } finally {
      setSaving(false);
    }
  }

  const left = !at || !state ? 1 : done(at) ? 0 : progress(state).open;
  const others = at ? files.some((f) => f !== at && !done(f)) : false;

  function save() {
    if (!at || !state || state.newer || locked || left > 0) return;
    const { data, choice } = state;
    if (done(at)) return setAt(firstLeft(at, at));
    if ("lines" in choice) {
      const text = compose(data, choice.lines);
      if (text !== null) {
        void settle(at, "Saving resolution…", () => resolveConflict(repoPath, at, text, data.fingerprint));
      }
      return;
    }
    const side = choice.whole;
    if (!side) return;
    const has = side === "ours" ? data.inOurs : data.inTheirs;
    // Keeping a file the other side deleted keeps it as it is now, with any edits made in an editor.
    // One deleted by an earlier save has to come from its side again.
    const asIs =
      has && data.fingerprint !== "" && data.regions && !mixable(data) ? compose(data, initial(data.regions)) : null;
    void settle(at, "Saving resolution…", () =>
      asIs !== null
        ? resolveConflict(repoPath, at, asIs, data.fingerprint)
        : takeConflictSide(repoPath, at, side, data.fingerprint),
    );
  }

  function markResolved() {
    if (!at) return;
    onConfirm({
      title: "Mark it resolved as it is?",
      message: `Stages ${at} exactly as it is in your folder now. Any conflict markers still in it stay in.`,
      confirmLabel: "Mark resolved",
      onConfirm: () => {
        void settle(at, "Marking as resolved…", async () => {
          await stageFiles(repoPath, [at]);
          return null;
        });
      },
    });
  }

  // ---------- Keys ----------

  const keys = useRef({ save, undo, redo, close });
  keys.current = { save, undo, redo, close };
  useEffect(() => {
    if (!active || !open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || document.querySelector('[aria-modal="true"]')) return;
      const { save, undo, redo, close } = keys.current;
      const key = e.key.toLowerCase();
      if (key === "escape") return close();
      if (!(IS_MAC ? e.metaKey : e.ctrlKey) || e.altKey) return;
      if (key === "s" && !e.shiftKey) save();
      else if (key === "z") (e.shiftKey ? redo : undo)();
      else if (key === "y" && !IS_MAC) redo();
      else return;
      e.preventDefault();
    };
    // Undo from the Edit menu, which doesn't come as a key.
    const onInput = (e: InputEvent) => {
      if (e.inputType !== "historyUndo" && e.inputType !== "historyRedo") return;
      e.preventDefault();
      if (e.inputType === "historyUndo") keys.current.undo();
      else keys.current.redo();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("beforeinput", onInput);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("beforeinput", onInput);
    };
  }, [active, open]);

  const jumpRef = useRef<((conflict: number) => void) | null>(null);

  // What git called the other side, when no operation says.
  const label = useMemo(() => {
    for (const { data } of Object.values(states)) {
      for (const region of data.regions ?? []) if (region.kind === "conflict") return region.theirsLabel;
    }
    return undefined;
  }, [states]);
  const names = useMemo(() => sideNames(op, status.headBranch, refs, label), [op, status.headBranch, refs, label]);

  if (!open) return null;

  const resolved = files.filter(done).length;
  const regions = state ? mixable(state.data) : null;

  function nextOpen() {
    if (!state || !regions || !("lines" in state.choice)) return;
    const { lines } = state.choice;
    const openOnes = conflictIndexes(regions).flatMap((r, x) => (isSettled(lines[r]) ? [] : [x]));
    const next = openOnes.find((x) => x > state.current) ?? openOnes[0];
    if (next !== undefined) jumpRef.current?.(next);
  }

  return (
    <section className="resolver" aria-label="Conflict resolver">
      <header className="resolve-top">
        <button className="diff-back" onClick={close} title="Back to the commit graph. Your choices are kept.">
          <Icon name="back" size={14} strokeWidth={2.2} />
          Graph
          <kbd>Esc</kbd>
        </button>
        <span className="resolve-title">
          {resolverTitle(op, names).map((part, i) =>
            part.code ? <code key={i}>{part.text}</code> : <span key={i}>{part.text}</span>,
          )}
        </span>
        {op && op.kind !== "merge" && (
          <button
            className="resolve-btn"
            onClick={() => onStep("skip")}
            disabled={locked}
            title={`Leave out the commit the ${op.kind} stopped on`}
          >
            Skip commit
          </button>
        )}
        {op && (
          <button className="resolve-btn abort" onClick={() => onStep("abort")} disabled={locked}>
            Abort {op.kind}
          </button>
        )}
      </header>

      <nav className="resolve-files" aria-label="Files in conflict">
        <header>
          <strong>Conflicted files</strong>
          <span className="muted">
            {resolved} of {files.length}
          </span>
          <div className="resolve-progress">
            <i style={{ width: `${(resolved / Math.max(files.length, 1)) * 100}%` }} />
          </div>
        </header>
        <ul>
          {files.map((path) => (
            <FileItem
              key={path}
              path={path}
              state={of(states, path)}
              done={done(path)}
              current={path === at}
              onOpen={() => setAt(path)}
            />
          ))}
        </ul>
      </nav>

      <div className="resolve-work">
        {at === null ? (
          <div className="resolve-finish">
            <h1>Every conflict is settled</h1>
            <p className="muted">
              {op
                ? "Open any file on the left to look it over or change your mind."
                : "The files are staged, ready to commit."}
            </p>
            <ul>
              {files.map((path) => (
                <li key={path}>
                  <Mark kind="done" />
                  <span className="resolve-cut">{path}</span>
                  <Outcome state={of(states, path)} />
                </li>
              ))}
            </ul>
            {op ? (
              <button className="resolve-btn go" onClick={() => onStep("continue")} disabled={locked}>
                {finishLabel(op)}
              </button>
            ) : (
              <button className="resolve-btn go" onClick={onClose}>
                Back to the graph
              </button>
            )}
          </div>
        ) : (
          <>
            <div className="resolve-filebar">
              <strong className="resolve-cut" title={at}>
                {at}
              </strong>
              {state &&
                (left > 0 ? (
                  regions && (
                    <button className="link resolve-left" onClick={nextOpen} title="Go to the next one">
                      {left} conflict{left === 1 ? "" : "s"} left
                    </button>
                  )
                ) : (
                  <span className="resolve-ready">{done(at) ? "Saved" : "Ready to save"}</span>
                ))}
              <button
                className="resolve-btn icon-only"
                onClick={undo}
                disabled={!state?.past.length}
                aria-label="Undo"
                title={`Undo (${MOD}Z)`}
              >
                <Icon name="undo" size={16} />
              </button>
              <button
                className="resolve-btn icon-only"
                onClick={redo}
                disabled={!state?.future.length}
                aria-label="Redo"
                title={`Redo (${IS_MAC ? "⇧⌘" : "Ctrl+Shift+"}Z)`}
              >
                <Icon name="redo" size={16} />
              </button>
              <button
                className="resolve-btn go"
                onClick={save}
                disabled={!state || state.newer !== null || left > 0 || locked}
                title={
                  left > 0
                    ? regions
                      ? "Settle every conflict first"
                      : "Choose a version first"
                    : `Save the file and mark it resolved (${MOD}S)`
                }
              >
                {done(at) ? (others ? "Open next file" : "Finish") : others ? "Save and open next" : "Save and finish"}
              </button>
            </div>
            {state?.newer && (
              <div className="resolve-notice" role="alert">
                <span>
                  This file changed on disk, perhaps in another editor. Your choices here were for how it was.
                </span>
                <button className="resolve-btn" onClick={() => startOver(at)} disabled={locked}>
                  Start over with the new version
                </button>
              </div>
            )}
            {state && !state.newer && (state.error ?? unreadable) && (
              <div className="resolve-notice" role="alert">
                <span>{state.error ?? unreadable}</span>
              </div>
            )}
            {!state ? (
              unreadable ? (
                <div className="resolve-empty" role="alert">
                  <p>{unreadable}</p>
                  <button className="resolve-btn" onClick={() => void read(at)}>
                    Try again
                  </button>
                </div>
              ) : (
                <p className="resolve-empty muted">Reading {at}…</p>
              )
            ) : regions && "lines" in state.choice ? (
              <ConflictMerge
                key={`${at} ${state.version}`}
                regions={regions}
                resolution={state.choice.lines}
                names={names}
                current={state.current}
                onCurrent={(current) => update(at, (s) => (s.current === current ? s : { ...s, current }))}
                onChange={(lines, typing) => choose({ lines }, typing)}
                share={share}
                onShare={setShare}
                jumpRef={jumpRef}
                active={active}
              />
            ) : (
              <ConflictWhole
                repoPath={repoPath}
                key={`${at} ${state.version}`}
                data={state.data}
                names={names}
                chosen={"whole" in state.choice ? state.choice.whole : null}
                onChoose={(whole) => choose({ whole })}
                onMarkResolved={conflicted.has(at) ? markResolved : undefined}
                busy={locked}
              />
            )}
          </>
        )}
      </div>
      <span className="visually-hidden" role="status">
        {announced}
      </span>
    </section>
  );
}

function Mark({ kind }: { kind: "open" | "ready" | "done" }) {
  return (
    <span className={`resolve-state ${kind}`}>
      {kind === "done" && <Icon name="check" size={10} strokeWidth={3} />}
    </span>
  );
}

function FileItem({
  path,
  state,
  done,
  current,
  onOpen,
}: {
  path: string;
  state: FileState | undefined;
  done: boolean;
  current: boolean;
  onOpen: () => void;
}) {
  const cut = path.lastIndexOf("/");
  const { open, total } = state ? progress(state) : { open: 1, total: 1 };
  const says = done
    ? "resolved"
    : !state
      ? "in conflict"
      : open > 0
        ? `${open} conflict${open === 1 ? "" : "s"} left`
        : "settled, not saved yet";
  return (
    <li>
      <button
        className="resolve-file"
        aria-current={current}
        aria-label={`${path}, ${says}`}
        title={`${path}: ${says}`}
        onClick={onOpen}
      >
        <Mark kind={done ? "done" : open > 0 ? "open" : "ready"} />
        <span className="resolve-names">
          <span>{path.slice(cut + 1)}</span>
          {cut > 0 && <span className="muted">{path.slice(0, cut)}</span>}
        </span>
        {!done && state && mixable(state.data) && total > 0 && (
          <span className="muted resolve-n">
            {total - open}/{total}
          </span>
        )}
      </button>
    </li>
  );
}

/** How a file was settled, for the last screen. */
function Outcome({ state }: { state: FileState | undefined }) {
  // Only what was saved from here is known.
  if (!state || state.past.length === 0) return <span className="muted">Resolved outside this view</span>;
  const { data, choice } = state;
  if ("whole" in choice) {
    if (!choice.whole) return <span className="muted">Marked resolved</span>;
    const has = choice.whole === "ours" ? data.inOurs : data.inTheirs;
    return (
      <span className="resolve-makeup">
        <Badge side={choice.whole} />
        {has ? "Whole file" : "Deleted"}
      </span>
    );
  }
  const rows = conflictIndexes(data.regions ?? []).flatMap((i) => choice.lines[i].rows);
  const from = SIDES.filter((side) => rows.some((r) => r.from === side));
  const typed = choice.lines.some((part) => part.rows.some((r) => r.from === "typed"));
  return (
    <span className="resolve-makeup">
      {from.map((side) => (
        <Badge key={side} side={side} />
      ))}
      {typed ? "Typed" : from.length === 0 ? "Lines removed" : null}
    </span>
  );
}
