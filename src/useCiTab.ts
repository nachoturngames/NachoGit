import { useEffect, useSyncExternalStore } from "react";
import { useSignInHidden } from "./lib/account";
import { ran, type CiFeed, type CiRan } from "./lib/ci";

/** How CI went on a commit, null if it didn't run or that isn't known, and how many jobs failed. */
export interface CiTab {
  state: CiRan | null;
  failed: number;
}

const never = () => () => {};

/**
 * Keeps a commit's jobs up to date, and says what to put on the tab that lists them; null if there's no point in
 * one, as there's nowhere CI could have run.
 */
export function useCiTab(ci: CiFeed | null | undefined, id: string): CiTab | null {
  const subscribe = ci?.subscribe ?? never;
  const state = useSyncExternalStore(subscribe, () => ci?.state(id));
  const jobs = useSyncExternalStore(subscribe, () => ci?.jobs(id))?.jobs;
  const access = useSyncExternalStore(subscribe, () => ci?.access());
  const wantsSignIn = useSyncExternalStore(subscribe, () => ci?.wantsSignIn());
  const signInHidden = useSignInHidden();
  useEffect(() => ci?.openJobs(id), [ci, id]);

  if (!ci) return null;
  if (ran(state)) return { state, failed: jobs?.filter((j) => j.state === "failed").length ?? 0 };
  if (access === "none" && (!wantsSignIn || signInHidden)) return null;
  return { state: null, failed: 0 };
}
