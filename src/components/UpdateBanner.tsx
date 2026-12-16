import { useEffect, useRef, useState } from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { busyTerminals, logError } from "../api";

type State =
  | { phase: "idle" }
  | { phase: "available"; update: Update }
  | { phase: "installing"; update: Update; percent: number | null }
  | { phase: "failed"; update: Update; message: string };

/** Stands for whatever runs when that can't be told. */
const UNKNOWN = -1;

/**
 * Asks before a restart that would stop what runs in terminals, as quitting
 * does. `agreed` keeps what the user already said yes to.
 */
async function mayStop(agreed: Set<number>): Promise<boolean> {
  const running = await busyTerminals().catch((e) => {
    logError(`Couldn't tell what runs before an update: ${e}`);
    return [{ id: UNKNOWN, name: "" }];
  });
  if (running.every((t) => agreed.has(t.id))) return true;
  const what = running.some((t) => t.id === UNKNOWN)
    ? "NachoGit couldn't check whether anything is running in its terminals."
    : `Still running: ${running.map((t) => t.name).join(", ")}.`;
  const go = await ask(`${what} Restarting NachoGit stops what's running in its terminals.`, {
    title: "Install and restart?",
    kind: "warning",
    okLabel: "Stop and Restart",
    cancelLabel: "Cancel",
  });
  if (go) for (const t of running) agreed.add(t.id);
  return go;
}

/**
 * Checks GitHub Releases for a newer NachoGit once at startup and offers to
 * install it. Development builds don't check: they have no signed release to
 * compare against.
 */
export function UpdateBanner({ hidden = false }: { hidden?: boolean }) {
  const [state, setState] = useState<State>({ phase: "idle" });
  const [dismissed, setDismissed] = useState(false);
  const downloaded = useRef(false);

  useEffect(() => {
    if (import.meta.env.DEV) return;
    let cancelled = false;
    check()
      .then((update) => {
        if (!cancelled && update) setState({ phase: "available", update });
      })
      // Offline, or no release published yet: nothing to offer.
      .catch((e) => console.warn("Update check failed:", e));
    return () => {
      cancelled = true;
    };
  }, []);

  if (state.phase === "idle" || dismissed || hidden) return null;
  const { update } = state;

  async function install() {
    const agreed = new Set<number>();
    if (!(await mayStop(agreed))) return;
    let total = 0;
    let done = 0;
    setState({ phase: "installing", update, percent: null });
    try {
      if (!downloaded.current) {
        await update.download((event) => {
          if (event.event === "Started") total = event.data.contentLength ?? 0;
          if (event.event === "Progress") {
            done += event.data.chunkLength;
            setState({ phase: "installing", update, percent: total > 0 ? Math.round((done / total) * 100) : null });
          }
        });
        downloaded.current = true;
      }
      // More may have been started meanwhile. Before installing, as on Windows that ends the app.
      if (!(await mayStop(agreed))) {
        setState({ phase: "available", update });
        return;
      }
      await update.install();
      await relaunch();
    } catch (e) {
      downloaded.current = false;
      setState({ phase: "failed", update, message: String(e) });
    }
  }

  return (
    <div className="update-banner" role="status">
      <span>
        {state.phase === "installing"
          ? `Installing NachoGit ${update.version}${state.percent === null ? "…" : ` (${state.percent}%)`}`
          : state.phase === "failed"
            ? `Couldn't install NachoGit ${update.version}: ${state.message}`
            : `NachoGit ${update.version} is available.`}
      </span>
      {state.phase !== "installing" && (
        <div className="banner-actions">
          <button className="link" onClick={() => void install()}>
            {state.phase === "failed" ? "Try again" : "Install and restart"}
          </button>
          <button className="link" onClick={() => setDismissed(true)}>
            Later
          </button>
        </div>
      )}
    </div>
  );
}
