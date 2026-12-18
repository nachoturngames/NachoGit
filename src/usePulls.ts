import { useCallback, useEffect, useState } from "react";
import { issues as listIssues, logError, pullRequests } from "./api";
import { useAccountChanges } from "./lib/account";
import type { Issues, PullRequests, RepoSnapshot } from "./types";

const SECOND = 1000;
/** How often to ask again while the tab is showing. */
const EVERY = 120 * SECOND;
/** Coming back to the window asks again if the last time was longer ago than this. */
const STALE = 15 * SECOND;

// Looked up when asked, not before, so a test can leave out what it doesn't use.
const askPulls = (path: string) => pullRequests(path);
const askIssues = (path: string) => listIssues(path);

/** A list a forge gives, and when to ask for it again if it couldn't all be read. */
interface ForgeList {
  list: unknown[];
  retryIn: number | null;
}

/**
 * What `ask` says about the repository on its forge; null until that's known.
 * It only asks while its tab is the one showing.
 */
function useForgeList<T extends ForgeList>(
  repo: RepoSnapshot | null,
  active: boolean,
  ask: (path: string) => Promise<T>,
  what: string,
): { known: T | null; refresh: () => void } {
  const path = repo?.path ?? null;
  const account = useAccountChanges();
  // Another remote or account may have other answers, so those from before don't count.
  const key = JSON.stringify([path, repo?.remotes ?? [], account]);
  const [known, setKnown] = useState<{ key: string; value: T } | null>(null);
  const [asks, setAsks] = useState(0);
  const refs = repo?.refs;

  useEffect(() => {
    if (!active || path === null) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let asked = 0;
    let latest = 0;
    // The time to ask again came while the window was hidden.
    let due = false;

    async function run(path: string) {
      clearTimeout(timer);
      due = false;
      asked = Date.now();
      // One that took so long that another was asked meanwhile has older news.
      const request = ++latest;
      const over = () => stopped || request !== latest;
      let wait = EVERY;
      try {
        const value = await ask(path);
        if (over()) return;
        // Better the list from before than none, while the forge can't be reached.
        const missing = value.retryIn !== null && value.list.length === 0;
        setKnown((before) => (missing && before?.key === key ? before : { key, value }));
        if (value.retryIn !== null) wait = Math.max(value.retryIn, 1) * SECOND;
      } catch (e) {
        logError(`Couldn't list the ${what}: ${e}`);
      }
      if (over()) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (document.hidden) due = true;
        else void run(path);
      }, wait);
    }

    const back = () => {
      if (!document.hidden && (due || Date.now() - asked > STALE)) void run(path);
    };
    void run(path);
    window.addEventListener("focus", back);
    document.addEventListener("visibilitychange", back);
    return () => {
      stopped = true;
      clearTimeout(timer);
      window.removeEventListener("focus", back);
      document.removeEventListener("visibilitychange", back);
    };
    // A push or a fetch that moved a branch may have changed them too.
  }, [active, path, key, refs, asks, ask, what]);

  const refresh = useCallback(() => setAsks((n) => n + 1), []);
  return { known: known?.key === key ? known.value : null, refresh };
}

/** The repository's open pull requests; null until they're known. It only asks while its tab is the one showing. */
export function usePulls(
  repo: RepoSnapshot | null,
  active: boolean,
): { pulls: PullRequests | null; refresh: () => void } {
  const { known, refresh } = useForgeList(repo, active, askPulls, "pull requests");
  return { pulls: known, refresh };
}

/** The repository's open issues; null until they're known. It only asks while its tab is the one showing. */
export function useIssues(repo: RepoSnapshot | null, active: boolean): { issues: Issues | null; refresh: () => void } {
  const { known, refresh } = useForgeList(repo, active, askIssues, "issues");
  return { issues: known, refresh };
}
