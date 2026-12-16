import type { ConflictFile, ConflictRegion, ConflictSide } from "../types";

// How the conflict resolver builds a result. A file is a list of regions; its
// resolution has one part per region, holding that region's result lines and
// where each came from. Ticks, markers and counts all derive from that.

export type Conflict = Extract<ConflictRegion, { kind: "conflict" }>;

/** One line of the result: from a side (`at` is its place there), from both, or typed. */
export interface Row {
  from: ConflictSide | "both" | "typed";
  at: number;
  text: string;
}

/** A region's result. A conflict with no rows is open unless `empty` says why it has none. */
export interface Part {
  rows: Row[];
  /** The side whose removal of the lines was taken, or "none" when both sides were left out. */
  empty: ConflictSide | "none" | null;
}

export type Resolution = Part[];

export const SIDES: ConflictSide[] = ["ours", "theirs"];
export const other = (side: ConflictSide): ConflictSide => (side === "ours" ? "theirs" : "ours");

const OPEN: Part = { rows: [], empty: null };

const same = (a: string[], b: string[]) => a.length === b.length && a.every((line, i) => line === b[i]);
const asRows = (lines: string[], from: Row["from"]): Row[] => lines.map((text, at) => ({ from, at, text }));

/** Where a settled region's lines came from; null for lines both sides have. */
export function sourceOf(region: Exclude<ConflictRegion, Conflict>): Row["from"] {
  if (region.kind === "common") return "both";
  if (same(region.lines, region.ours)) return "ours";
  return same(region.lines, region.theirs) ? "theirs" : "typed";
}

/** A file's resolution with nothing chosen yet. */
export function initial(regions: ConflictRegion[]): Resolution {
  return regions.map((r) =>
    r.kind === "conflict" ? OPEN : { rows: asRows(r.lines, sourceOf(r)), empty: r.lines.length ? null : "none" },
  );
}

/** One side's lines of a region. */
export const sideLines = (region: ConflictRegion, side: ConflictSide): string[] =>
  region.kind === "common" ? region.lines : region[side];

/** The indexes of the conflicts among a file's regions. */
export const conflictIndexes = (regions: ConflictRegion[]): number[] =>
  regions.flatMap((r, i) => (r.kind === "conflict" ? [i] : []));

export const isSettled = (part: Part): boolean => part.rows.length > 0 || part.empty !== null;

/** How many conflicts are still open. */
export const openCount = (regions: ConflictRegion[], resolution: Resolution): number =>
  conflictIndexes(regions).filter((i) => !isSettled(resolution[i])).length;

export const hasLine = (part: Part, side: ConflictSide, at: number): boolean =>
  part.rows.some((r) => r.from === side && r.at === at);

export type Ticked = "all" | "some" | "none";

/** How much of a side is in a conflict's result. */
export function ticked(conflict: Conflict, part: Part, side: ConflictSide): Ticked {
  const lines = conflict[side];
  if (lines.length === 0) return part.empty === side ? "all" : "none";
  const n = part.rows.filter((r) => r.from === side).length;
  return n === 0 ? "none" : n === lines.length ? "all" : "some";
}

/** How much of a side is in the result over the whole file. A side without lines doesn't count where others are chosen. */
export function tickedInFile(regions: ConflictRegion[], resolution: Resolution, side: ConflictSide): Ticked {
  const each = conflictIndexes(regions)
    .filter((i) => sideLines(regions[i], side).length > 0 || resolution[i].rows.length === 0)
    .map((i) => ticked(regions[i] as Conflict, resolution[i], side));
  if (each.length > 0 && each.every((t) => t === "all")) return "all";
  return each.every((t) => t === "none") ? "none" : "some";
}

/** Adds or removes one line. A new line goes last, but never out of order within its own side. */
export const setLine = (conflict: Conflict, part: Part, side: ConflictSide, at: number, on: boolean): Part =>
  setLines(conflict, part, side, at, at, on);

