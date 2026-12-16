import { memo } from "react";

/** Class names for the letters `highlight` marks text with. */
const CLASSES: Record<string, string> = {
  k: "tok-keyword",
  s: "tok-string",
  c: "tok-comment",
  n: "tok-number",
  t: "tok-type",
  f: "tok-function",
  a: "tok-property",
};

/** A longer line is likely generated, and would take thousands of elements. */
const MAX_LINE = 2_000;

/** A line of code, in color when `kinds` (from `highlight`) is there. */
export const Code = memo(function Code({ text, kinds }: { text: string; kinds?: string }) {
  if (!kinds || kinds.length !== text.length || text.length > MAX_LINE) return text;
  const parts: React.ReactNode[] = [];
  for (let from = 0; from < text.length;) {
    let to = from + 1;
    while (to < text.length && kinds[to] === kinds[from]) to++;
    const name = CLASSES[kinds[from]];
    const part = text.slice(from, to);
    parts.push(
      name ? (
        <span key={from} className={name}>
          {part}
        </span>
      ) : (
        part
      ),
    );
    from = to;
  }
  return parts;
});
