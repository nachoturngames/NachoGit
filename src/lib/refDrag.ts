/**
 * Dragging a branch or tag onto another, with pointer events rather than
 * HTML drag and drop, which Tauri's file-drop handling turns off on Windows.
 *
 * Anything that can be dropped on carries `data-ref` with the full ref name.
 * While dragging, a label follows the pointer and the ref under it gets the
 * `drop-target` class.
 */

/** How far the pointer moves before a press becomes a drag. */
export const DRAG_THRESHOLD = 5;

const ATTR = "data-ref";

/** The full ref name of the drop target at or around `el`, if any. */
function refAt(el: EventTarget | null): { name: string; el: Element } | null {
  const hit = el instanceof Element ? el.closest(`[${ATTR}]`) : null;
  const name = hit?.getAttribute(ATTR);
  return hit && name ? { name, el: hit } : null;
}

/**
 * Starts tracking a press on the ref `source` (full name, shown as `label`).
 * Once it moves past the threshold it's a drag; letting go over another ref
 * calls `onDrop` with that ref's full name and where the pointer was.
 * Escape, losing focus or a cancelled pointer abandon it. A drag is never
 * also a click on what it started or ended on.
 */
export function startRefDrag(
  e: { button: number; clientX: number; clientY: number },
  source: string,
  label: string,
  onDrop: (target: string, at: { x: number; y: number }) => void,
): void {
  if (e.button !== 0) return;
  const start = { x: e.clientX, y: e.clientY };
  let ghost: HTMLElement | null = null;
  let over: Element | null = null;

  const highlight = (el: Element | null) => {
    if (el === over) return;
    over?.classList.remove("drop-target");
    el?.classList.add("drop-target");
    over = el;
  };

  const move = (ev: PointerEvent) => {
    if (!ghost) {
      if (Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < DRAG_THRESHOLD) return;
      ghost = document.createElement("div");
      ghost.className = "ref-drag-ghost";
      ghost.textContent = label;
      document.body.appendChild(ghost);
      document.body.classList.add("ref-dragging");
    }
    ghost.style.transform = `translate(${ev.clientX + 12}px, ${ev.clientY + 10}px)`;
    const hit = refAt(ev.target);
    highlight(hit && hit.name !== source ? hit.el : null);
  };

  const finish = (ev: PointerEvent | null) => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", cancel);
    window.removeEventListener("keydown", key, true);
    window.removeEventListener("blur", cancel);
    if (!ghost) return;
    ghost.remove();
    document.body.classList.remove("ref-dragging");
    highlight(null);
    // The browser follows the release with a click on whatever the press
    // and release had in common; that isn't the user clicking.
    const swallow = (c: Event) => {
      c.stopPropagation();
      c.preventDefault();
    };
    window.addEventListener("click", swallow, true);
    setTimeout(() => window.removeEventListener("click", swallow, true));
    const hit = ev && refAt(ev.target);
    if (ev && hit && hit.name !== source) onDrop(hit.name, { x: ev.clientX, y: ev.clientY });
  };
  const up = (ev: PointerEvent) => finish(ev);
  const cancel = () => finish(null);
  const key = (ev: KeyboardEvent) => {
    if (ev.key !== "Escape" || !ghost) return;
    ev.stopPropagation();
    ev.preventDefault();
    finish(null);
  };

  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", cancel);
  window.addEventListener("keydown", key, true);
  window.addEventListener("blur", cancel);
}
