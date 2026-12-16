import { memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  carryOver,
  CLEARED,
  conflictIndexes,
  hasBoth,
  hasLine,
  HEAD,
  isSettled,
  LEFT_OUT,
  makeup,
  other,
  pointIn,
  regionAt,
  resultTops,
  ROW,
  setLine,
  setSide,
  setSideInFile,
  shownRows,
  shownText,
  sideLines,
  SIDES,
  sideTops,
  sourceOf,
  swapped,
  ticked,
  tickedInFile,
  topFor,
  typedInto,
  wordDiff,
  type Conflict,
  type Part,
  type Resolution,
  type Shown,
  type Ticked,
} from "../lib/conflict";
import type { SideNames } from "../lib/conflictSides";
import { IS_MAC } from "../lib/platform";
import type { ConflictRegion, ConflictSide } from "../types";
import { Icon } from "./Icon";

interface Props {
  regions: ConflictRegion[];
  resolution: Resolution;
  names: SideNames;
  /** Which conflict is current, counting from 0. */
  current: number;
  onCurrent: (conflict: number) => void;
  /** `typing` is set for changes typed into the result, which undo in bursts. */
  onChange: (resolution: Resolution, typing: boolean) => void;
  /** Share of the height the sides get, the result getting the rest. */
  share: number;
  onShare: (share: number) => void;
  /** Set to a function that brings a conflict into view. */
  jumpRef: React.Ref<(conflict: number) => void>;
  /** Keys go to this view: its tab is on screen and no dialog is open. */
  active: boolean;
  disabled: boolean;
}

const LETTER: Record<ConflictSide, string> = { ours: "A", theirs: "B" };

const ALT = IS_MAC ? "⌥" : "Alt+";

/** Extra px drawn above and below what's in view. */
const OVERSCAN = 400;

/** Width of a line in character cells, near enough to size the scrolled area. */
function cells(line: string): number {
  let n = line.length;
  for (let i = 0; i < line.length; i++) {
    const c = line.charCodeAt(i);
    // Tabs, and the wide characters of East Asian scripts.
    if (c === 9 || c >= 0x1100) n++;
  }
  return n;
}
const widest = (lines: Iterable<string>) => {
  let most = 0;
  for (const line of lines) most = Math.max(most, cells(line));
  return most;
};

/** What's in view of a scrolled area, kept as it scrolls and changes size. */
function useWindow(ref: React.RefObject<HTMLDivElement | null>) {
  const [view, setView] = useState({ top: 0, height: 600 });
  const measure = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const next = { top: el.scrollTop, height: el.clientHeight || 600 };
    setView((v) => (v.top === next.top && v.height === next.height ? v : next));
  }, [ref]);
  useLayoutEffect(() => {
    measure();
    if (!ref.current || typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(measure);
    watch.observe(ref.current);
    return () => watch.disconnect();
  }, [ref, measure]);
  return [view, measure] as const;
}

