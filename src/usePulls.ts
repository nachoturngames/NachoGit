import { useCallback, useEffect, useState } from "react";
import { logError, pullRequests } from "./api";
import { useAccountChanges } from "./lib/account";
import type { PullRequests, RepoSnapshot } from "./types";

const SECOND = 1000;
/** How often to ask again while the tab is showing. */
const EVERY = 120 * SECOND;
/** Coming back to the window asks again if the last time was longer ago than this. */
const STALE = 15 * SECOND;

/** The repository's open pull requests; null until they're known. It only asks while its tab is the one showing. */
export function usePulls(
  repo: RepoSnapshot | null,
  active: boolean,
): { pulls: PullRequests | null; refresh: () => void } {
  const path = repo?.path ?? null;
  const account = useAccountChanges();
  // Another remote or account may have other answers, so those from before don't count.
  const key = JSON.stringify([path, repo?.remotes ?? [], account]);
  const [known, setKnown] = useState<{ key: string; pulls: PullRequests } | null>(null);
  const [asks, setAsks] = useState(0);
  const refs = repo?.refs;

  useEffect(() => {
    if (!active || path === null) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let asked = 0;
    let latest = 0;

    async function ask(path: string) {
      clearTimeout(timer);
      asked = Date.now();
      // One that took so long that another was asked meanwhile has older news.
      const request = ++latest;
      const over = () => stopped || request !== latest;
      let wait = EVERY;
      try {
        const pulls = await pullRequests(path);
        if (over()) return;
        // Better the list from before than none, while the forge can't be reached.
        const missing = pulls.retryIn !== null && pulls.list.length === 0;
        setKnown((before) => (missing && before?.key === key ? before : { key, pulls }));
        if (pulls.retryIn !== null) wait = Math.max(pulls.retryIn, 1) * SECOND;
      } catch (e) {
        logError(`Couldn't list the pull requests: ${e}`);
      }
      if (over()) return;
      clearTimeout(timer);
      timer = setTimeout(() => !document.hidden && void ask(path), wait);
    }

    const back = () => {
      if (!document.hidden && Date.now() - asked > STALE) void ask(path);
    };
    void ask(path);
    window.addEventListener("focus", back);
    document.addEventListener("visibilitychange", back);
    return () => {
      stopped = true;
      clearTimeout(timer);
      window.removeEventListener("focus", back);
      document.removeEventListener("visibilitychange", back);
    };
    // A push or a fetch that moved a branch may have changed them too.
  }, [active, path, key, refs, asks]);

  const refresh = useCallback(() => setAsks((n) => n + 1), []);
  return { pulls: known?.key === key ? known.pulls : null, refresh };
}
