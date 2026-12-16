import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { searchCommits } from "./api";
import { findCommits, mergeMatches } from "./lib/search";
import type { RepoSnapshot, SearchKind } from "./types";

/** How long typing has to pause before whole messages are searched. */
const MESSAGE_DELAY_MS = 200;

/** What git is searching for, or last did. */
export interface SearchRun {
  kind: SearchKind;
  path: string;
  query: string;
  state: "running" | "done" | "stopped" | "failed";
  error: string | null;
  ids: ReadonlySet<string>;
}

/**
 * Searches commits. Summaries, authors and ids are matched as you type from the
 * list in memory; git then adds the commits that match elsewhere in their
 * message. `searchCode` looks for commits that changed code with the query
 * in it instead, until the query changes or `searchMessages` is called.
 */
export function useCommitSearch(repo: RepoSnapshot | null, rowById: Map<string, number>) {
  const [query, setQueryState] = useState("");
  const [run, setRun] = useState<SearchRun | null>(null);
  /** Stops the search running, and gives what it found so far. */
  const stopRef = useRef<(() => ReadonlySet<string>) | null>(null);
  const path = repo?.path ?? null;
  const commits = repo?.commits;
  const text = query.trim();

  /** Starts a search in place of the one running, keeping what `keep` found until it finds something. */
  const start = useCallback((path: string, query: string, kind: SearchKind, keep?: ReadonlySet<string>) => {
    stopRef.current?.();
    let current = true;
    const ids = new Set<string>();
    let frame = 0;
    const update = (change: Partial<SearchRun>) => {
      if (current) setRun((r) => r && { ...r, ...change });
    };
    setRun({ kind, path, query, state: "running", error: null, ids: keep ?? ids });
    const { done, cancel } = searchCommits(path, query, kind, (found) => {
      for (const id of found) ids.add(id);
      // Many can come at once; show them together.
      frame ||= window.setTimeout(() => {
        frame = 0;
        update({ ids: new Set(ids) });
      }, 100);
    });
    let running = true;
    done
      .then(
        () => update({ state: "done", ids: new Set(ids) }),
        (e) => update({ state: "failed", error: String(e) }),
      )
      .finally(() => (running = false));
    stopRef.current = () => {
      current = false;
      if (running) cancel();
      return ids;
    };
  }, []);

  const runRef = useRef(run);
  runRef.current = run;

  // Whole messages, once typing pauses, and again when the commits change.
  const wantsCode = run?.kind === "code" && run.path === path && run.query === text;
  useEffect(() => {
    if (!path || !commits || !text || wantsCode) return;
    const timer = setTimeout(() => {
      const last = runRef.current;
      const same = last?.kind === "message" && last.path === path && last.query === text;
      start(path, text, "message", same ? last.ids : undefined);
    }, MESSAGE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [path, commits, text, wantsCode, start]);

  const drop = useCallback(() => {
    stopRef.current?.();
    stopRef.current = null;
    setRun(null);
  }, []);

  const setQuery = useCallback(
    (next: string) => {
      setQueryState(next);
      if (runRef.current && runRef.current.query !== next.trim()) drop();
    },
    [drop],
  );

  // Another repository starts afresh, and a closed tab leaves nothing running.
  useEffect(() => {
    setQuery("");
    return () => void stopRef.current?.();
  }, [path, setQuery]);

  const searchCode = useCallback(
    (what: string) => {
      if (!path || !what.trim()) return;
      setQueryState(what);
      start(path, what.trim(), "code");
    },
    [path, start],
  );

  /** Stops a code search where it is, keeping what it found. */
  const stop = useCallback(() => {
    const ids = stopRef.current?.();
    setRun((r) => r && { ...r, state: "stopped", ids: ids ?? r.ids });
  }, []);

  const inMemory = useMemo(() => (commits && !wantsCode ? findCommits(commits, text) : []), [commits, text, wantsCode]);
  const ids = run && run.path === path && run.query === text ? run.ids : null;
  const matches = useMemo(() => (ids ? mergeMatches(inMemory, ids, rowById) : inMemory), [inMemory, ids, rowById]);

  return { query, setQuery, matches, run, searchCode, searchMessages: drop, stop };
}
