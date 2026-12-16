import type { CommitRow, GraphData } from "../types";
import { GRAPH_COLORS, laneColor } from "./colors";
import { initials } from "./format";
import type { ThemeName } from "./theme";

export const ROW_H = 30;
export const LANE_W = 20;
export const GRAPH_PAD = 10;
const NODE_R = 8;
const MERGE_R = 4;
const LINE_W = 2;

const BUCKET = 256;

/**
 * Answers "which lines cross rows a..b?" quickly, so drawing a screenful of a
 * 100k-commit graph only touches the lines on screen.
 */
export class GraphIndex {
  private readonly buckets: number[][];
  private readonly seen: Uint32Array;
  private stamp = 0;

  constructor(
    private readonly data: GraphData,
    rowCount: number,
  ) {
    this.buckets = Array.from({ length: Math.ceil(rowCount / BUCKET) + 1 }, () => []);
    const runs = data.runs;
    for (let r = 0; r < runs.length; r += 4) {
      const first = Math.floor(runs[r + 1] / BUCKET);
      const last = Math.floor(runs[r + 2] / BUCKET);
      for (let b = first; b <= last; b++) this.buckets[b].push(r);
    }
    this.seen = new Uint32Array(runs.length / 4);
  }

  /** Calls `fn` once for every straight run that overlaps rows `a..=b`. */
  runsIn(a: number, b: number, fn: (col: number, start: number, end: number, color: number) => void) {
    const runs = this.data.runs;
    const stamp = ++this.stamp;
    const last = Math.min(Math.floor(b / BUCKET), this.buckets.length - 1);
    for (let k = Math.max(0, Math.floor(a / BUCKET)); k <= last; k++) {
      for (const r of this.buckets[k]) {
        if (this.seen[r / 4] === stamp) continue;
        this.seen[r / 4] = stamp;
        const start = runs[r + 1];
        const end = runs[r + 2];
        if (end >= a && start <= b) fn(runs[r], start, end, runs[r + 3]);
      }
    }
  }

  /** Calls `fn` for every bend that starts on a row in `a..=b`. */
  bendsIn(a: number, b: number, fn: (row: number, from: number, to: number, color: number) => void) {
    const bends = this.data.bends;
    // Binary search for the first bend with row >= a.
    let lo = 0;
    let hi = bends.length / 4;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (bends[mid * 4] < a) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo * 4; i < bends.length && bends[i] <= b; i += 4) {
      fn(bends[i], bends[i + 1], bends[i + 2], bends[i + 3]);
    }
  }
}

export function laneX(col: number): number {
  return GRAPH_PAD + col * LANE_W + LANE_W / 2;
}

export interface DrawOptions {
  index: GraphIndex;
  commits: CommitRow[];
  /** Display rows the canvas covers: `displayStart..displayEnd` (exclusive). */
  displayStart: number;
  displayEnd: number;
  /** Display row of commit 0: 1 when a WIP row sits above it, else 0. */
  offset: number;
  headId: string | null;
  /** Selected commit index, or -1. */
  selected: number;
  /** The WIP node, drawn on display row 0 and joined to HEAD by a dashed line. */
  wip: { col: number; color: number; headRow: number } | null;
  /** The rows that are stashes, each with the row of the commit it was made on, or -1 if that isn't there. */
  stashes?: ReadonlyMap<number, number>;
  /** The theme to draw in; Ember if not given. */
  theme?: ThemeName;
}