/** Adds or removes the lines from `low` up to and including `high`, as `setLine` does one by one. */
export function setLines(
  conflict: Conflict,
  part: Part,
  side: ConflictSide,
  low: number,
  high: number,
  on: boolean,
): Part {
  const inRange = (r: Row) => r.from === side && r.at >= low && r.at <= high;
  if (!on) return { rows: part.rows.filter((r) => !inRange(r)), empty: null };
  const there = new Set(part.rows.filter(inRange).map((r) => r.at));
  const added: Row[] = [];
  for (let at = low; at <= high; at++) if (!there.has(at)) added.push({ from: side, at, text: conflict[side][at] });
  if (added.length === 0) return part;
  // Each goes in before the next line of its side.
  const rows: Row[] = [];
  let next = 0;
  for (const row of part.rows) {
    if (row.from === side) while (next < added.length && added[next].at < row.at) rows.push(added[next++]);
    rows.push(row);
  }
  return { rows: rows.concat(added.slice(next)), empty: null };
}

/** Adds or removes every line of a side. */
export function setSide(conflict: Conflict, part: Part, side: ConflictSide, on: boolean): Part {
  const lines = conflict[side];
  if (lines.length > 0) return setLines(conflict, part, side, 0, lines.length - 1, on);
  // Nothing to add to lines already chosen.
  return part.rows.length > 0 ? part : { rows: [], empty: on ? side : null };
}

/** Takes or leaves a side in every conflict of the file. */
export function setSideInFile(
  regions: ConflictRegion[],
  resolution: Resolution,
  side: ConflictSide,
  on: boolean,
): Resolution {
  return resolution.map((part, i) => {
    const region = regions[i];
    return region.kind === "conflict" ? setSide(region, part, side, on) : part;
  });
}

export const hasBoth = (part: Part): boolean => SIDES.every((side) => part.rows.some((r) => r.from === side));

/** Puts the side that came second first. Typed lines stay with the line above them. */
export function swapped(part: Part): Part {
  const lead: Row[] = [];
  const groups = { ours: [] as Row[], theirs: [] as Row[] };
  let first: ConflictSide | null = null;
  let to = lead;
  for (const row of part.rows) {
    if (row.from === "ours" || row.from === "theirs") {
      first ??= row.from;
      to = groups[row.from];
    }
    to.push(row);
  }
  if (!first) return part;
  return { rows: [...lead, ...groups[other(first)], ...groups[first]], empty: null };
}

export const CLEARED: Part = OPEN;
export const LEFT_OUT: Part = { rows: [], empty: "none" };

/** The sides in a conflict's result in order, without repeats next to each other, and how many lines were typed. */
export function makeup(part: Part): { order: ConflictSide[]; typed: number } {
  const order: ConflictSide[] = [];
  let typed = 0;
  for (const { from } of part.rows) {
    if (from === "typed") typed++;
    else if (from !== "both" && order[order.length - 1] !== from) order.push(from);
  }
  return { order, typed };
}

/** A line as the result shows it. `row` is null for the blank line that stands for a conflict with none. */
export interface Shown {
  region: number;
  row: Row | null;
}

/** Every line of the result, with a blank one for each conflict that has no lines. */
export function shownRows(regions: ConflictRegion[], resolution: Resolution): Shown[] {
  const out: Shown[] = [];
  resolution.forEach((part, region) => {
    if (part.rows.length === 0 && regions[region].kind === "conflict") out.push({ region, row: null });
    for (const row of part.rows) out.push({ region, row });
  });
  return out;
}

/**
 * A line as a text box can hold it. Boxes turn carriage returns into line
 * breaks, so one that ends a line (in a file that mixes line breaks) is left
 * out, and one inside a line gets a visible stand-in.
 */
const boxed = (text: string) => (text.includes("\r") ? text.replace(/\r$/, "").replace(/\r/g, "\u240d") : text);
const unboxed = (text: string) => text.replace(/\u240d/g, "\r");

const textOf = (shown: Shown) => boxed(shown.row?.text ?? "");

/** The result box's text. */
export const shownText = (rows: Shown[]): string => rows.map(textOf).join("\n");

/**
 * The resolution after the result box was edited to `text`, with the caret
 * now on line `caretLine`. Lines that didn't change keep where they came
 * from; the others are typed. `region` is the one that was edited.
 */