/** The two whole files side by side, and the result made from them underneath. */
export function ConflictMerge({
  regions,
  resolution,
  names,
  current,
  onCurrent,
  onChange,
  share,
  onShare,
  jumpRef,
  active,
  disabled,
}: Props) {
  const conflicts = useMemo(() => conflictIndexes(regions), [regions]);
  const beside = useMemo(() => sideTops(regions), [regions]);
  const below = useMemo(() => resultTops(regions, resolution), [regions, resolution]);

  const root = useRef<HTMLDivElement>(null);
  const oursRef = useRef<HTMLDivElement>(null);
  const theirsRef = useRef<HTMLDivElement>(null);
  const resultRef = useRef<HTMLDivElement>(null);
  const [sideView, measureSides] = useWindow(oursRef);
  const [resultView, measureResult] = useWindow(resultRef);

  // ---------- Scrolling together ----------

  /** Where a scroll made here left each area, so its event isn't taken for the user's. */
  const placed = useRef(new Map<HTMLElement, number>());
  const place = (el: HTMLElement | null, top: number) => {
    if (!el) return;
    el.scrollTop = top;
    placed.current.set(el, el.scrollTop);
  };
  const viewOf = (el: HTMLElement) => ({
    top: el.scrollTop,
    height: el.clientHeight,
    max: el.scrollHeight - el.clientHeight,
  });

  /** Lines the other areas up with `from`. */
  const lineUp = (from: ConflictSide | "result") => {
    const [ours, theirs, result] = [oursRef.current, theirsRef.current, resultRef.current];
    if (!ours || !theirs || !result) return;
    if (from === "result") {
      place(ours, topFor(carryOver(pointIn(viewOf(result)), below, beside), viewOf(ours)));
      place(theirs, ours.scrollTop);
    } else {
      const side = from === "ours" ? ours : theirs;
      place(from === "ours" ? theirs : ours, side.scrollTop);
      place(result, topFor(carryOver(pointIn(viewOf(side)), beside, below), viewOf(result)));
    }
    measureSides();
    measureResult();
  };

  const onScroll = (from: ConflictSide | "result") => (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    const at = placed.current.get(el);
    placed.current.delete(el);
    if (from === "result") measureResult();
    else measureSides();
    if (at !== undefined && Math.abs(at - el.scrollTop) < 1) return;
    lineUp(from);
    // Once the current conflict is out of sight, one in view becomes current.
    const side = oursRef.current;
    if (!side || conflicts.length === 0) return;
    const seen = (x: number) =>
      beside[conflicts[x] + 1] > side.scrollTop && beside[conflicts[x]] < side.scrollTop + side.clientHeight;
    if (seen(current)) return;
    const next = conflicts.findIndex((_, x) => seen(x));
    if (next >= 0) onCurrent(next);
  };

  /** Lines the result up with the sides, keeping conflict `x` in view. */
  const settle = (x: number) => {
    lineUp("ours");
    const el = resultRef.current;
    const region = conflicts[x];
    if (!el || region === undefined) return;
    if (below[region + 1] + ROW > el.scrollTop + el.clientHeight) place(el, below[region + 1] + ROW - el.clientHeight);
    if (below[region] - 2 * ROW < el.scrollTop) place(el, below[region] - 2 * ROW);
    measureResult();
  };

  const goTo = (x: number) => {
    const region = conflicts[x];
    const el = oursRef.current;
    if (region === undefined || !el) return;
    onCurrent(x);
    const middle = Math.min((beside[region] + beside[region + 1]) / 2, beside[region] + 100);
    place(el, Math.min(topFor(middle, viewOf(el)), beside[region] - 2 * ROW));
    settle(x);
  };

  // Opens on the current conflict.
  const opened = useRef(false);
  useLayoutEffect(() => {
    if (opened.current) return;
    opened.current = true;
    goTo(current);
  });

  // A tick changes the result's height; keep what was ticked in view.
  const typing = useRef(false);
  const drawn = useRef(resolution);
  useLayoutEffect(() => {
    if (drawn.current === resolution) return;
    drawn.current = resolution;
    if (typing.current) {
      typing.current = false;
      measureResult();
    } else settle(current);
  });

  // ---------- Choosing ----------

  const set = (region: number, part: Part) =>
    onChange(
      resolution.map((p, i) => (i === region ? part : p)),
      false,
    );

  /** The line ticked last, where a shift-click's range starts. */
  const lastTick = useRef<{ region: number; side: ConflictSide; at: number; on: boolean } | null>(null);

  const tickLine = (region: number, side: ConflictSide, at: number, shift: boolean) => {
    const conflict = regions[region] as Conflict;
    let part = resolution[region];
    const last = lastTick.current;
    onCurrent(conflicts.indexOf(region));
    if (shift && last?.region === region && last.side === side) {
      const [low, high] = [Math.min(at, last.at), Math.max(at, last.at)];
      for (let i = low; i <= high; i++) part = setLine(conflict, part, side, i, last.on);
    } else {
      const on = !hasLine(part, side, at);
      part = setLine(conflict, part, side, at, on);
      lastTick.current = { region, side, at, on };
    }
    set(region, part);
  };

  const tickSide = (region: number, side: ConflictSide) => {
    const conflict = regions[region] as Conflict;
    onCurrent(conflicts.indexOf(region));
    lastTick.current = null;
    set(region, setSide(conflict, resolution[region], side, ticked(conflict, resolution[region], side) !== "all"));
  };

  const tickFile = (side: ConflictSide) => {
    lastTick.current = null;
    onChange(setSideInFile(regions, resolution, side, tickedInFile(regions, resolution, side) !== "all"), false);
  };

  // ---------- Keys ----------

  const goToRef = useRef(goTo);
  goToRef.current = goTo;
  useImperativeHandle(jumpRef, () => (x: number) => goToRef.current(x), []);
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      goToRef.current(current + (e.key === "ArrowDown" ? 1 : -1));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, current]);

  const onGrab = (e: React.PointerEvent<HTMLDivElement>) => {
    const grip = e.currentTarget;
    const box = root.current?.getBoundingClientRect();
    if (!box || e.button !== 0) return;
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    const move = (m: PointerEvent) =>
      onShare(Math.min(0.8, Math.max(0.2, (m.clientY - box.top) / Math.max(box.height, 1))));
    const stop = () => {
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", stop);
      grip.removeEventListener("pointercancel", stop);
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", stop);
    grip.addEventListener("pointercancel", stop);
  };

  const refs = { ours: oursRef, theirs: theirsRef };
  const region = conflicts[current];
  return (
    <div className="resolve-merge" ref={root}>
      <div className="resolve-sides" style={{ height: `${share * 100}%` }}>
        {SIDES.map((side) => (
          <section key={side} className={`resolve-side ${side}`} aria-label={names[side].name}>
            <div className="resolve-side-head">
              <label
                title={`Take ${names[side].name} in every conflict. Changes that don't clash stay in from both sides.`}
              >
                {conflicts.length > 0 && (
                  <Tick
                    state={tickedInFile(regions, resolution, side)}
                    label={`Take ${names[side].name} in every conflict`}
                    onTick={() => tickFile(side)}
                    disabled={disabled}
                  />
                )}
                <Badge side={side} />
                <strong>{names[side].name}</strong>
              </label>
              <span className="muted">{names[side].role}</span>
            </div>
            <div className="resolve-code" ref={refs[side]} onScroll={onScroll(side)}>
              <SideFile
                side={side}
                name={names[side].name}
                regions={regions}
                resolution={resolution}
                conflicts={conflicts}
                tops={beside}
                view={sideView}
                current={region}
                disabled={disabled}
                onLine={tickLine}
                onSide={tickSide}
              />
            </div>
          </section>
        ))}
      </div>

      <div className="resolve-bar">
        <div className="resolve-grip" onPointerDown={onGrab} title="Drag to resize" />
        <h2>Result</h2>
        {region === undefined ? (
          <span className="muted">No conflicts left in this file. Look it over, edit it if needed, then save.</span>
        ) : (
          <>
            <button
              className="resolve-btn icon-only"
              onClick={() => goTo(current - 1)}
              disabled={current <= 0}
              aria-label="Previous conflict"
              title={`Previous conflict (${ALT}↑)`}
            >
              <Icon name="up" size={14} />
            </button>
            <button
              className="resolve-btn icon-only"
              onClick={() => goTo(current + 1)}
              disabled={current >= conflicts.length - 1}
              aria-label="Next conflict"
              title={`Next conflict (${ALT}↓)`}
            >
              <Icon name="chevron" size={14} />
            </button>
            <span className="resolve-count">
              Conflict {current + 1} of {conflicts.length}
            </span>
            <Makeup part={resolution[region]} />
            <span className="resolve-space" />
            <Original key={region} lines={(regions[region] as Conflict).base} />
            {hasBoth(resolution[region]) && (
              <button
                className="resolve-btn"
                onClick={() => set(region, swapped(resolution[region]))}
                disabled={disabled}
              >
                <Icon name="swap" size={12} />
                Swap order
              </button>
            )}
            {isSettled(resolution[region]) ? (
              <button className="resolve-btn" onClick={() => set(region, CLEARED)} disabled={disabled}>
                Clear
              </button>
            ) : (
              <button
                className="resolve-btn"
                onClick={() => set(region, LEFT_OUT)}
                disabled={disabled}
                title="Take neither side's lines"
              >
                Leave both out
              </button>
            )}
          </>
        )}
      </div>

      <div className="resolve-code resolve-result" ref={resultRef} onScroll={onScroll("result")}>
        <Result
          regions={regions}
          resolution={resolution}
          conflicts={conflicts}
          names={names}
          view={resultView}
          current={region}
          disabled={disabled}
          onCurrent={onCurrent}
          onType={(next) => {
            typing.current = true;
            onChange(next, true);
          }}
        />
      </div>
    </div>
  );
}

