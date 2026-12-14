/** How well a query matched a text, and which characters it matched. */
export interface FuzzyMatch {
  score: number;
  /** Indexes in the text of the matched characters, in order. */
  positions: number[];
}

/** Whether `text[i]` starts a word: after a separator, or a capital after a small letter. */
function wordStart(text: string, i: number): boolean {
  if (i === 0) return true;
  const prev = text[i - 1];
  const cur = text[i];
  if (!/[\p{L}\p{N}]/u.test(prev)) return true;
  return prev !== prev.toUpperCase() && cur !== cur.toLowerCase() && cur === cur.toUpperCase();
}

function score(text: string, positions: number[], whole: boolean): FuzzyMatch | null {
  let total = 0;
  // Runs of matched characters that start inside a word: the sign of a
  // scattered match, such as "tbr" in "Set branch".
  let scattered = 0;
  positions.forEach((p, i) => {
    const follows = i > 0 && positions[i - 1] === p - 1;
    const start = wordStart(text, p);
    total += 1 + (start ? 8 : 0) + (follows ? 5 : 0);
    if (!follows && !start) scattered++;
  });
  if (!whole && scattered > Math.floor(positions.length / 4)) return null;
  total -= Math.min(positions[0] ?? 0, 20) * 0.5;
  total -= text.length * 0.05;
  if (whole) total += 20;
  return { score: total, positions };
}

/** What starting a run inside a word costs, so the best match has as few of those as it can. */
const SCATTER_COST = 100;

/**
 * The positions matching `query` in order that score best: fewest runs
 * starting inside words first, then the most word starts and adjacent
 * characters. Null if the characters aren't all there in order.
 */
function pick(text: string, lower: string, query: string): number[] | null {
  const n = lower.length;
  const starts = Array.from({ length: n }, (_, j) => wordStart(text, j));
  const bonus = (j: number) => 1 + (starts[j] ? 8 : 0);
  // value[j] is the best total with the current query character at j.
  let value = new Float64Array(n).fill(-Infinity);
  const from: Int32Array[] = [];
  for (let j = 0; j < n; j++) {
    if (lower[j] === query[0]) value[j] = bonus(j) - (starts[j] ? 0 : SCATTER_COST);
  }
  from.push(new Int32Array(n).fill(-1));
  for (let i = 1; i < query.length; i++) {
    const next = new Float64Array(n).fill(-Infinity);
    const back = new Int32Array(n).fill(-1);
    // The best value, and where, among positions at least two before j.
    let bestBefore = -Infinity;
    let bestAt = -1;
    for (let j = 1; j < n; j++) {
      if (j >= 2 && value[j - 2] > bestBefore) {
        bestBefore = value[j - 2];
        bestAt = j - 2;
      }
      if (lower[j] !== query[i]) continue;
      const adjacent = value[j - 1] + 5;
      const apart = bestBefore - (starts[j] ? 0 : SCATTER_COST);
      if (adjacent === -Infinity && apart === -Infinity) continue;
      if (adjacent >= apart) {
        next[j] = adjacent + bonus(j);
        back[j] = j - 1;
      } else {
        next[j] = apart + bonus(j);
        back[j] = bestAt;
      }
    }
    value = next;
    from.push(back);
  }
  let end = -1;
  for (let j = 0; j < n; j++) if (value[j] > -Infinity && (end < 0 || value[j] > value[end])) end = j;
  if (end < 0) return null;
  const positions = new Array<number>(query.length);
  for (let i = query.length - 1, j = end; i >= 0; i--) {
    positions[i] = j;
    j = from[i][j];
  }
  return positions;
}

/**
 * Matches `query` against `text`, ignoring case and spaces in the query: its
 * characters must appear in order. A blank query matches everything with a
 * score of 0. Null when there's no match, or only a scattered one.
 */
export function fuzzyMatch(text: string, query: string): FuzzyMatch | null {
  const q = query.toLowerCase().replace(/\s+/g, "");
  if (!q) return { score: 0, positions: [] };
  const lower = text.toLowerCase();
  // The query as it's typed, all in one piece, beats any other match.
  const phrase = query.trim().toLowerCase().replace(/\s+/g, " ");
  const at = lower.indexOf(phrase);
  if (at >= 0) {
    const positions = phrase.split("").flatMap((c, i) => (c === " " ? [] : [at + i]));
    return score(text, positions, true);
  }
  const positions = pick(text, lower, q);
  return positions && score(text, positions, false);
}

/**
 * Matches a file path, favoring matches within its name: "toolbar" should
 * find "src/components/Toolbar.tsx" before "src/toolbar-old/index.ts".
 */
export function fuzzyMatchPath(path: string, query: string): FuzzyMatch | null {
  const slash = path.lastIndexOf("/");
  if (slash >= 0) {
    const name = fuzzyMatch(path.slice(slash + 1), query);
    if (name && query.trim()) {
      return { score: name.score + 15, positions: name.positions.map((p) => p + slash + 1) };
    }
  }
  return fuzzyMatch(path, query);
}