export function typedInto(
  regions: ConflictRegion[],
  resolution: Resolution,
  text: string,
  caretLine: number,
): { resolution: Resolution; region: number } {
  const old = shownRows(regions, resolution);
  if (text === "" && shownText(old) !== "") {
    // Emptied: no lines at all, rather than a blank one.
    const region = Math.max(
      0,
      regions.findIndex((r) => r.kind === "conflict"),
    );
    return { region, resolution: resolution.map((part) => (part.rows.length > 0 ? LEFT_OUT : part)) };
  }
  const now = text.split("\n");
  const sameFromEnd = (n: number) => {
    const was = old[old.length - 1 - n];
    return was !== undefined && textOf(was) === now[now.length - 1 - n];
  };
  // Everything below the caret is as it was. Looking there first tells which
  // of two equal lines was edited.
  let tail = 0;
  while (tail < now.length - 1 - caretLine && sameFromEnd(tail)) tail++;
  let head = 0;
  while (head < Math.min(old.length, now.length) - tail && textOf(old[head]) === now[head]) head++;
  const below = tail;
  while (tail < Math.min(old.length, now.length) - head && sameFromEnd(tail)) tail++;

  const gone = old.slice(head, old.length - tail);
  const added = now.slice(head, now.length - tail);
  const near = gone[0] ?? (tail > below ? old[head] : old[head - 1]) ?? old[0];
  const region = near?.region ?? 0;
  // The stand-in means a carriage return only where there was one.
  const hadReturn = gone.some(({ row }) => row !== null && /\r./.test(row.text));
  const typed = added.map((line, i): Shown => {
    // As many lines as before: each stays in its own region.
    const was = gone.length === added.length ? gone[i] : undefined;
    if (was && textOf(was) === line) return was;
    // In a file that mixes line breaks, a typed line ends as the one it replaces or follows.
    const like = was ?? old[head - 1] ?? old[old.length - tail];
    const cr = like?.row?.text.endsWith("\r") ? "\r" : "";
    return {
      region: was?.region ?? region,
      row: { from: "typed", at: 0, text: (hadReturn ? unboxed(line) : line) + cr },
    };
  });
  // Beside typed lines, a conflict's blank line is one of them.
  const filled = new Set(typed.map((shown) => shown.region));

  const rows: Row[][] = resolution.map(() => []);
  const put = ({ region, row }: Shown) => {
    if (row) rows[region]?.push(row);
    else if (filled.has(region)) rows[region]?.push({ from: "typed", at: 0, text: "" });
  };
  for (let i = 0; i < head; i++) put(old[i]);
  typed.forEach(put);
  for (let i = old.length - tail; i < old.length; i++) put(old[i]);
  return {
    region,
    resolution: resolution.map((part, i) => {
      if (sameRows(rows[i], part.rows)) return part;
      // Deleting a conflict's last line is a choice; clearing it is the button's job.
      return { rows: rows[i], empty: rows[i].length === 0 ? "none" : null };
    }),
  };
}

const sameRows = (a: Row[], b: Row[]) => a.length === b.length && a.every((row, i) => row === b[i]);

/** The whole file as it would be saved, line breaks and all; null while any conflict is open. */
export function compose(file: ConflictFile, resolution: Resolution): string | null {
  if (!file.regions || openCount(file.regions, resolution) > 0) return null;
  const lines: string[] = [];
  for (const part of resolution) for (const row of part.rows) lines.push(row.text);
  const eol = file.crlf ? "\r\n" : "\n";
  return lines.join(eol) + (lines.length > 0 && endsWithNewline(file, resolution) ? eol : "");
}

/** Whether the result ends with a line break. One that ends in a conflict ends as the side it took last does. */
function endsWithNewline({ regions, sideNewlines, finalNewline }: ConflictFile, resolution: Resolution): boolean {
  if (!sideNewlines || !regions) return finalNewline;
  const { rows, empty } = resolution[resolution.length - 1];
  const last = rows.length > 0 ? rows[rows.length - 1] : null;
  const from = last ? last.from : empty;
  if (from !== "ours" && from !== "theirs") return sideNewlines.ours || sideNewlines.theirs;
  // A line from further up its side has a line break there.
  return sideNewlines[from] || (last !== null && last.at < sideLines(regions[regions.length - 1], from).length - 1);
}

