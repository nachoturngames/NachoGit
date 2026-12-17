import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  applyHunks,
  commitFileDiff,
  discardFiles,
  discardHunks,
  rangeFileDiff,
  stageFiles,
  unstageFiles,
  workingFileDiff,
} from "../api";
import { linesBetween, useDiffLayout } from "../lib/diffLayout";
import { discardPrompt } from "../lib/discard";
import { shortId } from "../lib/format";
import { imageType } from "../lib/images";
import { formatSize } from "../lib/lfs";
import type { DiffTarget, FileDiff, FileView, Hunk, HunkPick } from "../types";
import { useIgnoreWhitespace } from "../lib/whitespace";
import { useHighlight } from "../useHighlight";
import type { DialogSpec } from "./Dialog";
import { DiffLayoutButton } from "./DiffLayoutButton";
import { HunkLines } from "./HunkLines";
import { Icon } from "./Icon";
import { ImageDiff } from "./ImageDiff";
import { TabActive } from "./TabActive";
import { WhitespaceButton } from "./WhitespaceButton";

interface Props {
  repoPath: string;
  target: DiffTarget;
  onClose: () => void;
  /** Called after anything is staged or unstaged, so status can refresh. */
  onChanged: () => Promise<void>;
  /** Another git operation is running; staging buttons are disabled. */
  gitBusy: boolean;
  /** Runs a change under the app's git operation lock, held through the refresh after it. */
  withLock: (label: string, change: () => Promise<string | void>) => Promise<string | void>;
  /** Opens a confirmation dialog. */
  onConfirm: (spec: DialogSpec) => void;
  /** Opens the file's history or blame; offered in the header when given. */
  onFileView?: (view: FileView) => void;
  /** Shown inside another view: no header, and Esc is left to that view. */
  embedded?: boolean;
  /** Changes when the files may have, so a diff of them is read again. */
  filesVersion?: number;
  /** Opens the submodule at this path in a tab; offered for a submodule's diff when given. */
  onOpenSubmodule?: (path: string) => void;
}

/** Selected line indices per hunk id. */
type Selection = Map<string, Set<number>>;

