import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RefInfo, RepoSnapshot, StashInfo } from "../types";
import type { CiFeed } from "../lib/ci";
import { laneColor } from "../lib/colors";
import { fullDate, remoteBranchName, shortId, shortTime } from "../lib/format";
import { GRAPH_PAD, GraphIndex, LANE_W, ROW_H, drawGraph } from "../lib/graph";
import { ThemeContext } from "../lib/theme";
import { CiMark } from "./CiMark";
import { Icon } from "./Icon";

const OVERSCAN = 10;
const HEADER_H = 28;
const REFS_W = 160;
const MIN_REFS_W = 90;
const MAX_REFS_W = 420;
const REFS_W_KEY = "nachogit.refsWidth";
const DEFAULT_LANES = 8;
const MIN_GRAPH_W = 60;
const CI_W = 20;
const AUTHOR_W = 120;
const DATE_W = 84;
const SHA_W = 72;
/** How wide the messages should at least be for the author or the id to show as well. */
const ROOMY_MESSAGE_W = 200;

interface Props {
  repo: RepoSnapshot;
  /** Uncommitted changes, shown as a WIP row above everything else. Null when clean. */
  wip: { added: number; modified: number; deleted: number } | null;
  /**
   * Selected display row. Display rows count the WIP row when there is one,
   * so with a WIP row commit `i` is display row `i + 1`.
   */
  selected: number;
  onSelect: (displayRow: number) => void;
  /** Bump `nonce` to scroll display row `index` into view. */
  scrollRequest: { index: number; nonce: number; focus?: boolean } | null;
  /** Double-click on a ref badge: check it out. */
  onCheckoutRef: (ref: RefInfo) => void;
  onRefMenu: (e: React.MouseEvent, ref: RefInfo) => void;
  /** Right-click on a commit row; `index` is the commit's index, not the display row. */
  onCommitMenu: (e: React.MouseEvent, index: number) => void;
  /** Right-click on a stash's row. */
  onStashMenu?: (e: React.MouseEvent, stash: StashInfo) => void;
  /** A press on a ref badge, which may become a drag onto another. */
  onRefDragStart?: (e: React.PointerEvent, ref: RefInfo) => void;
  /** A click on the WIP row: show the changes and get ready to commit. */
  onOpenChanges?: () => void;
  /** Marks each commit with how CI went on it. */
  ci?: CiFeed | null;
}

/** How many rows from the top of the screen to look for one that's still there after a reload. */
const ANCHOR_ROWS = 30;

const KIND_ORDER: Record<RefInfo["kind"], number> = { local: 0, remote: 1, tag: 2 };

