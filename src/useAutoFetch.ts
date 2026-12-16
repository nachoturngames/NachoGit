import { useCallback, useEffect, useRef, useState } from "react";
import { fetchInBackground } from "./api";
import { fetchDue, useAutoFetchMinutes } from "./lib/autoFetch";

/** How often to look whether a fetch is due. */
const CHECK_EVERY = 5_000;

interface Options {
  /** The repository on screen; null when there's none. */
  path: string | null;
  /** Whether its tab is the one showing. Only that one fetches. */
  active: boolean;
  /** Whether a git operation the user started is running, read live. */
  isBusy: () => boolean;
  /** The remotes were fetched; what they brought isn't on screen yet. */
  onFetched: () => void;
}

/**
 * Fetches the repository on screen every so often, so it shows what's on the
 * remotes without anyone clicking Fetch. It never asks for credentials and
 * never reports failures loudly: `problem` is for a quiet hint.
 */
export function useAutoFetch({ path, active, isBusy, onFetched }: Options) {
  const minutes = useAutoFetchMinutes();
  // When this session last fetched or pulled, whoever asked for it.
  const [lastFetch, setLastFetch] = useState<number | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const lastTry = useRef<number | null>(null);
  const failures = useRef(0);
  const running = useRef<{ stop: () => void; settled: Promise<void> } | null>(null);

  const pathRef = useRef(path);
  pathRef.current = path;
  const isBusyRef = useRef(isBusy);
  isBusyRef.current = isBusy;
  const onFetchedRef = useRef(onFetched);
  onFetchedRef.current = onFetched;

  /** Notes that the user's own fetch or pull worked. */
  const markFetched = useCallback(() => {
    lastTry.current = Date.now();
    failures.current = 0;
    setLastFetch(Date.now());
    setProblem(null);
  }, []);

  /** Stops a background fetch, so it can't get in the way of something the user asked for. */
  const stop = useCallback(async () => {
    running.current?.stop();
    await running.current?.settled;
  }, []);

  useEffect(() => {
    lastTry.current = null;
    failures.current = 0;
    setLastFetch(null);
    setProblem(null);
  }, [path]);

  useEffect(() => {
    if (!active || path === null || minutes === 0) return;

    const run = () => {
      const before = lastTry.current;
      lastTry.current = Date.now();
      const fetch = fetchInBackground(path);
      let stopped = false;
      const settled = fetch.done.then(
        () => {
          running.current = null;
          // Even if it was stopped: that came too late, and this is what it brought.
          if (pathRef.current !== path) return;
          markFetched();
          onFetchedRef.current();
        },
        (e) => {
          running.current = null;
          if (stopped) {
            // Not a failure: try again once the way is clear.
            if (pathRef.current === path) lastTry.current = before;
            return;
          }
          // Wait from now, not from the start of a try that took minutes to fail.
          lastTry.current = Date.now();
          failures.current += 1;
          setProblem(String(e));
        },
      );
      running.current = {
        settled,
        stop: () => {
          stopped = true;
          fetch.cancel();
        },
      };
    };

    const check = (returning: boolean) => {
      if (running.current || document.hidden || isBusyRef.current()) return;
      const since = lastTry.current === null ? null : Date.now() - lastTry.current;
      if (fetchDue(since, minutes, failures.current, returning)) run();
    };

    check(true);
    const timer = window.setInterval(() => check(false), CHECK_EVERY);
    const onFocus = () => check(true);
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      running.current?.stop();
    };
  }, [path, active, minutes, markFetched]);

  return { lastFetch, problem, markFetched, stop };
}
