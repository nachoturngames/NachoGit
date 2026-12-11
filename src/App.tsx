import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import "./App.css";
import { commitDetails, launchPath, openRepo, pickRepoFolder } from "./api";
import { CommitGraph } from "./components/CommitGraph";
import { DetailsPanel } from "./components/DetailsPanel";
import { Sidebar } from "./components/Sidebar";
import { forgetRepo, recentRepos, rememberRepo } from "./lib/recent";
import type { CommitDetails, RepoSnapshot } from "./types";

const COMING_SOON = ["Undo", "Redo", "Pull", "Push", "Branch", "Stash"];

function App() {
  const [repo, setRepo] = useState<RepoSnapshot | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [recent, setRecent] = useState<string[]>(recentRepos);

  const [selected, setSelected] = useState(-1);
  const [scrollRequest, setScrollRequest] = useState<{ index: number; nonce: number } | null>(null);
  const [details, setDetails] = useState<CommitDetails | null>(null);
  const [detailsLoading, setDetailsLoading] = useState(false);
  const [detailsError, setDetailsError] = useState<string | null>(null);

  const rowById = useMemo(() => {
    const map = new Map<string, number>();
    repo?.commits.forEach((c, i) => map.set(c.id, i));
    return map;
  }, [repo]);

  // Read inside `load` without making it depend on the current repo and selection.
  const repoRef = useRef(repo);
  repoRef.current = repo;
  const selectedRef = useRef(selected);
  selectedRef.current = selected;

  // Only the newest `load` may apply its result, so a slow open can't replace
  // a repository chosen after it.
  const loadSeq = useRef(0);

  const load = useCallback(async (path: string, keepSelection = false) => {
    const seq = ++loadSeq.current;
    setOpening(path);
    setError(null);
    try {
      const snap = await openRepo(path);
      if (seq !== loadSeq.current) return;
      const prev = repoRef.current;
      const keepId = keepSelection && prev ? prev.commits[selectedRef.current]?.id : undefined;
      const keep = keepId ? snap.commits.findIndex((c) => c.id === keepId) : -1;
      const headRow = snap.headId ? snap.commits.findIndex((c) => c.id === snap.headId) : -1;
      const next = keep >= 0 ? keep : headRow >= 0 ? headRow : snap.commits.length > 0 ? 0 : -1;

      setRecent(rememberRepo(snap.path));
      setRepo(snap);
      setSelected(next);
      if (next >= 0) setScrollRequest({ index: next, nonce: Date.now() });
    } catch (e) {
      if (seq === loadSeq.current) setError(String(e));
    } finally {
      if (seq === loadSeq.current) setOpening(null);
    }
  }, []);

  // On launch, open the repository given on the command line, or else the
  // last one used. Runs once, even under StrictMode.
  const launched = useRef(false);
  useEffect(() => {
    if (launched.current) return;
    launched.current = true;
    void launchPath()
      .catch(() => null)
      .then((path) => {
        const target = path ?? recentRepos()[0];
        if (target) void load(target);
      });
  }, [load]);

  // Another repository's details would show stale parents until the fetch lands.
  const repoPath = repo?.path;
  useEffect(() => setDetails(null), [repoPath]);

  // Fetch details for the selected commit, ignoring responses that arrive
  // after the selection has moved on.
  const selectedId = repo && selected >= 0 ? repo.commits[selected]?.id : undefined;
  useEffect(() => {
    if (!repo || !selectedId) {
      setDetails(null);
      setDetailsLoading(false);
      setDetailsError(null);
      return;
    }
    let current = true;
    setDetailsLoading(true);
    setDetailsError(null);
    const timer = setTimeout(() => {
      commitDetails(repo.path, selectedId)
        .then((d) => current && setDetails(d))
        .catch((e) => current && setDetailsError(String(e)))
        .finally(() => current && setDetailsLoading(false));
    }, 60); // Holding an arrow key shouldn't fire a request per row.
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [repo, selectedId]);

  const jumpTo = useCallback(
    (commitId: string) => {
      const row = rowById.get(commitId);
      if (row === undefined) return;
      setSelected(row);
      setScrollRequest({ index: row, nonce: Date.now() });
    },
    [rowById],
  );

  async function chooseRepo() {
    const path = await pickRepoFolder();
    if (path) await load(path);
  }

  return (
    <div className={`shell${repo ? "" : " no-repo"}`}>
      <header className="toolbar">
        <span className="brand">NachoGit</span>
        {repo && (
          <div className="repo-label" title={repo.path}>
            <span className="repo-name">{repo.name}</span>
            <span className="muted">{repo.headBranch ? `⎇ ${repo.headBranch}` : "detached HEAD"}</span>
          </div>
        )}
        <nav className="actions">
          <button onClick={chooseRepo} disabled={opening !== null}>
            Open
          </button>
          {repo && (
            <button onClick={() => load(repo.path, true)} disabled={opening !== null} title="Reload the repository">
              Refresh
            </button>
          )}
          <span className="divider" />
          {COMING_SOON.map((a) => (
            <button key={a} disabled title="Coming soon">
              {a}
            </button>
          ))}
        </nav>
      </header>

      {error && (
        <div className="error-banner" role="alert">
          {error}
          <button className="link" onClick={() => setError(null)}>
            Dismiss
          </button>
        </div>
      )}

      {repo ? (
        <>
          <Sidebar repo={repo} onJump={jumpTo} />
          <main className="graph">
            {repo.commits.length === 0 ? (
              <p className="empty muted">This repository has no commits yet.</p>
            ) : (
              <CommitGraph repo={repo} selected={selected} onSelect={setSelected} scrollRequest={scrollRequest} />
            )}
          </main>
          <DetailsPanel details={details} loading={detailsLoading} error={detailsError} onJump={jumpTo} />
        </>
      ) : (
        <main className="welcome">
          <h1>
            Nacho <span className="brand">average</span> Git client.
          </h1>
          <button className="primary" onClick={chooseRepo} disabled={opening !== null}>
            Open a repository
          </button>
          {recent.length > 0 && (
            <div className="recent">
              <h2>Recent</h2>
              <ul>
                {recent.map((p) => (
                  <li key={p}>
                    <button className="recent-open" onClick={() => load(p)} disabled={opening !== null}>
                      <span className="recent-name">{p.split(/[\\/]/).pop()}</span>
                      <span className="muted">{p}</span>
                    </button>
                    <button className="link" onClick={() => setRecent(forgetRepo(p))} title="Remove from list">
                      ✕
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </main>
      )}

      {opening && (
        <div className="loading-overlay">
          <div className="loading-card">Opening {opening.split(/[\\/]/).pop()}…</div>
        </div>
      )}
    </div>
  );
}

export default App;
