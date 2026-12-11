import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import "./App.css";
import { commitDetails, launchPath, openRepo, pickRepoFolder, workingStatus } from "./api";
import { CommitGraph } from "./components/CommitGraph";
import { DetailsPanel } from "./components/DetailsPanel";
import { DiffView } from "./components/DiffView";
import { Sidebar } from "./components/Sidebar";
import { EMPTY_DRAFT, StagingPanel, withoutAmend, type CommitDraft } from "./components/StagingPanel";
import { forgetRepo, recentRepos, rememberRepo } from "./lib/recent";
import { changeCount } from "./lib/status";
import type { CommitDetails, DiffTarget, RepoSnapshot, WorkingStatus } from "./types";

const COMING_SOON = ["Undo", "Redo", "Pull", "Push", "Branch", "Stash"];



function App() {
  const [repo, setRepo] = useState<RepoSnapshot | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [recent, setRecent] = useState<string[]>(recentRepos);

  // Selected commit index (-1 for none), or the WIP row when `wipSelected`.
  const [selected, setSelected] = useState(-1);
  const [wipSelected, setWipSelected] = useState(false);
  // Commit index to scroll to; -1 means the WIP row.
  const [scrollRequest, setScrollRequest] = useState<{ index: number; nonce: number } | null>(null);
  const [status, setStatus] = useState<WorkingStatus | null>(null);
  const [diffTarget, setDiffTarget] = useState<DiffTarget | null>(null);
  const [draft, setDraft] = useState<CommitDraft>(EMPTY_DRAFT);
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

      const snapStatus = await workingStatus(snap.path).catch(() => null);
      if (seq !== loadSeq.current) return;

      if (prev?.path !== snap.path) {
        setDraft(EMPTY_DRAFT);
      } else if (prev.headId !== snap.headId) {
        // An amend draft was made for the old HEAD and may hold its message.
        setDraft((d) => (d.amend ? withoutAmend(d) : d));
      }
      setRecent(rememberRepo(snap.path));
      setRepo(snap);
      setStatus(snapStatus);
      setSelected(next);
      setWipSelected(false);
      setDiffTarget(null);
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

  // Re-read working tree status. Cheap, so it runs after every staging
  // action and whenever the window regains focus. If HEAD moved meanwhile
  // (a commit or checkout made outside the app), reload everything so the
  // branch, graph and amend target are current.
  const refreshStatus = useCallback(async () => {
    const path = repoRef.current?.path;
    if (!path) return;
    try {
      const s = await workingStatus(path);
      const current = repoRef.current;
      if (current?.path !== path) return;
      if (s.headId !== current.headId || s.headBranch !== current.headBranch) {
        await load(path, true);
      } else {
        setStatus(s);
      }
    } catch (e) {
      setError(String(e));
    }
  }, [load]);

  useEffect(() => {
    const onFocus = () => void refreshStatus();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refreshStatus]);

  const dirty = changeCount(status) > 0;
  // Once everything is committed or discarded, the WIP row goes away.
  useEffect(() => {
    if (!dirty && wipSelected) {
      setWipSelected(false);
      setDiffTarget((t) => (t?.kind === "working" ? null : t));
    }
  }, [dirty, wipSelected]);

  // Fetch details for the selected commit, ignoring responses that arrive
  // after the selection has moved on.
  const selectedId = repo && !wipSelected && selected >= 0 ? repo.commits[selected]?.id : undefined;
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
      setWipSelected(false);
      setDiffTarget(null);
      setScrollRequest({ index: row, nonce: Date.now() });
    },
    [rowById],
  );

  const offset = dirty ? 1 : 0;
  const displaySelected = wipSelected ? 0 : selected >= 0 ? selected + offset : -1;

  function selectDisplayRow(row: number) {
    const toWip = offset === 1 && row === 0;
    const commitIndex = row - offset;
    if (toWip === wipSelected && (toWip || commitIndex === selected)) return;
    setWipSelected(toWip);
    if (!toWip) setSelected(commitIndex);
    setDiffTarget(null);
  }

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
            {diffTarget ? (
              <DiffView
                repoPath={repo.path}
                target={diffTarget}
                onClose={() => setDiffTarget(null)}
                onChanged={refreshStatus}
              />
            ) : repo.commits.length === 0 && !dirty ? (
              <p className="empty muted">This repository has no commits yet.</p>
            ) : (
              <CommitGraph
                repo={repo}
                wip={dirty ? { fileCount: changeCount(status) } : null}
                selected={displaySelected}
                onSelect={selectDisplayRow}
                scrollRequest={scrollRequest && { index: scrollRequest.index + offset, nonce: scrollRequest.nonce }}
              />
            )}
          </main>
          {wipSelected && status ? (
            <StagingPanel
              repoPath={repo.path}
              headId={repo.headId}
              headBranch={repo.headBranch}
              status={status}
              openFile={diffTarget}
              onOpenFile={setDiffTarget}
              onChanged={refreshStatus}
              onCommitted={() => void load(repo.path)}
              draft={draft}
              onDraftChange={setDraft}
            />
          ) : (
            <DetailsPanel
              details={details}
              loading={detailsLoading}
              error={detailsError}
              onJump={jumpTo}
              openPath={diffTarget?.kind === "commit" ? diffTarget.file : null}
              onOpenFile={(f) =>
                selectedId && setDiffTarget({ kind: "commit", id: selectedId, file: f.path, oldFile: f.oldPath })
              }
            />
          )}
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
