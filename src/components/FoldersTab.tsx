import { useCallback, useEffect, useRef, useState } from "react";
import { fetchInBackground, pickParentFolder, pickRepoFolder, repoRoot, surveyFolders } from "../api";
import { arrange, eachOf, savedPlace, savePlace, toFetch, VERDICTS, type FoldersPlace } from "../lib/folders";
import { fullDate, relativeTime, shortId } from "../lib/format";
import { folderName } from "../lib/worktree";
import type { Folder, FolderSurvey, FolderVerdict } from "../types";
import { useMenuCommands } from "../useMenuCommands";
import { Icon } from "./Icon";

interface Props {
  /** Whether this is the tab on screen. */
  active: boolean;
  /** Opens a repository in a tab of its own. */
  onOpen: (path: string) => void;
  /** Opens a tab that asks what repository to create or clone. */
  onAsk: (about: "create" | "clone") => void;
}

/** How many repositories to fetch at once. */
const FETCHES = 4;
/** How long to wait for more typing before looking again, in ms. */
const TYPING = 300;

/** Every repository and worktree in a folder: what each has going on, and whether deleting it would lose anything. */
export function FoldersTab({ active, onOpen, onAsk }: Props) {
  const [place, setPlace] = useState<FoldersPlace>(savedPlace);
  const [typed, setTyped] = useState(place.filter);
  const [survey, setSurvey] = useState<FolderSurvey | null>(null);
  const [looking, setLooking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fetching, setFetching] = useState<{ done: number; total: number } | null>(null);
  const [failures, setFailures] = useState<{ parent: string | null; list: { name: string; why: string }[] } | null>(
    null,
  );
  // Another folder may have been picked while those of the last one were fetched.
  const unfetched = failures?.parent === place.parent ? failures.list : [];

  const change = useCallback((next: FoldersPlace) => {
    setPlace(next);
    savePlace(next);
  }, []);

  // Only the newest look may show what it found.
  const seq = useRef(0);
  const look = useCallback(async ({ parent, filter }: FoldersPlace) => {
    if (parent === null) return;
    const mine = ++seq.current;
    setLooking(true);
    try {
      const found = await surveyFolders(parent, filter);
      if (mine !== seq.current) return;
      setSurvey(found);
      setError(null);
    } catch (e) {
      if (mine !== seq.current) return;
      // What was found before may no longer be so.
      setSurvey(null);
      setError(String(e));
    } finally {
      if (mine === seq.current) setLooking(false);
    }
  }, []);

  // Again each time the tab is shown: much can happen in a terminal meanwhile.
  useEffect(() => {
    if (active) void look(place);
  }, [active, place, look]);

  useEffect(() => {
    if (typed === place.filter) return;
    const timer = window.setTimeout(() => change({ ...place, filter: typed }), TYPING);
    return () => window.clearTimeout(timer);
  }, [typed, place, change]);

  async function choose() {
    const parent = await pickParentFolder();
    if (!parent) return;
    setSurvey(null);
    change({ parent, filter: typed });
  }

  // Closing the tab stops the fetches going on, and those still to come.
  const running = useRef(new Set<() => void>());
  const closed = useRef(false);
  useEffect(() => {
    const cancels = running.current;
    closed.current = false;
    return () => {
      closed.current = true;
      cancels.forEach((cancel) => cancel());
    };
  }, []);

  async function fetchAll() {
    const paths = toFetch(survey?.folders ?? []);
    const { parent } = place;
    const failed: { name: string; why: string }[] = [];
    setFailures(null);
    setFetching({ done: 0, total: paths.length });
    await eachOf(paths, FETCHES, async (path) => {
      if (closed.current) return;
      const { done, cancel } = fetchInBackground(path);
      running.current.add(cancel);
      try {
        await done;
      } catch (e) {
        failed.push({ name: folderName(path), why: String(e) });
      } finally {
        running.current.delete(cancel);
      }
      setFetching((f) => f && { ...f, done: f.done + 1 });
    });
    if (closed.current) return;
    setFetching(null);
    setFailures({ parent, list: failed });
    await look(latest.current);
  }
  // As it is once a fetch that began earlier is over.
  const latest = useRef(place);
  latest.current = place;

  async function openPicked() {
    const path = await pickRepoFolder();
    // Tabs hold repository roots, so a subfolder finds its repository's tab.
    if (path) onOpen(await repoRoot(path).catch(() => path));
  }

  useMenuCommands(active, {
    "new-repository": () => onAsk("create"),
    "open-repository": () => void openPicked(),
    "clone-repository": () => onAsk("clone"),
  });

  const { rows, plain } = arrange(survey?.folders ?? []);
  const totals = (Object.keys(VERDICTS) as FolderVerdict[]).map((verdict) => ({
    verdict,
    count: rows.filter((r) => r.folder.verdict === verdict).length,
  }));

  if (place.parent === null)
    return (
      <main className="folders folders-empty" hidden={!active}>
        <h1>See all your repositories in one place</h1>
        <p className="muted">
          Pick the folder you keep them in. NachoGit shows what each has going on, and which are safe to delete.
        </p>
        <button className="primary" onClick={() => void choose()}>
          Choose a folder
        </button>
      </main>
    );

  return (
    <main className="folders" hidden={!active} aria-busy={looking}>
      <header className="folders-head">
        <button className="header-btn folders-parent" title="Look in another folder" onClick={() => void choose()}>
          <Icon name="folder" size={14} />
          <span>{survey?.parent ?? place.parent}</span>
        </button>
        <input
          className="folders-filter"
          type="search"
          value={typed}
          placeholder="Filter names, such as app*"
          aria-label="Filter folders by name"
          spellCheck={false}
          onChange={(e) => setTyped(e.target.value)}
        />
        <span className="folders-totals" role="status">
          {looking && !survey
            ? "Looking…"
            : rows.length > 0 &&
              totals.map(({ verdict, count }) => (
                <span key={verdict} className={`verdict ${verdict}`}>
                  {count} {VERDICTS[verdict].toLowerCase()}
                </span>
              ))}
        </span>
        <button className="header-btn" disabled={looking || fetching !== null} onClick={() => void look(place)}>
          Refresh
        </button>
        <button
          className="header-btn"
          disabled={fetching !== null || rows.length === 0}
          title="Fetches every repository here, to see what has been pushed, merged or deleted since"
          onClick={() => void fetchAll()}
        >
          {fetching ? `Fetching ${fetching.done} of ${fetching.total}…` : "Fetch all"}
        </button>
      </header>
      {error && (
        <p className="folders-note error" role="alert">
          {error}
        </p>
      )}
      {unfetched.length > 0 && (
        <p className="folders-note error" role="alert">
          Couldn't fetch{" "}
          {unfetched.map(({ name, why }, i) => (
            <span key={i} title={why}>
              {i > 0 && ", "}
              {name}
            </span>
          ))}
          . What's shown for {unfetched.length === 1 ? "it" : "them"} may be out of date.
        </p>
      )}
      <div className="folders-list">
        {rows.length > 0 && (
          <table>
            <thead>
              <tr>
                <th className="folders-name">Folder</th>
                <th className="folders-branch">Branch</th>
                <th className="number">Changes</th>
                <th className="number" title="Commits no remote has, as of the last fetch">
                  Unpushed
                </th>
                <th className="folders-when">Last activity</th>
                <th title="Pushed and merged are as of the last fetch">Status</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ folder, nested }) => (
                <Row key={folder.path} folder={folder} nested={nested} onOpen={onOpen} />
              ))}
            </tbody>
          </table>
        )}
        {survey && rows.length === 0 && (
          <p className="folders-note muted">
            {place.filter.trim()
              ? "No repositories with a name like that."
              : "There are no repositories in this folder."}
          </p>
        )}
        {plain.length > 0 && (
          <details className="folders-note muted">
            <summary>
              {plain.length === 1 ? "1 folder isn't a repository" : `${plain.length} folders aren't repositories`}
            </summary>
            {plain.map((f) => f.name).join(", ")}
          </details>
        )}
      </div>
    </main>
  );
}

