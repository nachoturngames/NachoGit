import { useEffect, useRef } from "react";

const KEY = "nachogit.detailsWidth";
const DEFAULT_W = 320;
const MIN_W = 260;
const MAX_W = 720;

function clamp(width: number): number {
  // Leave the graph at least half the window.
  return Math.round(Math.min(MAX_W, window.innerWidth / 2, Math.max(MIN_W, width)));
}

function saved(): number {
  try {
    const w = Number(localStorage.getItem(KEY));
    if (w >= MIN_W && w <= MAX_W) return w;
  } catch {
    // Storage blocked: use the default.
  }
  return DEFAULT_W;
}

/**
 * The drag handle on the left edge of the details or staging panel. It sets
 * `--details-w` on the window's grid, which sizes that column, and
 * remembers the width.
 */
export function PanelResizer() {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    ref.current?.parentElement?.style.setProperty("--details-w", `${clamp(saved())}px`);
  }, []);

  function start(e: React.PointerEvent) {
    e.preventDefault();
    const grid = ref.current?.parentElement;
    if (!grid) return;
    const startX = e.clientX;
    const startW = saved();
    let width = startW;
    document.body.classList.add("resizing");
    const move = (ev: PointerEvent) => {
      width = clamp(startW + startX - ev.clientX);
      grid.style.setProperty("--details-w", `${width}px`);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      document.body.classList.remove("resizing");
      try {
        localStorage.setItem(KEY, String(width));
      } catch {
        // Not remembered; fine.
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  function reset() {
    ref.current?.parentElement?.style.setProperty("--details-w", `${clamp(DEFAULT_W)}px`);
    try {
      localStorage.removeItem(KEY);
    } catch {
      // Nothing to forget.
    }
  }

  return (
    <div
      ref={ref}
      className="panel-resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the side panel"
      title="Drag to resize; double-click to reset"
      onPointerDown={start}
      onDoubleClick={reset}
    />
  );
}