export function DiffView({
  repoPath,
  target,
  onClose,
  onChanged,
  gitBusy,
  withLock,
  onConfirm,
  onFileView,
  embedded = false,
  filesVersion = 0,
  onOpenSubmodule,
}: Props) {
  const [diff, setDiff] = useState<FileDiff | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [selection, setSelection] = useState<Selection>(new Map());
  // Last clicked line, the anchor for shift-click ranges.
  const [anchor, setAnchor] = useState<{ hunk: string; line: number } | null>(null);

  const ignoreSpace = useIgnoreWhitespace();
  const fetchDiff = useCallback(
    () =>
      target.kind === "working"
        ? workingFileDiff(repoPath, target.file, target.oldFile, target.source, ignoreSpace)
        : target.kind === "range"
          ? rangeFileDiff(repoPath, target.from, target.to, target.file, target.oldFile, ignoreSpace)
          : commitFileDiff(repoPath, target.id, target.file, target.oldFile, ignoreSpace),
    [repoPath, target, ignoreSpace],
  );

  // The version of the files that's on screen, and the one there is now.
  const readVersion = useRef(filesVersion);
  const latestVersion = useRef(filesVersion);
  latestVersion.current = filesVersion;

  // Reads can finish out of order. One counts unless a later one was shown
  // already, or it was for another file.
  const reads = useRef({ started: 0, shown: 0 });
  const startRead = useCallback(() => {
    const read = ++reads.current.started;
    const version = latestVersion.current;
    /** Whether to show what was read; call it once, when it's there. */
    return () => {
      if (read <= reads.current.shown) return false;
      reads.current.shown = read;
      readVersion.current = version;
      return true;
    };
  }, []);

  const reload = useCallback(async () => {
    const accept = startRead();
    try {
      const next = await fetchDiff();
      if (!accept()) return;
      setDiff(next);
      setError(null);
    } catch (e) {
      if (!accept()) return;
      setError(String(e));
    }
    setSelection(new Map());
    setAnchor(null);
  }, [fetchDiff, startRead]);
  const latestReload = useRef(reload);
  latestReload.current = reload;

  useEffect(() => {
    const accept = startRead();
    const { current: all } = reads;
    setDiff(null);
    setError(null);
    setSelection(new Map());
    setAnchor(null);
    fetchDiff()
      .then((d) => accept() && setDiff(d))
      .catch((e) => accept() && setError(String(e)));
    return () => {
      all.shown = all.started;
    };
  }, [fetchDiff, startRead]);

  // Something else may have changed the file. Read it again without blanking
  // the view, and keep the picked lines of every hunk that's still the same.
  const kind = target.kind;
  useEffect(() => {
    // Read once `busy` clears, if staging didn't read it by then.
    if (readVersion.current === filesVersion || kind !== "working" || busy) return;
    const accept = startRead();
    fetchDiff()
      .then((next) => {
        if (!accept()) return;
        setError(null);
        setDiff((shown) => (JSON.stringify(shown) === JSON.stringify(next) ? shown : next));
        const hunks = new Set(next.hunks.map((h) => h.id));
        setSelection((picked) =>
          [...picked.keys()].every((id) => hunks.has(id))
            ? picked
            : new Map([...picked].filter(([id]) => hunks.has(id))),
        );
        setAnchor((a) => (a && !hunks.has(a.hunk) ? null : a));
      })
      .catch((e) => accept() && setError(String(e)));
  }, [filesVersion, kind, busy, fetchDiff, startRead]);

  const active = useContext(TabActive);
  useEffect(() => {
    if (!active || embedded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Or macOS takes the window out of full screen too.
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, active, embedded]);

  const working = target.kind === "working" ? target : null;
  const staging = working !== null && working.source !== "staged";
  const canPickLines = working !== null && diff !== null && diff.lineOps;
  // A pointer's lines aren't lines of the file it stands for, so they're left
  // out; when only one side is a pointer (a file moved into or out of LFS),
  // the other side's lines still show.
  const hunks = useMemo(() => {
    const all = diff?.hunks ?? [];
    const pointerLines = diff?.lfs ? (diff.lfs.old ? (diff.lfs.new ? "all" : "del") : "add") : null;
    if (!pointerLines) return all;
    if (pointerLines === "all") return [];
    return all
      .map((h) => ({ ...h, lines: h.lines.filter((l) => l.kind !== pointerLines) }))
      .filter((h) => h.lines.length > 0);
  }, [diff]);
  const rowsBefore = useMemo(() => {
    const before = [0];
    for (const h of hunks) before.push(before[before.length - 1] + h.lines.length);
    return before;
  }, [hunks]);
  const kinds = useHighlight(target.file, hunks);
  // A conflict's diff has several old sides, which don't fit on one.
  const chosenLayout = useDiffLayout();
  const layout = diff?.conflict ? "unified" : chosenLayout;

  const isImage =
    (imageType(target.file) ?? imageType(target.oldFile ?? "")) !== null &&
    diff !== null &&
    !diff.conflict &&
    !diff.submodule &&
    (diff.binary || diff.hunks.length > 0);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    try {
      const problem = await withLock("Updating changes…", async () => {
        try {
          await action();
        } catch (e) {
          return String(e);
        }
        await onChanged();
        // Whitespace may have been turned on or off while this ran.
        await latestReload.current();
      });
      if (problem) setError(problem);
    } finally {
      setBusy(false);
    }
  }

  function applyHunk(hunk: Hunk) {
    if (!working) return;
    const picked = selection.get(hunk.id);
    const pick: HunkPick = { id: hunk.id, lines: picked && picked.size > 0 ? [...picked] : null };
    void run(() => applyHunks(repoPath, working.file, working.source, [pick]));
  }

  function wholeFile() {
    if (!working) return;
    const files = working.oldFile ? [working.oldFile, working.file] : [working.file];
    void run(() => (staging ? stageFiles(repoPath, files) : unstageFiles(repoPath, files)));
  }

  /** Asks, then throws away the whole file's unstaged changes, or with `hunk` just its picked lines. */
  function confirmDiscard(hunk?: Hunk) {
    if (!working) return;
    const file = working.file;
    let picks: HunkPick[] | null = null;
    let prompt = discardPrompt([
      { path: file, oldPath: null, status: working.source === "untracked" ? "untracked" : "modified" },
    ]);
    if (hunk) {
      const picked = selection.get(hunk.id);
      const count = picked?.size ?? 0;
      picks = [{ id: hunk.id, lines: count > 0 ? [...(picked ?? [])] : null }];
      prompt = {
        title: count > 0 ? `Discard ${count} line${count === 1 ? "" : "s"}?` : "Discard this hunk?",
        message: `${count > 0 ? "The picked lines" : "This hunk"} will go back to how ${file} is staged. This can't be undone.`,
        confirmLabel: "Discard",
      };
    }
    onConfirm({
      ...prompt,
      danger: true,
      onConfirm: () =>
        withLock("Discarding changes…", async () => {
          try {
            if (picks) await discardHunks(repoPath, file, picks);
            else await discardFiles(repoPath, [file]);
          } catch (e) {
            // Git may have changed the file before it failed.
            await onChanged();
            await reload();
            return String(e);
          }
          await onChanged();
          // A deleted file has no diff left to show.
          if (picks) await reload();
          else onClose();
        }),
    });
  }

  function toggleLine(hunk: Hunk, line: number, shift: boolean) {
    if (!canPickLines || hunk.lines[line].kind === "context") return;
    const next = new Map(selection);
    const set = new Set(next.get(hunk.id));
    if (shift && anchor?.hunk === hunk.id) {
      for (const i of linesBetween(hunk.lines, anchor.line, line, layout)) set.add(i);
    } else if (set.has(line)) {
      set.delete(line);
    } else {
      set.add(line);
    }
    next.set(hunk.id, set);
    setSelection(next);
    setAnchor({ hunk: hunk.id, line });
  }
  // The same function every time, so picking a line redraws only its hunk.
  const toggleRef = useRef(toggleLine);
  toggleRef.current = toggleLine;
  const onLine = useCallback((hunk: Hunk, line: number, shift: boolean) => toggleRef.current(hunk, line, shift), []);

  const sourceLabel =
    target.kind === "commit"
      ? `commit ${shortId(target.id)}`
      : target.kind === "range"
        ? `${shortId(target.from)} → ${shortId(target.to)}`
        : target.source === "staged"
          ? "Staged changes"
          : target.source === "untracked"
            ? "New file"
            : "Unstaged changes";
  const verb = staging ? "Stage" : "Unstage";
  // A file new in the working folder has no past yet, and a renamed one has
  // its past under its old name. A deleted one, where every line is a removal,
  // has no lines left to blame; a cut-short diff can't tell.
  const status = working?.status;
  const isNew = working !== null && (working.source === "untracked" || status === "added");
  const hasHistory = !isNew;
  const historyFile = working && (status === "renamed" || status === "copied") ? working.oldFile : null;
  const blameRev = target.kind === "commit" ? target.id : target.kind === "range" ? target.to : null;
  const deleted =
    status === "deleted" ||
    (diff !== null &&
      !diff.truncated &&
      diff.hunks.length > 0 &&
      diff.hunks.every((h) => h.lines.every((l) => l.kind === "del")));
  const inHeadUnderName = !working || !(status === "renamed" || status === "copied");
  const canBlame = hasHistory && inHeadUnderName && diff !== null && !diff.binary && !deleted;

  return (
    <div className={`diff-view${embedded ? " embedded" : ""}`}>
      {!embedded && (
        <header className="diff-header">
          <button className="diff-back" onClick={onClose} title="Back to the commit graph (Esc)">
            <Icon name="back" size={14} strokeWidth={2.2} />
            Graph
            <kbd>Esc</kbd>
          </button>
          <div className="diff-title">
            <span className="diff-path" title={target.file}>
              {target.oldFile && <span className="muted">{target.oldFile} → </span>}
              {target.file}
            </span>
            <span className="muted">{sourceLabel}</span>
          </div>
          <WhitespaceButton />
          <DiffLayoutButton />
          {onFileView && hasHistory && (
            <>
              <button
                className="header-btn"
                onClick={() => onFileView({ file: target.file, historyFile, mode: "history", rev: null })}
                title="The commits that changed this file"
              >
                History
              </button>
              <button
                className="header-btn"
                disabled={!canBlame}
                onClick={() => onFileView({ file: target.file, historyFile, mode: "blame", rev: blameRev })}
                title={
                  blameRev
                    ? "Which commit last changed each line, as of this commit"
                    : "Which commit last changed each line"
                }
              >
                Blame
              </button>
            </>
          )}
          {staging && (
            <button className="discard-btn" onClick={() => confirmDiscard()} disabled={busy || gitBusy}>
              {working?.source === "untracked" ? "Delete file" : "Discard file"}
            </button>
          )}
          {working && (
            <button className={staging ? "stage-btn" : "unstage-btn"} onClick={wholeFile} disabled={busy || gitBusy}>
              {verb} file
            </button>
          )}
        </header>
      )}

      <div
        className="diff-body"
        // Dragging over one side of a side-by-side diff selects text on that side only.
        onMouseDownCapture={(e) => {
          const cell = (e.target as Element).closest(".split td");
          e.currentTarget.dataset.side = cell?.classList.contains("left") ? "left" : cell ? "right" : "";
        }}
      >
        {error && <p className="diff-message error">{error}</p>}
        {!diff && !error && <p className="diff-message muted">Loading…</p>}
        {diff && diff.binary && !isImage && <p className="diff-message muted">Binary file; no text diff to show.</p>}
        {diff?.conflict && (
          <p className="diff-message muted">
            {diff.hunks.length > 0
              ? "Unresolved conflict: the working file compared with both sides."
              : "Unresolved conflict with no text diff to show, for example because one side deleted the file."}
          </p>
        )}
        {diff?.modeChange && (
          <p className="diff-message muted">
            Mode changed from {diff.modeChange.old} to {diff.modeChange.new}.
            {working && diff.lineOps && ` Hunks and lines leave it out; ${verb.toLowerCase()} the file to include it.`}
          </p>
        )}
        {diff?.submodule && (
          <SubmoduleMove change={diff.submodule} onOpen={onOpenSubmodule && (() => onOpenSubmodule(diff.path))} />
        )}
        {diff?.lfs && <LfsNote change={diff.lfs} />}
        {isImage && (
          <ImageDiff
            repoPath={repoPath}
            target={target}
            diff={diff}
            filesVersion={target.kind === "working" ? filesVersion : 0}
          />
        )}
        {diff && !diff.binary && !diff.conflict && !diff.modeChange && diff.hunks.length === 0 && (
          <p className="diff-message muted">
            {ignoreSpace ? "No changes here other than in whitespace." : "No changes left here."}
          </p>
        )}
        {diff && working && !diff.conflict && !diff.lineOps && diff.hunks.length > 0 && (
          <p className="diff-message muted">
            {ignoreSpace
              ? `To ${verb.toLowerCase()} hunks or lines, show changes in whitespace too.`
              : `This file can only be ${staging ? "staged" : "unstaged"} as a whole.`}
          </p>
        )}
        {!diff?.submodule &&
          hunks.map((hunk, n) => {
            const picked = selection.get(hunk.id);
            const count = picked?.size ?? 0;
            return (
              <section key={hunk.id} className="hunk">
                <div className="hunk-header">
                  <code>{hunk.header}</code>
                  {canPickLines && (
                    <span className="hunk-actions">
                      {staging && (
                        <button className="discard-btn" onClick={() => confirmDiscard(hunk)} disabled={busy || gitBusy}>
                          {count > 0 ? `Discard ${count} line${count === 1 ? "" : "s"}` : "Discard hunk"}
                        </button>
                      )}
                      <button
                        className={staging ? "stage-btn" : "unstage-btn"}
                        onClick={() => applyHunk(hunk)}
                        disabled={busy || gitBusy}
                      >
                        {count > 0 ? `${verb} ${count} line${count === 1 ? "" : "s"}` : `${verb} hunk`}
                      </button>
                    </span>
                  )}
                </div>
                <HunkLines
                  hunk={hunk}
                  layout={layout}
                  kinds={kinds.get(hunk.id)}
                  picked={picked}
                  pickable={canPickLines}
                  onLine={onLine}
                  rowsBefore={rowsBefore[n]}
                />
              </section>
            );
          })}
        {diff?.truncated && <p className="diff-message muted">Diff cut short: it's too long to show in full.</p>}
        {canPickLines && diff && diff.hunks.length > 0 && (
          <p className="diff-hint muted">Click changed lines to pick them; shift-click picks a range.</p>
        )}
      </div>
    </div>
  );
}

/** A submodule's change, said in words: its two `Subproject commit` lines aren't lines of a file. */
function SubmoduleMove({ change, onOpen }: { change: NonNullable<FileDiff["submodule"]>; onOpen?: () => void }) {
  const { old, new: next, dirty } = change;
  return (
    <div className="diff-message submodule-move">
      <p>
        {old && next && old !== next ? (
          <>
            Submodule moved from <code>{shortId(old)}</code> to <code>{shortId(next)}</code>.
          </>
        ) : next && !old ? (
          <>
            Submodule added at <code>{shortId(next)}</code>.
          </>
        ) : old && !next ? (
          <>
            Submodule removed. It was at <code>{shortId(old)}</code>.
          </>
        ) : (
          <>Submodule at {next ? <code>{shortId(next)}</code> : "an unknown commit"}.</>
        )}
        {dirty && " It also has changed or untracked files inside, which this repository doesn't record."}
      </p>
      {onOpen && (
        <button className="secondary" onClick={onOpen}>
          Open submodule
        </button>
      )}
    </div>
  );
}

/** A Git LFS file's change, said in words: the pointer's lines aren't lines of the file it stands for. */
function LfsNote({ change }: { change: NonNullable<FileDiff["lfs"]> }) {
  const { old, new: next } = change;
  const size = (o: { size: number; oid: string }) => (
    <span title={`SHA-256 ${o.oid}`}>
      <strong>{formatSize(o.size)}</strong>
    </span>
  );
  return (
    <p className="diff-message muted">
      {old && next ? (
        old.oid === next.oid ? (
          <>Large file stored with Git LFS, {size(next)}, unchanged.</>
        ) : (
          <>
            Large file stored with Git LFS, changed from {size(old)} to {size(next)}.
          </>
        )
      ) : next ? (
        <>Large file stored with Git LFS, {size(next)}.</>
      ) : old ? (
        <>Large file that was stored with Git LFS, {size(old)}.</>
      ) : null}
    </p>
  );
}