export function Badge({ side, title }: { side: ConflictSide; title?: string }) {
  return (
    <span className={`resolve-badge ${side}`} title={title}>
      {LETTER[side]}
    </span>
  );
}

/** A checkbox that can also be half ticked. */
function Tick({
  state,
  label,
  onTick,
  disabled,
}: {
  state: Ticked;
  label: string;
  onTick: () => void;
  disabled: boolean;
}) {
  return (
    <input
      type="checkbox"
      ref={(el) => {
        if (el) el.indeterminate = state === "some";
      }}
      checked={state === "all"}
      onChange={onTick}
      disabled={disabled}
      aria-label={label}
    />
  );
}

/** What the current conflict's result is made of, in a few words. */
function Makeup({ part }: { part: Part }) {
  const { order, typed } = makeup(part);
  return (
    <span className="resolve-makeup" role="status">
      {!isSettled(part) ? (
        <span className="resolve-open">Nothing chosen yet</span>
      ) : part.empty === "none" ? (
        <span className="muted">Both sides left out</span>
      ) : part.empty ? (
        <>
          <Badge side={part.empty} />
          <span className="muted">removes these lines</span>
        </>
      ) : (
        <>
          {order.length > 4 ? (
            <>
              <Badge side="ours" />
              <span className="muted">mixed with</span>
              <Badge side="theirs" />
            </>
          ) : (
            order.map((side, i) => (
              <span key={i} className="resolve-makeup">
                {i > 0 && <span className="muted">then</span>}
                <Badge side={side} />
              </span>
            ))
          )}
          {typed > 0 && (
            <span className="muted">
              {order.length > 0 ? "+ " : ""}
              {typed} line{typed === 1 ? "" : "s"} typed
            </span>
          )}
        </>
      )}
    </span>
  );
}