/** Draws display rows `displayStart..displayEnd` onto a canvas whose top edge is the top of `displayStart`. */
export function drawGraph(ctx: CanvasRenderingContext2D, o: DrawOptions) {
  const { index, commits, offset } = o;
  const theme = o.theme ?? "ember";
  const colors = GRAPH_COLORS[theme];
  const lane = (color: number) => laneColor(color, theme);
  const start = Math.max(0, o.displayStart - offset);
  const end = Math.min(commits.length, o.displayEnd - offset);
  const y = (row: number) => (row + offset - o.displayStart) * ROW_H + ROW_H / 2;

  ctx.lineWidth = LINE_W;
  ctx.lineCap = "round";

  // Lines first, so nodes sit on top. Include one row of margin each side so
  // lines entering and leaving the visible area are drawn.
  index.runsIn(start - 1, end, (col, s, e, color) => {
    const x = laneX(col);
    ctx.strokeStyle = lane(color);
    ctx.beginPath();
    ctx.moveTo(x, y(Math.max(s, start - 1)));
    ctx.lineTo(x, y(Math.min(e, end)));
    ctx.stroke();
  });
  index.bendsIn(start - 1, end, (row, from, to, color) => {
    const x1 = laneX(from);
    const x2 = laneX(to);
    const y1 = y(row);
    const y2 = y(row + 1);
    ctx.strokeStyle = lane(color);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.bezierCurveTo(x1, y1 + ROW_H * 0.6, x2, y2 - ROW_H * 0.6, x2, y2);
    ctx.stroke();
  });

  // A stash is above its commit, with nothing but others of it between them.
  const { stashes } = o;
  if (stashes && stashes.size > 0) {
    ctx.save();
    ctx.setLineDash([3, 3]);
    for (let row = Math.max(0, start - 1); row < end; row++) {
      const base = stashes.get(row);
      if (base === undefined || base < 0) continue;
      const c = commits[row];
      const x1 = laneX(c.col);
      const x2 = laneX(commits[row + 1].col);
      ctx.strokeStyle = lane(c.color);
      ctx.beginPath();
      ctx.moveTo(x1, y(row));
      ctx.bezierCurveTo(x1, y(row) + ROW_H * 0.6, x2, y(row + 1) - ROW_H * 0.6, x2, y(row + 1));
      ctx.stroke();
    }
    ctx.restore();
  }

  if (o.wip && o.displayStart === 0) {
    const x = laneX(o.wip.col);
    const yw = ROW_H / 2;
    const color = lane(o.wip.color);
    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = color;
    if (o.wip.headRow >= 0) {
      ctx.beginPath();
      ctx.moveTo(x, yw + NODE_R);
      ctx.lineTo(x, Math.min(y(o.wip.headRow), o.displayEnd * ROW_H) - NODE_R);
      ctx.stroke();
    }
    // A solid amber ring, so the row reads as live work rather than a
    // placeholder.
    ctx.setLineDash([]);
    ctx.fillStyle = colors.background;
    ctx.strokeStyle = colors.wip;
    ctx.beginPath();
    ctx.arc(x, yw, NODE_R, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = colors.wip;
    ctx.beginPath();
    ctx.arc(x, yw, NODE_R / 3, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  } else if (o.wip && o.wip.headRow >= 0 && y(o.wip.headRow) > 0) {
    // Scrolled past the WIP row but HEAD is still below: keep the dashed line.
    const x = laneX(o.wip.col);
    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = lane(o.wip.color);
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, y(o.wip.headRow) - NODE_R);
    ctx.stroke();
    ctx.restore();
  }

  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = 'bold 8px "Inter Variable", Inter, system-ui, sans-serif';
  for (let row = start; row < end; row++) {
    const c = commits[row];
    const x = laneX(c.col);
    const cy = y(row);
    const color = lane(c.color);

    if (stashes?.has(row)) {
      drawStash(ctx, x, cy, color, colors.background, row === o.selected ? colors.selected : null);
      continue;
    }

    if (c.id === o.headId || row === o.selected) {
      ctx.strokeStyle = c.id === o.headId ? colors.head : colors.selected;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(x, cy, (c.merge ? MERGE_R : NODE_R) + 3, 0, Math.PI * 2);
      ctx.stroke();
    }

    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, cy, c.merge ? MERGE_R : NODE_R, 0, Math.PI * 2);
    ctx.fill();

    if (!c.merge) {
      ctx.fillStyle = colors.initials;
      ctx.fillText(initials(c.author), x, cy + 0.5);
    }
  }
}

/** A box with a lid, like the icon stashes have elsewhere, where a commit has a disc. */
function drawStash(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  color: string,
  background: string,
  ring: string | null,
) {
  const r = NODE_R - 1;
  ctx.lineWidth = 2;
  if (ring) {
    ctx.strokeStyle = ring;
    ctx.beginPath();
    ctx.roundRect(x - r - 3, y - r - 3, (r + 3) * 2, (r + 3) * 2, 5);
    ctx.stroke();
  }
  ctx.fillStyle = background;
  ctx.strokeStyle = color;
  ctx.beginPath();
  ctx.roundRect(x - r, y - r, r * 2, r * 2, 3);
  ctx.fill();
  ctx.stroke();
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(x - r, y - 2);
  ctx.lineTo(x + r, y - 2);
  ctx.moveTo(x - 2, y + 2);
  ctx.lineTo(x + 2, y + 2);
  ctx.stroke();
  ctx.lineWidth = LINE_W;
}
