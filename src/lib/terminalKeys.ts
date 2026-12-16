/** Who a key pressed in a terminal is for. "copy" and "paste" are the terminal's clipboard shortcuts. */
export type KeyOwner = "app" | "terminal" | "copy" | "paste";

type Key = Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "shiftKey" | "altKey" | "metaKey">;

/** The shortcut that shows and hides the terminal, the same on every system. */
export const TOGGLE_KEYS = "Ctrl+`";

/** Ctrl+`, by the key's place: it types something else on many keyboards. */
export function isToggle(e: Key): boolean {
  return e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && (e.code === "Backquote" || e.key === "`");
}

/**
 * A terminal gets every key but a few. On a Mac the app's shortcuts use ⌘,
 * which terminals have no use for. Elsewhere both use Ctrl, and the terminal
 * wins: Ctrl+W deletes a word there rather than closing the tab. Switching
 * tabs and hiding the terminal always work, so there's a way out.
 */
export function keyOwner(e: Key, system: { mac: boolean; windows: boolean }, hasSelection: boolean): KeyOwner {
  if (isToggle(e) || (e.ctrlKey && e.key === "Tab")) return "app";
  if (system.mac) return e.metaKey ? "app" : "terminal";
  if (!e.ctrlKey || e.altKey || e.metaKey) return "terminal";
  const key = e.key.toLowerCase();
  // Ctrl+C has to interrupt. On Windows it also copies, if there's something to copy.
  if (key === "c" && (e.shiftKey || (system.windows && hasSelection))) return "copy";
  if (key === "v" && (e.shiftKey || system.windows)) return "paste";
  return "terminal";
}