/** The lines before either side changed them, when git's conflict style includes them. */
function Original({ lines }: { lines: string[] | null }) {
  const [open, setOpen] = useState(false);
  if (!lines) return null;
  return (
    <>
      <button
        className="resolve-btn"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        title="The lines before either side changed them"
      >
        Original
      </button>
      {open && (
        <div className="resolve-original" role="region" aria-label="Original lines">
          {lines.length === 0 ? <span className="muted">No lines here</span> : <pre>{lines.join("\n")}</pre>}
        </div>
      )}
    </>
  );
}

/** The regions in view, with the first and last index to draw. */
function inView(tops: number[], view: { top: number; height: number }): [number, number] {
  if (tops.length < 2) return [0, -1];
  return [regionAt(tops, view.top - OVERSCAN), regionAt(tops, view.top + view.height + OVERSCAN)];
}

/** The rows of a region to draw, given where its first one is. */
function slice(count: number, top: number, view: { top: number; height: number }): [number, number] {
  const from = Math.floor((view.top - OVERSCAN - top) / ROW);
  const to = Math.ceil((view.top + view.height + OVERSCAN - top) / ROW);
  return [Math.min(count, Math.max(0, from)), Math.min(count, Math.max(0, to))];
}

/** One side's whole file, with checkboxes on its conflicts. Draws only what's in view. */
const SideFile = memo(function SideFile({
  side,
  name,
  regions,
  resolution,
  conflicts,
  tops,
  view,
  current,
  disabled,
  onLine,
  onSide,
}: {
  side: ConflictSide;
  name: string;
  regions: ConflictRegion[];
  resolution: Resolution;
  conflicts: number[];
  tops: number[];
  view: { top: number; height: number };
  /** The region of the current conflict. */
  current: number | undefined;
  disabled: boolean;
  onLine: (region: number, side: ConflictSide, at: number, shift: boolean) => void;
  onSide: (region: number, side: ConflictSide) => void;
}) {
  const starts = useMemo(() => {
    const out = [1];
    for (const r of regions) out.push(out[out.length - 1] + sideLines(r, side).length);
    return out;
  }, [regions, side]);
  const width = useMemo(() => widest(regions.flatMap((r) => sideLines(r, side))), [regions, side]);

  const [first, last] = inView(tops, view);
  const blocks = [];
  for (let i = first; i <= last; i++) {
    const region = regions[i];
    const lines = sideLines(region, side);
    const conflict = region.kind === "conflict" ? region : null;
    const head = conflict ? HEAD : 0;
    const height = tops[i + 1] - tops[i];
    const [from, to] = slice(lines.length, tops[i] + head, view);
    const mine = region.kind === "merged" && sourceOf(region) === side;
    const part = resolution[i];
    const all = conflict ? ticked(conflict, part, side) : "none";
    const what =
      lines.length === 0
        ? "Take this side, which has no lines here"
        : lines.length === 1
          ? "Take this line"
          : `Take these ${lines.length} lines`;
    blocks.push(
      <div
        key={i}
        className={[
          "resolve-region",
          conflict && "conflict",
          conflict && isSettled(part) && "done",
          i === current && "current",
          mine && "merged",
        ]
          .filter(Boolean)
          .join(" ")}
        style={{ top: tops[i], height }}
        role={conflict ? "group" : undefined}
        aria-label={conflict ? `Conflict ${conflicts.indexOf(i) + 1}, ${name}` : undefined}
        title={mine ? `Only ${name} changed these lines, so they're in the result already.` : undefined}
      >
        {conflict && (
          <label className={`resolve-line head${all === "all" ? " on" : ""}`}>
            <span className="resolve-gutter">
              <Tick state={all} label={what} onTick={() => onSide(i, side)} disabled={disabled} />
            </span>
            <span className="resolve-text">{what}</span>
          </label>
        )}
        {lines.slice(from, to).map((text, k) => {
          const at = from + k;
          const top = head + at * ROW;
          const number = starts[i] + at;
          if (!conflict) {
            return (
              <div key={at} className="resolve-line" style={{ top }}>
                <span className="resolve-gutter">
                  <i>{number}</i>
                </span>
                <span className="resolve-text">{text}</span>
              </div>
            );
          }
          const on = hasLine(part, side, at);
          return (
            <div
              key={at}
              className={`resolve-line pickable${on ? " on" : ""}`}
              style={{ top }}
              // Shift-click picks a range here, not text.
              onMouseDown={(e) => e.shiftKey && e.preventDefault()}
              onClick={(e) => {
                // Selecting text to copy it isn't a click on the line.
                if (disabled || (window.getSelection()?.isCollapsed === false && !e.shiftKey)) return;
                onLine(i, side, at, e.shiftKey);
              }}
            >
              <span className="resolve-gutter">
                <input
                  type="checkbox"
                  checked={on}
                  readOnly
                  disabled={disabled}
                  aria-label={`Line ${number} of ${name}`}
                />
                <i>{number}</i>
              </span>
              <span className="resolve-text">
                {wordDiff(text, conflict[other(side)][at]).map((w, n) =>
                  w.differs ? <mark key={n}>{w.text}</mark> : w.text,
                )}
              </span>
            </div>
          );
        })}
        {head + lines.length * ROW < height && (
          <div className="resolve-filler" style={{ top: head + lines.length * ROW }}>
            <span className="resolve-gutter" />
          </div>
        )}
      </div>,
    );
  }
  return (
    <div
      className="resolve-lines"
      style={{ height: tops[tops.length - 1] + ROW, width: `max(100%, calc(${width}ch + 90px))` }}
    >
      {blocks}
    </div>
  );
});