function Row({ folder: f, nested, onOpen }: { folder: Folder; nested: boolean; onOpen: (path: string) => void }) {
  return (
    <tr>
      <td className={nested ? "nested" : undefined}>
        {f.kind === "broken" ? (
          <span title={f.path}>{f.name}</span>
        ) : (
          <button className="folders-open" title={`Open ${f.path}`} onClick={() => onOpen(f.path)}>
            {f.name}
          </button>
        )}
        {f.kind === "worktree" && !nested && f.main && (
          <span className="muted" title={f.main}>
            {" "}
            worktree of {folderName(f.main)}
          </span>
        )}
      </td>
      <td title={f.branch ?? undefined}>
        {f.branch ?? <span className="muted">{f.head ? `detached at ${shortId(f.head)}` : "—"}</span>}
      </td>
      <td className="number">{amount(f, f.changes)}</td>
      <td className="number">{amount(f, f.unpushed)}</td>
      <td className="muted" title={f.lastActivity === null ? undefined : fullDate(f.lastActivity)}>
        {f.lastActivity === null ? "—" : relativeTime(f.lastActivity)}
      </td>
      <td>
        <div className="folders-status" title={f.reasons.join("\n")}>
          <span className={`verdict ${f.verdict}`}>{VERDICTS[f.verdict]}</span>
          <span className="folders-why muted">{f.reasons[0]}</span>
          {f.reasons.length > 1 && <span className="muted">+{f.reasons.length - 1} more</span>}
        </div>
      </td>
    </tr>
  );
}

/** A count, quiet when it's zero, or a dash when it couldn't be read. */
function amount(folder: Folder, n: number) {
  if (folder.kind === "broken") return <span className="muted">—</span>;
  return n === 0 ? <span className="muted">0</span> : n;
}
