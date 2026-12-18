import type { DiffLine } from "../types";

/** A run of characters in a line, from `[0]` up to but not including `[1]`. */
export type Span = [number, number];

/** Lines longer than this aren't compared word by word: it would be slow, and they're likely generated. */
const MAX_LINE = 1_000;
/** Below this share of characters in common, two lines count as rewritten, not edited. */
const MIN_SAME = 0.4;
/**
 * Comparing two lines fills a table of one token of each by one of the other. A pair of lines with more than
 * this many isn't compared: they're dense with punctuation, likely data.
 */
const MAX_CELLS = 250_000;
/** And a hunk stops being compared once its lines have filled this many, so a big one can't hold up the diff. */
export const HUNK_CELLS = 4_000_000;

/** Words, runs of spaces, and single other characters. */
const TOKEN = /\w+|\s+|[^\w\s]/gu;

function tokens(text: string): string[] {
  return text.match(TOKEN) ?? [];
}

/**
 * The parts of `a` and `b` that differ, word by word, or null when the lines
 * have too little in common for that to help.
 */
export function wordSpans(a: string, b: string): { old: Span[]; new: Span[] } | null {
  if (a === b || a.length > MAX_LINE || b.length > MAX_LINE) return null;
  const x = tokens(a);
  const y = tokens(b);
  return x.length * y.length > MAX_CELLS ? null : compare(a, b, x, y);
}

/** `wordSpans` for lines already split into tokens. */
function compare(a: string, b: string, x: string[], y: string[]): { old: Span[]; new: Span[] } | null {
  // Longest common subsequence of the tokens, from the end.
  const width = y.length + 1;
  const table = new Uint16Array((x.length + 1) * width);
  for (let i = x.length - 1; i >= 0; i--) {
    for (let j = y.length - 1; j >= 0; j--) {
      table[i * width + j] =
        x[i] === y[j]
          ? table[(i + 1) * width + j + 1] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }
  const keepX = new Array<boolean>(x.length).fill(false);
  const keepY = new Array<boolean>(y.length).fill(false);
  for (let i = 0, j = 0; i < x.length && j < y.length;) {
    if (x[i] === y[j]) {
      keepX[i++] = true;
      keepY[j++] = true;
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) i++;
    else j++;
  }
  const same = x.reduce((n, t, i) => n + (keepX[i] ? t.length : 0), 0);
  if (same < MIN_SAME * Math.max(a.length, b.length)) return null;
  return { old: spans(x, keepX), new: spans(y, keepY) };
}

/** The runs of tokens that aren't kept, as character spans. */
function spans(list: string[], kept: boolean[]): Span[] {
  const out: Span[] = [];
  let at = 0;
  list.forEach((token, i) => {
    const end = at + token.length;
    if (!kept[i]) {
      const last = out[out.length - 1];
      if (last && last[1] === at) last[1] = end;
      else out.push([at, end]);
    }
    at = end;
  });
  return out;
}

/**
 * For each line of a hunk, the spans that changed against the line it pairs
 * with: removed and added lines pair up in order, as side by side shows them.
 * Lines with no partner, or too different from it, have none.
 */
export function hunkWordSpans(lines: DiffLine[]): (Span[] | undefined)[] {
  const out: (Span[] | undefined)[] = new Array(lines.length);
  // What's left of HUNK_CELLS; past it, the rest of the hunk has none.
  let left = HUNK_CELLS;
  for (let i = 0; i < lines.length;) {
    if (lines[i].kind !== "del") {
      i++;
      continue;
    }
    const delFrom = i;
    while (i < lines.length && lines[i].kind === "del") i++;
    const addFrom = i;
    while (i < lines.length && lines[i].kind === "add") i++;
    const pairs = Math.min(addFrom - delFrom, i - addFrom);
    for (let p = 0; p < pairs; p++) {
      const a = lines[delFrom + p].text;
      const b = lines[addFrom + p].text;
      if (a === b || a.length > MAX_LINE || b.length > MAX_LINE) continue;
      const x = tokens(a);
      const y = tokens(b);
      const cells = x.length * y.length;
      if (cells > MAX_CELLS) continue;
      if (cells > left) return out;
      left -= cells;
      const found = compare(a, b, x, y);
      if (!found) continue;
      out[delFrom + p] = found.old;
      out[addFrom + p] = found.new;
    }
  }
  return out;
}