/** The result: a text box over rows that show where each line came from. */
function Result({
  regions,
  resolution,
  conflicts,
  names,
  view,
  current,
  disabled,
  onCurrent,
  onType,
}: {
  regions: ConflictRegion[];
  resolution: Resolution;
  conflicts: number[];
  names: SideNames;
  view: { top: number; height: number };
  current: number | undefined;
  disabled: boolean;
  onCurrent: (conflict: number) => void;
  onType: (next: Resolution) => void;
}) {
  const box = useRef<HTMLTextAreaElement>(null);
  const rows = useMemo(() => shownRows(regions, resolution), [regions, resolution]);
  const text = useMemo(() => shownText(rows), [rows]);
  const width = useMemo(() => widest(rows.map((r) => r.row?.text ?? "")), [rows]);
  // Blank stand-ins for empty conflicts aren't lines of the file.
  const numbers = useMemo(() => {
    let n = 0;
    return rows.map((r) => (r.row ? ++n : 0));
  }, [rows]);

  // Setting a text box's text from here moves its caret; put it back.
  const caret = useRef(0);
  useLayoutEffect(() => {
    const el = box.current;
    if (el && document.activeElement === el && el.selectionStart !== caret.current) {
      el.setSelectionRange(caret.current, caret.current);
    }
  }, [text]);

  const lineAt = (value: string, at: number) => {
    let line = 0;
    for (let i = value.indexOf("\n"); i >= 0 && i < at; i = value.indexOf("\n", i + 1)) line++;
    return line;
  };
  const enter = (region: number | undefined) => {
    const x = region === undefined ? -1 : conflicts.indexOf(region);
    if (x >= 0 && region !== current) onCurrent(x);
  };

  const [from, to] = slice(rows.length, 0, view);
  const drawn = rows.slice(from, to).map((shown, k) => ({ ...shown, at: from + k }));
  const edge = (at: number, region: number) =>
    region !== current
      ? ""
      : `${rows[at - 1]?.region !== region ? " first" : ""}${rows[at + 1]?.region !== region ? " last" : ""}`;

  return (
    <div
      className="resolve-lines resolve-editor"
      style={{ height: (rows.length + 1) * ROW, width: `max(100%, calc(${width}ch + 90px))` }}
    >
      <div className="resolve-result-gutter" aria-hidden="true">
        {drawn.map(({ at, region, row }) => {
          const conflict = regions[region].kind === "conflict";
          const state = conflict ? (isSettled(resolution[region]) ? " done" : " open") : "";
          return (
            <div
              key={at}
              className={`resolve-mark${state}${region === current ? " current" : ""}`}
              style={{ top: at * ROW }}
            >
              <Source row={row} names={names} />
              {row && <i>{numbers[at]}</i>}
            </div>
          );
        })}
      </div>
      <div className="resolve-paper">
        {drawn.map(({ at, region, row }) => {
          if (row?.from === "both" && region !== current) return null;
          const open = !row && !isSettled(resolution[region]);
          const kind = !row ? (open ? "ask" : "none") : row.from;
          return (
            <div key={at} className={`resolve-tint ${kind}${edge(at, region)}`} style={{ top: at * ROW }}>
              {!row &&
                (open ? `Conflict ${conflicts.indexOf(region) + 1}: tick lines above, or type here` : "No lines here")}
            </div>
          );
        })}
        <textarea
          ref={box}
          value={text}
          aria-label="Result"
          disabled={disabled}
          wrap="off"
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
          autoComplete="off"
          onChange={(e) => {
            const { value, selectionStart } = e.target;
            caret.current = selectionStart;
            const next = typedInto(regions, resolution, value, lineAt(value, selectionStart));
            onType(next.resolution);
            enter(next.region);
          }}
          onSelect={(e) => {
            const { value, selectionStart } = e.currentTarget;
            caret.current = selectionStart;
            enter(rows[lineAt(value, selectionStart)]?.region);
          }}
        />
      </div>
    </div>
  );
}

function Source({ row, names }: { row: Shown["row"]; names: SideNames }) {
  if (!row || row.from === "both") return null;
  if (row.from !== "typed") return <Badge side={row.from} title={`From ${names[row.from].name}`} />;
  return (
    <span className="resolve-typed" title="Typed by hand">
      <Icon name="pencil" size={12} />
    </span>
  );
}
