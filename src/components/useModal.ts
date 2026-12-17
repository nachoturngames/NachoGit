import { useEffect, useRef, useState } from "react";

/**
 * What makes a dialog modal. Escape closes it (unless `busy`), and Tab stays
 * inside `form`. Listening in the capture phase keeps those keys from also
 * reaching window listeners such as the diff view's. While open, everything
 * outside `backdrop`, the tab bar too, is inert: no focus, no clicks, hidden
 * from screen readers. Focus goes back where it was on close.
 */
export function useModal(
  backdropRef: React.RefObject<HTMLElement | null>,
  formRef: React.RefObject<HTMLElement | null>,
  busy: boolean,
  onClose: () => void,
) {
  // From the first render, as what's in the dialog may take the focus before any effect here runs.
  const [opener] = useState(() => document.activeElement);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Tab") {
        trapTab(e, formRef.current);
        return;
      }
      // Escape while an input method is composing text cancels that, not the dialog.
      if (e.key !== "Escape" || e.isComposing) return;
      e.stopPropagation();
      // Or macOS takes the window out of full screen too.
      e.preventDefault();
      if (!busyRef.current) onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [formRef, onClose]);

  useEffect(() => {
    const backdrop = backdropRef.current;
    const others: HTMLElement[] = [];
    for (let node = backdrop; node?.parentElement && node !== document.body; node = node.parentElement) {
      for (const el of node.parentElement.children) {
        if (el !== node && el instanceof HTMLElement && !el.inert) others.push(el);
      }
    }
    for (const el of others) el.inert = true;
    return () => {
      for (const el of others) el.inert = false;
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, [backdropRef, opener]);
}

/**
 * Keeps Tab and Shift+Tab cycling through the dialog's own controls. With
 * none enabled, as while it's busy, focus stays on the dialog itself.
 */
function trapTab(e: KeyboardEvent, root: HTMLElement | null) {
  if (!root) return;
  const items = [...root.querySelectorAll<HTMLElement>("input, button, textarea, select, [tabindex]")].filter(
    (el) => !el.hasAttribute("disabled") && el.tabIndex >= 0,
  );
  if (items.length === 0) {
    e.preventDefault();
    root.focus();
    return;
  }
  const first = items[0];
  const last = items[items.length - 1];
  const inside = root.contains(document.activeElement);
  if (e.shiftKey && (document.activeElement === first || !inside)) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && (document.activeElement === last || !inside)) {
    e.preventDefault();
    first.focus();
  }
}
