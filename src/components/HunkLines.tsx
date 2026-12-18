import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { splitRows, type DiffLayout, type SplitRow } from "../lib/diffLayout";
import { hunkWordSpans, type Span } from "../lib/wordDiff";
import type { DiffLine, Hunk } from "../types";
import { Code } from "./Code";

interface Props {
  hunk: Hunk;
  layout: DiffLayout;
  /** What each line's characters are, once highlighted. */
  kinds: (string | undefined)[] | undefined;
  picked: ReadonlySet<number> | undefined;
  /** Whether changed lines can be picked. */
  pickable: boolean;
  /** A line was clicked. Keep it the same between renders. */
  onLine: (hunk: Hunk, line: number, shift: boolean) => void;
  /** How many rows come before this hunk: those near the top are drawn right away. */
  rowsBefore: number;
}

/** Rows are drawn this many at a time, as they come near the screen. */
const CHUNK = 100;
/** Rows at the top of a diff that don't wait for that. */
const FIRST = 200;
/** A row that doesn't wrap. */
const ROW_HEIGHT = 18;
/** How far off screen rows are drawn. */
const MARGIN = "1200px 0px";

/** A hunk's lines, in one column or side by side. */
export function HunkLines({ hunk, layout, rowsBefore, ...rest }: Props) {
  const rows = useMemo(() => (layout === "split" ? splitRows(hunk.lines) : null), [hunk, layout]);
  const changed = useMemo(() => hunkWordSpans(hunk.lines), [hunk]);
  const count = rows?.length ?? hunk.lines.length;
  // Room for the highest line number, the same in every chunk.
  const digits = String(Math.max(hunk.oldStart + hunk.oldLines, hunk.newStart + hunk.newLines)).length;
  return Array.from({ length: Math.ceil(count / CHUNK) }, (_, i) => (
    <Chunk
      key={`${layout}${i}`}
      hunk={hunk}
      rows={rows}
      from={i * CHUNK}
      to={Math.min(count, (i + 1) * CHUNK)}
      first={rowsBefore + i * CHUNK < FIRST}
      digits={digits}
      changed={changed}
      {...rest}
    />
  ));
}

interface ChunkProps extends Omit<Props, "layout" | "rowsBefore"> {
  /** Null for one column, where each line is a row. */
  rows: SplitRow[] | null;
  from: number;
  to: number;
  first: boolean;
  digits: number;
  /** For each line, the characters that changed against the line it pairs with. */
  changed: (Span[] | undefined)[];
}

/** Some of a hunk's rows, as blank space of about their height until they come near the screen. */
const Chunk = memo(function Chunk({ first, ...props }: ChunkProps) {
  const [drawn, setDrawn] = useState(first || typeof IntersectionObserver === "undefined");
  const ref = useRef<HTMLDivElement>(null);
  const waited = useRef(!drawn);
  const height = (props.to - props.from) * ROW_HEIGHT;

  useEffect(() => {
    if (drawn || !ref.current) return;
    const root = ref.current.closest(".diff-body");
    const observer = new IntersectionObserver((seen) => seen.some((s) => s.isIntersecting) && setDrawn(true), {
      root,
      rootMargin: MARGIN,
    });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [drawn]);

  // Wrapped lines make it taller than the space it had. When that's above
  // what's on screen, scroll by as much, so nothing seems to move.
  useLayoutEffect(() => {
    if (!drawn || !waited.current || !ref.current) return;
    waited.current = false;
    const body = ref.current.closest(".diff-body");
    const box = ref.current.getBoundingClientRect();
    if (body && box.top < body.getBoundingClientRect().top) body.scrollTop += box.height - height;
  }, [drawn, height]);

  return <div ref={ref}>{drawn ? <Rows {...props} /> : <div style={{ height }} />}</div>;
});

function Rows({ hunk, rows, from, to, digits, kinds, changed, picked, pickable, onLine }: Omit<ChunkProps, "first">) {
  const number = <col style={{ width: `calc(${digits}ch + 14px)` }} />;
  const sign = <col style={{ width: 20 }} />;
  const onMouseDown = (line: number) => (e: React.MouseEvent) => {
    if (e.shiftKey) e.preventDefault();
    onLine(hunk, line, e.shiftKey);
  };
  const state = (line: number) =>
    `${hunk.lines[line].kind}${picked?.has(line) ? " picked" : ""}${
      pickable && hunk.lines[line].kind !== "context" ? " pickable" : ""
    }`;

  if (!rows) {
    return (
      <table className="hunk-lines diff-rows">
        <colgroup>
          {number}
          {number}
          {sign}
          <col />
        </colgroup>
        <tbody>
          {hunk.lines.slice(from, to).map((line, i) => (
            <tr key={from + i} className={`line ${state(from + i)}`} onMouseDown={onMouseDown(from + i)}>
              <td className="ln">{line.oldNo ?? ""}</td>
              <td className="ln">{line.newNo ?? ""}</td>
              <td className="sign">{SIGNS[line.kind]}</td>
              <Text line={line} kinds={kinds?.[from + i]} changed={changed[from + i]} />
            </tr>
          ))}
        </tbody>
      </table>
    );
  }

  const side = (index: number | null, which: "left" | "right") => {
    if (index === null) return <td className={`${which} none`} colSpan={3} />;
    const line = hunk.lines[index];
    const name = `${which} ${state(index)}`;
    return (
      <>
        <td className={`ln ${name}`} onMouseDown={onMouseDown(index)}>
          {(which === "left" ? line.oldNo : line.newNo) ?? ""}
        </td>
        <td className={`sign ${name}`} onMouseDown={onMouseDown(index)}>
          {SIGNS[line.kind]}
        </td>
        <Text
          line={line}
          kinds={kinds?.[index]}
          changed={changed[index]}
          name={name}
          onMouseDown={onMouseDown(index)}
        />
      </>
    );
  };
  return (
    <table className="hunk-lines diff-rows split">
      <colgroup>
        {number}
        {sign}
        <col />
        {number}
        {sign}
        <col />
      </colgroup>
      <tbody>
        {rows.slice(from, to).map((row, i) => (
          <tr key={from + i} className="line">
            {side(row.left, "left")}
            {side(row.right, "right")}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const SIGNS = { add: "+", del: "-", context: " " };

function Text(props: {
  line: DiffLine;
  kinds: string | undefined;
  changed: Span[] | undefined;
  name?: string;
  onMouseDown?: (e: React.MouseEvent) => void;
}) {
  const { line, kinds, changed, name, onMouseDown } = props;
  return (
    <td className={name ? `text ${name}` : "text"} onMouseDown={onMouseDown}>
      <Code text={line.text} kinds={kinds} changed={changed} />
      {line.noNewline && <span className="no-newline"> ⏎ no newline at end of file</span>}
    </td>
  );
}
