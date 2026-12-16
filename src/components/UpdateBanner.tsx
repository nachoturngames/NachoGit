import { useEffect, useState } from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { busyTerminals } from "../api";

type State =
  | { phase: "idle" }
  | { phase: "available"; update: Update }
  | { phase: "installing"; update: Update; percent: number | null }
  | { phase: "failed"; update: Update; message: string };

/**
 * Checks GitHub Releases for a newer NachoGit once at startup and offers to
 * install it. Development builds don't check: they have no signed release to
 * compare against.
 */
export function UpdateBanner({ hidden = false }: { hidden?: boolean }) {
  const [state, setState] = useState<State>({ phase: "idle" });
  const [dismissed, setDismissed] = useState(false);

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
    // Restarting ends what runs in terminals, as quitting does.
    const running = await busyTerminals().catch(() => []);
    if (running.length > 0) {
      const names = running.map((t) => t.name).join(", ");
      const go = await ask(`Still running: ${names}. Restarting NachoGit stops what's running in its terminals.`, {
        title: "Install and restart?",
        kind: "warning",
        okLabel: "Stop and Restart",
        cancelLabel: "Cancel",
      });
      if (!go) return;
    }
    let total = 0;
    let done = 0;
    setState({ phase: "installing", update, percent: null });
    try {
      await update.downloadAndInstall((event) => {
        if (event.event === "Started") total = event.data.contentLength ?? 0;
        if (event.event === "Progress") {
          done += event.data.chunkLength;
          setState({ phase: "installing", update, percent: total > 0 ? Math.round((done / total) * 100) : null });
        }
      });
      await relaunch();
    } catch (e) {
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
