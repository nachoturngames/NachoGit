import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RefInfo, RepoSnapshot } from "../types";
import { laneColor } from "../lib/colors";
import { fullDate, relativeTime } from "../lib/format";
import { GRAPH_PAD, GraphIndex, LANE_W, ROW_H, drawGraph } from "../lib/graph";

const OVERSCAN = 10;
const HEADER_H = 28;
const REFS_W = 160;
const DEFAULT_LANES = 8;
const MIN_GRAPH_W = 60;

interface Props {
  repo: RepoSnapshot;
  selected: number;
  onSelect: (index: number) => void;
  /** Bump `nonce` to scroll row `index` into view. */
  scrollRequest: { index: number; nonce: number } | null;
}

const KIND_ORDER: Record<RefInfo["kind"], number> = { local: 0, remote: 1, tag: 2 };

export function CommitGraph({ repo, selected, onSelect, scrollRequest }: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewH, setViewH] = useState(600);
  const [graphW, setGraphW] = useState(() => defaultGraphWidth(repo.graph.width));

  const commits = repo.commits;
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
  const end = Math.min(commits.length, Math.ceil((scrollTop + viewH) / ROW_H) + OVERSCAN);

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
    drawGraph(ctx, { index, commits, start, end, headId: repo.headId, selected });
  }, [index, commits, start, end, graphW, repo.headId, selected]);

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
    scrollRef.current?.focus();
    // Only react to new requests, not to viewport changes.
  }, [scrollRequest]);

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
    if (!(e.key in moves) || commits.length === 0) return;
    e.preventDefault();
    const from = selected < 0 ? 0 : selected;
    const next = Math.min(commits.length - 1, Math.max(0, from + moves[e.key]));
    onSelect(next);
    scrollIntoView(next, false);
  }

  function startResize(e: React.PointerEvent) {
    e.preventDefault();
    const startX = e.clientX;
    const startW = graphW;
    const maxW = Math.max(MIN_GRAPH_W, GRAPH_PAD * 2 + Math.max(repo.graph.width, 1) * LANE_W);
    const move = (ev: PointerEvent) =>
      setGraphW(Math.min(maxW, Math.max(MIN_GRAPH_W, startW + ev.clientX - startX)));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  const columns = `${REFS_W}px ${graphW}px minmax(140px, 1fr) 120px 96px`;

  const rows = [];
  for (let i = start; i < end; i++) {
    const c = commits[i];
    const refs = refsByCommit.get(c.id);
    rows.push(
      <div
        key={c.id}
        className={`commit-row${i === selected ? " selected" : ""}${c.merge ? " merge" : ""}`}
        style={{ top: i * ROW_H, gridTemplateColumns: columns }}
        onMouseDown={() => onSelect(i)}
      >
        <div className="cell refs">{refs && <RefBadges refs={refs} color={c.color} head={repo.headBranch} />}</div>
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
      </div>
      <div className="graph-body" style={{ height: commits.length * ROW_H }}>
        {rows}
        <canvas ref={canvasRef} className="graph-canvas" style={{ top: start * ROW_H, left: REFS_W }} />
      </div>
    </div>
  );
}

function defaultGraphWidth(lanes: number): number {
  return Math.max(MIN_GRAPH_W, GRAPH_PAD * 2 + Math.min(Math.max(lanes, 1), DEFAULT_LANES) * LANE_W);
}

function RefBadges({ refs, color, head }: { refs: RefInfo[]; color: number; head: string | null }) {
  const [first, ...rest] = refs;
  const title = refs.map((r) => `${r.kind === "tag" ? "tag" : r.kind === "remote" ? "remote" : "branch"}: ${r.short}`).join("\n");
  return (
    <div className="ref-badges" title={title}>
      <span className={`ref-badge ${first.kind}`} style={{ borderLeftColor: laneColor(color) }}>
        {first.kind === "local" && first.short === head && <span className="head-mark">✓</span>}
        {first.kind === "tag" && <span className="tag-mark">◆</span>}
        {first.short}
      </span>
      {rest.length > 0 && <span className="ref-more">+{rest.length}</span>}
    </div>
  );
}
