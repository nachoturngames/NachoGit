import { useEffect, useMemo, useRef } from "react";
import { ciJobs, ciStates } from "./api";
import { useAccountChanges } from "./lib/account";
import { CiFeed } from "./lib/ci";
import type { RepoSnapshot } from "./types";

/**
 * How CI went on the repository's commits, for the marks that show it; null
 * without a repository. It only asks while its tab is the one showing.
 */
export function useCi(repo: RepoSnapshot | null, active: boolean, rowById: Map<string, number>): CiFeed | null {
  const path = repo?.path ?? null;
  // Another remote or account may have other answers, so those from before don't count.
  const account = useAccountChanges();
  const remotes = JSON.stringify(repo?.remotes ?? []);
  const commitTime = (id: string) => repo?.commits[rowById.get(id) ?? -1]?.time;
  const commitTimeRef = useRef(commitTime);
  commitTimeRef.current = commitTime;

  const feed = useMemo(
    () =>
      path === null
        ? null
        : new CiFeed({
            states: (ids) => ciStates(path, ids),
            jobs: (id) => ciJobs(path, id),
            commitTime: (id) => commitTimeRef.current(id),
          }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [path, remotes, account],
  );

  useEffect(() => {
    if (!feed || !active) return;
    const update = () => feed.run(!document.hidden);
    const onFocus = () => feed.lookAgain();
    update();
    document.addEventListener("visibilitychange", update);
    window.addEventListener("focus", onFocus);
    return () => {
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("focus", onFocus);
      feed.run(false);
    };
  }, [feed, active]);

  const refs = repo?.refs;
  useEffect(() => feed?.recheck(), [feed, refs]);

  return feed;
}
