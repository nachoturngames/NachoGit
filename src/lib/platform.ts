/** Whether shortcuts use ⌘ (macOS) rather than Ctrl. */
export const IS_MAC = /Mac|iPhone|iPad/.test(navigator.userAgent);

export const IS_WINDOWS = /Windows/.test(navigator.userAgent);

/** The shortcut modifier as written in tooltips: "⌘" or "Ctrl+". */
export const MOD = IS_MAC ? "⌘" : "Ctrl+";
