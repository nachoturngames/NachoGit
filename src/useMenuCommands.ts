import { listen } from "@tauri-apps/api/event";
import { useEffect, useRef } from "react";

/**
 * Runs the macOS menu bar's commands for the tab on screen: `commands` by menu item id, as set in
 * src-tauri/src/lib.rs. Those about tabs themselves are App's. Nothing runs while a dialog is open.
 */
export function useMenuCommands(active: boolean, commands: Partial<Record<string, () => void>>) {
  const latest = useRef(commands);
  latest.current = commands;
  useEffect(() => {
    if (!active) return;
    const stop = listen<string>("menu", (e) => {
      if (document.querySelector('[aria-modal="true"]')) return;
      latest.current[e.payload]?.();
      // There are no events outside the app, as in tests.
    }).catch(() => undefined);
    return () => void stop.then((unlisten) => unlisten?.());
  }, [active]);
}