export function CommitGraph(props: Props) {
  const { theme } = useContext(ThemeContext);
  const { repo, wip, selected, onSelect, scrollRequest } = props;
  const scrollRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewH, setViewH] = useState(600);
  const [viewW, setViewW] = useState(Infinity);
  const [graphW, setGraphW] = useState(() => defaultGraphWidth(repo.graph.width));
  const [refsW, setRefsW] = useState(savedRefsWidth);
  // The ref badges whose hidden ones are listed in a popover, if any.
  const [morePopover, setMorePopover] = useState<{ refs: RefInfo[]; x: number; y: number } | null>(null);

  const commits = repo.commits;
  const offset = wip ? 1 : 0;
  const total = commits.length + offset;
  const headRow = useMemo(
    () => (repo.headId ? commits.findIndex((c) => c.id === repo.headId) : -1),
    [commits, repo.headId],
  );
  const index = useMemo(() => new GraphIndex(repo.graph, commits.length), [repo.graph, commits.length]);

  const stashById = useMemo(() => new Map(repo.stashes.map((s) => [s.id, s])), [repo.stashes]);
  // The row of each stash, with that of the commit it was made on.
  const stashRows = useMemo(() => {
    if (repo.stashes.length === 0) return new Map<number, number>();
    const wanted = new Set(repo.stashes.flatMap((s) => [s.id, s.base]));
    const at = new Map<string, number>();
    commits.forEach((c, i) => wanted.has(c.id) && at.set(c.id, i));
    return new Map(
      repo.stashes.flatMap((s): [number, number][] => {
        const row = at.get(s.id);
        return row === undefined || !commits[row].stash ? [] : [[row, at.get(s.base) ?? -1]];
      }),
    );
  }, [commits, repo.stashes]);

  const refsByCommit = useMemo(() => {
    const map = new Map<string, RefInfo[]>();
    for (const r of repo.refs) {
      const list = map.get(r.target);
      if (list) list.push(r);
      else map.set(r.target, [r]);
    }
    // The checked-out branch leads, so it's never the one hidden behind "+N".
    const rank = (r: RefInfo) => (r.kind === "local" && r.short === repo.headBranch ? -1 : KIND_ORDER[r.kind]);
    for (const list of map.values()) {
      list.sort((a, b) => rank(a) - rank(b) || a.short.localeCompare(b.short));
    }
    return map;
  }, [repo.refs, repo.headBranch]);

  // Fit the graph column to the repository, until it's been resized by hand.
  const resizedIn = useRef<string | null>(null);
  useEffect(() => {
    if (resizedIn.current !== repo.path) setGraphW(defaultGraphWidth(repo.graph.width));
  }, [repo.path, repo.graph.width]);

  // New commits come in above the ones being read. Scrolled down, keep those
  // where they are on screen; at the top, let the new ones show.
  const shown = useRef({ path: repo.path, commits, offset });
  const scrolledTo = useRef(scrollTop);
  scrolledTo.current = scrollTop;
  useLayoutEffect(() => {
    const before = shown.current;
    shown.current = { path: repo.path, commits, offset };
    const el = scrollRef.current;
    if (!el || before.path !== repo.path || (before.commits === commits && before.offset === offset)) return;
    // With fewer rows than before, the browser may have scrolled up already to
    // stay within them. Go by where it was.
    const clamped = el.scrollTop >= el.scrollHeight - el.clientHeight;
    const from = clamped ? Math.max(el.scrollTop, scrolledTo.current) : el.scrollTop;
    const top = Math.floor(from / ROW_H);
    if (top === 0) return;
    // The first row on screen may be a commit that's gone, after a rebase say.
    const first = Math.max(0, top - before.offset);
    const visible = before.commits.slice(first, top - before.offset + ANCHOR_ROWS);
    const ids = new Set(visible.map((c) => c.id));
    const rows = new Map<string, number>();
    commits.forEach((c, i) => ids.has(c.id) && rows.set(c.id, i + offset));
    const anchor = visible.findIndex((c) => rows.has(c.id));
    if (anchor < 0) return;
    const moved = rows.get(visible[anchor].id)! - (first + before.offset + anchor);
    if (moved === 0) return;
    el.scrollTop = from + moved * ROW_H;
    setScrollTop(el.scrollTop);
  }, [repo.path, commits, offset]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      setViewH(el.clientHeight - HEADER_H);
      setViewW(el.clientWidth);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const start = Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN);
  const end = Math.min(total, Math.ceil((scrollTop + viewH) / ROW_H) + OVERSCAN);

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const height = Math.max(0, (end - start) * ROW_H);
    canvas.width = Math.round(graphW * dpr);
    canvas.height = Math.round(height * dpr);
    canvas.style.width = `${graphW}px`;
    canvas.style.height = `${height}px`;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, graphW, height);
    const head = headRow >= 0 ? commits[headRow] : null;
    drawGraph(ctx, {
      index,
      commits,
      displayStart: start,
      displayEnd: end,
      offset,
      headId: repo.headId,
      selected: selected >= offset ? selected - offset : -1,
      stashes: stashRows,
      wip: offset ? { col: head?.col ?? 0, color: head?.color ?? 0, headRow } : null,
      theme,
    });
  }, [index, commits, start, end, graphW, repo.headId, selected, offset, headRow, theme, stashRows]);

  const scrollIntoView = useCallback(
    (i: number, center: boolean) => {
      const el = scrollRef.current;
      if (!el) return;
      const top = i * ROW_H;
      if (center) {
        el.scrollTop = top - viewH / 2 + ROW_H / 2;
      } else if (top < el.scrollTop) {
        el.scrollTop = top;
      } else if (top + ROW_H > el.scrollTop + viewH) {
        el.scrollTop = top + ROW_H - viewH;
      }
    },
    [viewH],
  );

  useEffect(() => {
    if (!scrollRequest) return;
    const el = scrollRef.current;
    const i = scrollRequest.index;
    if (el && (i * ROW_H < el.scrollTop || (i + 1) * ROW_H > el.scrollTop + viewH)) {
      scrollIntoView(i, true);
    }
    if (scrollRequest.focus !== false) scrollRef.current?.focus();
    // Only react to new requests: the parent passes a fresh object on every
    // render, and focusing the graph each time would pull focus out of any
    // text field being typed in.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollRequest?.nonce]);

  function onKeyDown(e: React.KeyboardEvent) {
    const page = Math.max(1, Math.floor(viewH / ROW_H) - 1);
    const moves: Record<string, number> = {
      ArrowDown: 1,
      ArrowUp: -1,
      PageDown: page,
      PageUp: -page,
      Home: -Infinity,
      End: Infinity,
    };
    if (!(e.key in moves) || total === 0) return;
    e.preventDefault();
    const from = selected < 0 ? 0 : selected;
    const next = Math.min(total - 1, Math.max(0, from + moves[e.key]));
    onSelect(next);
    scrollIntoView(next, false);
  }

  function startResize(e: React.PointerEvent) {
    e.preventDefault();
    resizedIn.current = repo.path;
    const startX = e.clientX;
    const startW = graphW;
    const maxW = Math.max(MIN_GRAPH_W, GRAPH_PAD * 2 + Math.max(repo.graph.width, 1) * LANE_W);
    const move = (ev: PointerEvent) => setGraphW(Math.min(maxW, Math.max(MIN_GRAPH_W, startW + ev.clientX - startX)));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  function startRefsResize(e: React.PointerEvent) {
    e.preventDefault();
    const startX = e.clientX;
    const startW = refsW;
    let width = startW;
    const move = (ev: PointerEvent) => {
      width = Math.min(MAX_REFS_W, Math.max(MIN_REFS_W, startW + ev.clientX - startX));
      setRefsW(width);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      try {
        localStorage.setItem(REFS_W_KEY, String(Math.round(width)));
      } catch {
        // Not remembered; fine.
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  // In a narrow window, what the details say too makes way for the messages and dates.
  const room = viewW - refsW - graphW - ROOMY_MESSAGE_W - CI_W - DATE_W;
  const showAuthor = room >= AUTHOR_W;
  const showSha = room >= AUTHOR_W + SHA_W;
  const columns = [
    `${refsW}px ${graphW}px minmax(140px, 1fr) ${CI_W}px`,
    showAuthor && `${AUTHOR_W}px`,
    `${DATE_W}px`,
    showSha && `${SHA_W}px`,
  ]
    .filter(Boolean)
    .join(" ");

  const rows = [];
  for (let i = start; i < end; i++) {
    if (offset && i === 0) {
      rows.push(
        <div
          key="wip"
          className={`commit-row wip${i === selected ? " selected" : ""}`}
          style={{ top: 0, gridTemplateColumns: columns }}
          onMouseDown={() => onSelect(0)}
          onClick={props.onOpenChanges}
          title="Review your changes and commit them"
        >
          <div className="cell refs" />
          <div className="cell" />
          <div className="cell summary">
            <span className="wip-icon">
              <Icon name="pencil" size={13} strokeWidth={2} />
            </span>
            <span className="wip-label">Uncommitted changes</span>
            {wip && wip.added > 0 && (
              <span className="wip-chip added" title="New files">
                +{wip.added}
              </span>
            )}
            {wip && wip.modified > 0 && (
              <span className="wip-chip modified" title="Changed files">
                ~{wip.modified}
              </span>
            )}
            {wip && wip.deleted > 0 && (
              <span className="wip-chip deleted" title="Deleted files">
                −{wip.deleted}
              </span>
            )}
            {i !== selected && <span className="wip-hint">Review and commit</span>}
          </div>
        </div>,
      );
      continue;
    }
    const c = commits[i - offset];
    const refs = refsByCommit.get(c.id);
    const stash = c.stash ? stashById.get(c.id) : undefined;
    rows.push(
      <div
        key={c.id}
        className={`commit-row${i === selected ? " selected" : ""}${c.merge ? " merge" : ""}${stash ? " stash" : ""}`}
        style={{ top: i * ROW_H, gridTemplateColumns: columns }}
        onMouseDown={() => onSelect(i)}
        onContextMenu={(e) => (stash ? props.onStashMenu?.(e, stash) : props.onCommitMenu(e, i - offset))}
      >
        <div className="cell refs">
          {stash && (
            <span
              className="ref-badge stash"
              title={`${stash.name}, changes set aside. Right-click to bring them back`}
            >
              <Icon name="stash" size={11} strokeWidth={2.4} />
              <span className="ref-name">{stash.name}</span>
            </span>
          )}
          {refs && (
            <RefBadges
              refs={refs}
              color={c.color}
              head={repo.headBranch}
              onCheckout={props.onCheckoutRef}
              onMenu={props.onRefMenu}
              onDragStart={props.onRefDragStart}
              onMore={(more, el) => {
                const r = el.getBoundingClientRect();
                setMorePopover({ refs: more, x: r.left, y: r.bottom + 4 });
              }}
            />
          )}
        </div>
        <div className="cell" />
        <div className="cell summary" title={c.summary}>
          {c.summary}
        </div>
        <div className="ci-cell">{props.ci && !stash && <CiMark ci={props.ci} id={c.id} />}</div>
        {showAuthor && (
          <div className="cell author" title={c.author}>
            {c.author}
          </div>
        )}
        <div className="cell date" title={fullDate(c.time)}>
          {shortTime(c.time)}
        </div>
        {showSha && <div className="cell sha">{shortId(c.id)}</div>}
      </div>,
    );
  }

  return (
    <div
      ref={scrollRef}
      className="graph-scroll"
      tabIndex={0}
      onKeyDown={onKeyDown}
      onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
    >
      <div className="graph-header" style={{ gridTemplateColumns: columns, height: HEADER_H }}>
        <div className="cell graph-head">
          Branch / Tag
          <span className="resize-handle" onPointerDown={startRefsResize} title="Drag to resize" />
        </div>
        <div className="cell graph-head">
          Graph
          <span className="resize-handle" onPointerDown={startResize} title="Drag to resize" />
        </div>
        <div className="cell">Commit message</div>
        <div />
        {showAuthor && <div className="cell">Author</div>}
        <div className="cell">Date</div>
        {showSha && <div className="cell">Commit</div>}
      </div>
      <div className="graph-body" style={{ height: total * ROW_H }}>
        {rows}
        <canvas ref={canvasRef} className="graph-canvas" style={{ top: start * ROW_H, left: refsW }} />
      </div>
      {morePopover && (
        <RefPopover
          {...morePopover}
          head={repo.headBranch}
          onCheckout={props.onCheckoutRef}
          onMenu={props.onRefMenu}
          onClose={() => setMorePopover(null)}
        />
      )}
    </div>
  );
}

function savedRefsWidth(): number {
  try {
    const saved = Number(localStorage.getItem(REFS_W_KEY));
    if (saved >= MIN_REFS_W && saved <= MAX_REFS_W) return saved;
  } catch {
    // Storage blocked: use the default.
  }
  return REFS_W;
}

/** Every ref on a commit that its badges had no room for, with the same actions as a badge. */
function RefPopover(props: {
  refs: RefInfo[];
  x: number;
  y: number;
  head: string | null;
  onCheckout: (ref: RefInfo) => void;
  onMenu: (e: React.MouseEvent, ref: RefInfo) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const { onClose } = props;
  useEffect(() => {
    const away = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Or macOS takes the window out of full screen too.
      e.preventDefault();
      onClose();
    };
    window.addEventListener("pointerdown", away, true);
    window.addEventListener("keydown", key);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("pointerdown", away, true);
      window.removeEventListener("keydown", key);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);
  useLayoutEffect(() => {
    // Keep it on screen, and take focus so the keyboard can use it.
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    if (r.bottom > window.innerHeight - 8) el.style.top = `${Math.max(8, props.y - r.height - 30)}px`;
    if (r.right > window.innerWidth - 8) el.style.left = `${Math.max(8, window.innerWidth - r.width - 8)}px`;
    el.querySelector("button")?.focus();
  }, [props.x, props.y]);
  return (
    <div ref={ref} className="ref-popover" role="menu" style={{ left: props.x, top: props.y }}>
      {props.refs.map((r) => {
        const isHead = r.kind === "local" && r.short === props.head;
        return (
          <button
            key={r.name}
            role="menuitem"
            className={`ref-popover-item ${r.kind}${isHead ? " head" : ""}`}
            title={`${r.kind === "tag" ? "Tag" : r.kind === "remote" ? "Remote branch" : "Branch"} ${r.short}. Click for actions, double-click to check out.`}
            onClick={(e) => {
              onClose();
              props.onMenu(e, r);
            }}
            onDoubleClick={() => {
              onClose();
              props.onCheckout(r);
            }}
            onContextMenu={(e) => {
              onClose();
              props.onMenu(e, r);
            }}
          >
            <span className="item-icon">
              <Icon
                name={r.kind === "tag" ? "tag" : isHead ? "check" : r.kind === "remote" ? "cloud" : "branch"}
                size={12}
              />
            </span>
            <span className="item-label">{r.short}</span>
          </button>
        );
      })}
      <div className="ref-popover-hint">Double-click to check out</div>
    </div>
  );
}

function defaultGraphWidth(lanes: number): number {
  return Math.max(MIN_GRAPH_W, GRAPH_PAD * 2 + Math.min(Math.max(lanes, 1), DEFAULT_LANES) * LANE_W);
}

function RefBadges(props: {
  refs: RefInfo[];
  color: number;
  head: string | null;
  onCheckout: (ref: RefInfo) => void;
  onMenu: (e: React.MouseEvent, ref: RefInfo) => void;
  onDragStart?: (e: React.PointerEvent, ref: RefInfo) => void;
  /** Lists the refs that didn't fit, next to `anchor`. */
  onMore: (refs: RefInfo[], anchor: HTMLElement) => void;
}) {
  const { refs, color, head } = props;
  // A remote branch at the same commit as a local one of the same name is shown
  // as a cloud on the local badge, not as a badge of its own.
  const localNames = new Set(refs.filter((r) => r.kind === "local").map((r) => r.short));
  const mirrored = (r: RefInfo) => r.kind === "remote" && localNames.has(remoteBranchName(r));
  const shown = refs.filter((r) => !mirrored(r));
  const synced = new Set(refs.filter(mirrored).map(remoteBranchName));
  const [first, ...rest] = shown;
  const { theme } = useContext(ThemeContext);
  const tint = laneColor(color, theme);
  const isHead = first.kind === "local" && first.short === head;
  const title = [
    ...refs.map((r) => `${r.kind === "tag" ? "tag" : r.kind === "remote" ? "remote" : "branch"}: ${r.short}`),
    "Double-click to check out, or drag onto another branch to merge or rebase",
  ].join("\n");
  return (
    <div className="ref-badges" title={title}>
      <span
        className={`ref-badge ${first.kind}${isHead ? " head" : ""}`}
        style={{ background: `${tint}2e`, boxShadow: isHead ? `inset 0 0 0 1.5px ${tint}` : undefined }}
        data-ref={first.name}
        onPointerDown={props.onDragStart && ((e) => props.onDragStart?.(e, first))}
        onDoubleClick={() => props.onCheckout(first)}
        onContextMenu={(e) => {
          e.stopPropagation();
          props.onMenu(e, first);
        }}
      >
        {isHead && <Icon name="check" size={11} strokeWidth={3} />}
        {first.kind === "tag" && <Icon name="tag" size={11} strokeWidth={2.4} />}
        <span className="ref-name">{first.short}</span>
        {synced.has(first.short) && first.kind === "local" && (
          <span className="ref-synced" aria-label="also on the remote" role="img">
            <Icon name="cloud" size={12} strokeWidth={2.2} />
          </span>
        )}
      </span>
      {rest.length > 0 && (
        <button
          className="ref-more"
          title={`${rest.length} more: ${rest.map((r) => r.short).join(", ")}`}
          aria-label={`Show ${rest.length} more branches and tags`}
          aria-haspopup="menu"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => props.onMore(rest, e.currentTarget)}
        >
          +{rest.length}
        </button>
      )}
    </div>
  );
}
