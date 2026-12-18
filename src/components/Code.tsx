import { memo } from "react";
import type { Span } from "../lib/wordDiff";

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

/**
 * A line of code, in color when `kinds` (from `highlight`) is there, with the
 * characters in `changed` (from `wordSpans`) marked.
 */
export const Code = memo(function Code(props: { text: string; kinds?: string; changed?: Span[] }) {
  const { text, changed } = props;
  if (text.length > MAX_LINE) return text;
  const kinds = props.kinds?.length === text.length ? props.kinds : undefined;
  if (!kinds && !changed?.length) return text;
  const marked = new Uint8Array(text.length);
  for (const [from, to] of changed ?? []) marked.fill(1, from, to);
  const kind = (i: number) => kinds?.[i] ?? "";
  const parts: React.ReactNode[] = [];
  for (let from = 0; from < text.length;) {
    let to = from + 1;
    while (to < text.length && kind(to) === kind(from) && marked[to] === marked[from]) to++;
    const name = [CLASSES[kind(from)], marked[from] ? "word-change" : ""].filter(Boolean).join(" ");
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
