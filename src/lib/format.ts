const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });

const short = new Intl.RelativeTimeFormat(undefined, { style: "narrow" });

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 365 * 24 * 3600],
  ["month", 30 * 24 * 3600],
  ["week", 7 * 24 * 3600],
  ["day", 24 * 3600],
  ["hour", 3600],
  ["minute", 60],
];

/** "3 days ago", "in 2 hours", "now". */
export function relativeTime(seconds: number, now = Date.now() / 1000): string {
  return since(relative, seconds, now);
}

/** "3d ago", "in 2h", "now", for where there's little room. */
export function shortTime(seconds: number, now = Date.now() / 1000): string {
  return since(short, seconds, now);
}

function since(format: Intl.RelativeTimeFormat, seconds: number, now: number): string {
  const diff = seconds - now;
  for (const [unit, size] of UNITS) {
    if (Math.abs(diff) >= size) return format.format(Math.round(diff / size), unit);
  }
  return relative.format(0, "second");
}

export function fullDate(seconds: number): string {
  return new Date(seconds * 1000).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

export function shortId(id: string): string {
  return id.slice(0, 7);
}

/** Up to two initials for a node avatar: "Ana Lopez" → "AL". */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "?";
  const first = words[0][0];
  const last = words.length > 1 ? words[words.length - 1][0] : "";
  return (first + last).toUpperCase();
}

/**
 * The branch a remote branch follows on its remote, which checking it out
 * names the local branch after: "main" for "origin/main", "topic/sub" for
 * "team/up/topic/sub". Without the backend's answer, what follows the first
 * slash.
 */
export function remoteBranchName(ref: { short: string; branch?: string | null }): string {
  return ref.branch ?? ref.short.slice(ref.short.indexOf("/") + 1);
}