/** A stretch of a line, and whether it differs from the other side's line. */
export interface Word {
  text: string;
  differs: boolean;
}

/** Longer lines aren't compared word by word. */
const MAX_WORDS = 400;

/** Splits a line where it differs from its counterpart; in one piece when they have little in common. */
export function wordDiff(mine: string, theirs: string | undefined): Word[] {
  const whole = [{ text: mine, differs: false }];
  if (theirs === undefined || mine === theirs) return whole;
  const cut = (line: string) => line.match(/[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu) ?? [];
  const a = cut(mine);
  const b = cut(theirs);
  if (a.length > MAX_WORDS || b.length > MAX_WORDS) return whole;
  // The longest run of words in common, filled in from the end.
  const best = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      best[i][j] = a[i] === b[j] ? best[i + 1][j + 1] + 1 : Math.max(best[i + 1][j], best[i][j + 1]);
    }
  }
  const ink = (line: string) => line.replace(/\s/g, "").length;
  const words: Word[] = [];
  const add = (text: string, differs: boolean) => {
    const last = words[words.length - 1];
    if (last?.differs === differs) last.text += text;
    else words.push({ text, differs });
  };
  let shared = 0;
  let j = 0;
  for (let i = 0; i < a.length; i++) {
    while (j < b.length && a[i] !== b[j] && best[i][j + 1] >= best[i + 1][j]) j++;
    const match = j < b.length && a[i] === b[j];
    add(a[i], !match);
    if (match) {
      shared += ink(a[i]);
      j++;
    }
  }
  return shared < 0.6 * Math.max(ink(mine), ink(theirs)) ? whole : words;
}

// ---------- Scrolling together ----------

/** Heights in px. A conflict has a line of its own above each side's lines. */
export const ROW = 20;
export const HEAD = 24;

/** Where each region starts next to the sides, and the end of the last. Shorter sides are padded to match. */
export function sideTops(regions: ConflictRegion[]): number[] {
  return tops(
    regions.map((r) =>
      r.kind === "common"
        ? r.lines.length * ROW
        : Math.max(r.ours.length, r.theirs.length) * ROW + (r.kind === "conflict" ? HEAD : 0),
    ),
  );
}

/** Where each region starts in the result, and the end of the last. */
export function resultTops(regions: ConflictRegion[], resolution: Resolution): number[] {
  return tops(resolution.map((part, i) => ROW * Math.max(part.rows.length, regions[i].kind === "conflict" ? 1 : 0)));
}

function tops(heights: number[]): number[] {
  const out = [0];
  for (const h of heights) out.push(out[out.length - 1] + h);
  return out;
}

/** A scrolled view: how far, how tall, and how far it could go. */
export interface View {
  top: number;
  height: number;
  max: number;
}

/**
 * The point of a view to line up with another view. It slides from the top
 * edge to the bottom edge as the view scrolls, so both ends line up too.
 */
export const pointIn = ({ top, height, max }: View): number => top + (max > 0 ? (top / max) * height : 0);

/** How far to scroll a view so that `point` is its point. */
export const topFor = (point: number, { height, max }: Omit<View, "top">): number =>
  max > 0 ? (point * max) / (max + height) : 0;

/** The index of the region at `point`, given where each starts. */
export function regionAt(starts: number[], point: number): number {
  let low = 0;
  let high = starts.length - 2;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (starts[mid] <= point) low = mid;
    else high = mid - 1;
  }
  return Math.max(low, 0);
}

/** The same point in another layout of the same regions. */
export function carryOver(point: number, from: number[], to: number[]): number {
  const i = regionAt(from, point);
  const height = from[i + 1] - from[i];
  const part = height > 0 ? Math.min(1, (point - from[i]) / height) : 0;
  return to[i] + part * (to[i + 1] - to[i]);
}
