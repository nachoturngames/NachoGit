import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RefInfo, RepoSnapshot } from "../types";
import { laneColor } from "../lib/colors";
import { fullDate, relativeTime, shortId } from "../lib/format";
import { GRAPH_PAD, GraphIndex, LANE_W, ROW_H, drawGraph } from "../lib/graph";
import { Icon } from "./Icon";

const OVERSCAN = 10;
const HEADER_H = 28;
const REFS_W = 160;
const DEFAULT_LANES = 8;
const MIN_GRAPH_W = 60;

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
  /** A press on a ref badge, which may become a drag onto another. */
  onRefDragStart?: (e: React.PointerEvent, ref: RefInfo) => void;
}

const KIND_ORDER: Record<RefInfo["kind"], number> = { local: 0, remote: 1, tag: 2 };

export function CommitGraph(props: Props) {
  const { repo, wip, selected, onSelect, scrollRequest } = props;
  const scrollRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewH, setViewH] = useState(600);
  const [graphW, setGraphW] = useState(() => defaultGraphWidth(repo.graph.width));

  const commits = repo.commits;
  const offset = wip ? 1 : 0;
  const total = commits.length + offset;
  const headRow = useMemo(
    () => (repo.headId ? commits.findIndex((c) => c.id === repo.headId) : -1),
    [commits, repo.headId],
  );
  const index = useMemo(() => new GraphIndex(repo.graph, commits.length), [repo.graph, commits.length]);

  const refsByCommit = useMemo(() => {
    const map = new Map<string, RefInfo[]>();
    for (const r of repo.refs) {
      const list = map.get(r.target);
      if (list) list.push(r);
      else map.set(r.target, [r]);
    }
    for (const list of map.values()) {
      list.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.short.localeCompare(b.short));
    }
    return map;
  }, [repo.refs]);

  // Reset the graph column when a different repository is opened.
  useEffect(() => {
    setGraphW(defaultGraphWidth(repo.graph.width));
  }, [repo.path, repo.graph.width]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setViewH(el.clientHeight - HEADER_H));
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
      wip: offset ? { col: head?.col ?? 0, color: head?.color ?? 0, headRow } : null,
    });
  }, [index, commits, start, end, graphW, repo.headId, selected, offset, headRow]);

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

  const columns = `${REFS_W}px ${graphW}px minmax(140px, 1fr) 120px 96px 72px`;

  const rows = [];
  for (let i = start; i < end; i++) {
    if (offset && i === 0) {
      rows.push(
        <div
          key="wip"
          className={`commit-row wip${i === selected ? " selected" : ""}`}
          style={{ top: 0, gridTemplateColumns: columns }}
          onMouseDown={() => onSelect(0)}
        >
          <div className="cell refs" />
          <div className="cell" />
          <div className="cell summary">
            <span className="wip-label">Work in progress</span>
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
          </div>
          <div className="cell author" />
          <div className="cell date" />
          <div className="cell sha" />
        </div>,
      );
      continue;
    }
    const c = commits[i - offset];
    const refs = refsByCommit.get(c.id);
    rows.push(
      <div
        key={c.id}
        className={`commit-row${i === selected ? " selected" : ""}${c.merge ? " merge" : ""}`}
        style={{ top: i * ROW_H, gridTemplateColumns: columns }}
        onMouseDown={() => onSelect(i)}
        onContextMenu={(e) => props.onCommitMenu(e, i - offset)}
      >
        <div className="cell refs">
          {refs && (
            <RefBadges
              refs={refs}
              color={c.color}
              head={repo.headBranch}
              onCheckout={props.onCheckoutRef}
              onMenu={props.onRefMenu}
              onDragStart={props.onRefDragStart}
            />
          )}
        </div>
        <div className="cell" />
        <div className="cell summary" title={c.summary}>
          {c.summary}
        </div>
        <div className="cell author" title={c.author}>
          {c.author}
        </div>
        <div className="cell date" title={fullDate(c.time)}>
          {relativeTime(c.time)}
        </div>
        <div className="cell sha">{shortId(c.id)}</div>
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
        <div className="cell">Branch / Tag</div>
        <div className="cell graph-head">
          Graph
          <span className="resize-handle" onPointerDown={startResize} title="Drag to resize" />
        </div>
        <div className="cell">Commit message</div>
        <div className="cell">Author</div>
        <div className="cell">Date</div>
        <div className="cell">Commit</div>
      </div>
      <div className="graph-body" style={{ height: total * ROW_H }}>
        {rows}
        <canvas ref={canvasRef} className="graph-canvas" style={{ top: start * ROW_H, left: REFS_W }} />
      </div>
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
}) {
  const { refs, color, head } = props;
  // A remote branch at the same commit as a local one of the same name is shown
  // as a cloud on the local badge, not as a badge of its own.
  const localNames = new Set(refs.filter((r) => r.kind === "local").map((r) => r.short));
  const mirrored = (r: RefInfo) => r.kind === "remote" && localNames.has(r.short.slice(r.short.indexOf("/") + 1));
  const shown = refs.filter((r) => !mirrored(r));
  const synced = new Set(refs.filter(mirrored).map((r) => r.short.slice(r.short.indexOf("/") + 1)));
  const [first, ...rest] = shown;
  const tint = laneColor(color);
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
      {rest.length > 0 && <span className="ref-more">+{rest.length}</span>}
    </div>
  );
}
