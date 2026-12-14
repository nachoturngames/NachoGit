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

/** Picks each query character's next occurrence, at a word start if there's one, else anywhere. */
function pick(text: string, lower: string, query: string, preferStarts: boolean): number[] | null {
  const positions: number[] = [];
  let from = 0;
  for (const c of query) {
    let at = lower.indexOf(c, from);
    if (at < 0) return null;
    if (preferStarts && !wordStart(text, at)) {
      for (let i = lower.indexOf(c, at + 1); i >= 0; i = lower.indexOf(c, i + 1)) {
        if (wordStart(text, i)) {
          at = i;
          break;
        }
      }
    }
    positions.push(at);
    from = at + 1;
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
  let best: FuzzyMatch | null = null;
  for (const preferStarts of [true, false]) {
    const positions = pick(text, lower, q, preferStarts);
    const m = positions && score(text, positions, false);
    if (m && (!best || m.score > best.score)) best = m;
  }
  return best;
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
