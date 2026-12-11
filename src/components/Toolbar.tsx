import type { PullMode, RepoSnapshot, WorkingStatus } from "../types";
import type { MenuSpec } from "./ContextMenu";

export const PULL_MODES: { mode: PullMode; label: string }[] = [
  { mode: "default", label: "Pull (follow git config)" },
  { mode: "merge", label: "Pull (fast-forward if possible)" },
  { mode: "ff-only", label: "Pull (fast-forward only)" },
  { mode: "rebase", label: "Pull (rebase)" },
];

const LATER = ["Undo", "Redo", "Stash"];

interface Props {
  repo: RepoSnapshot | null;
  status: WorkingStatus | null;
  /** Label of the git operation in progress, e.g. "Pushing…". */
  busy: string | null;
  opening: boolean;
  pullMode: PullMode;
  onOpen: () => void;
  onRefresh: () => void;
  onPull: (mode: PullMode) => void;
  onPullModeChange: (mode: PullMode) => void;
  onFetch: () => void;
  onPush: () => void;
  onBranch: () => void;
  onMenu: (menu: MenuSpec) => void;
}

export function Toolbar(props: Props) {
  const { repo, status, busy } = props;
  // Status is fresher than the snapshot: it's re-read on focus.
  const branch = status ? status.headBranch : (repo?.headBranch ?? null);
  const upstream = status?.upstream ?? null;
  const ahead = status?.ahead ?? 0;
  const behind = status?.behind ?? 0;
  const idle = repo !== null && busy === null && !props.opening;

  const pullTitle = !branch
    ? "Check out a branch to pull"
    : !upstream
      ? `${branch} has no upstream branch to pull from`
      : `${PULL_MODES.find((m) => m.mode === props.pullMode)?.label} from ${upstream}`;
  const pushTitle = !branch
    ? "Check out a branch to push"
    : upstream
      ? `Push ${branch} to ${upstream}`
      : `Push ${branch} and start tracking it on the remote`;

  function openPullMenu(e: React.MouseEvent) {
    const rect = e.currentTarget.getBoundingClientRect();
    props.onMenu({
      x: rect.left,
      y: rect.bottom + 4,
      items: [
        { label: "Fetch all remotes", onSelect: props.onFetch },
        "separator",
        ...PULL_MODES.map(({ mode, label }) => ({
          label: `${mode === props.pullMode ? "✓ " : " "}${label}`,
          disabled: !branch || !upstream,
          onSelect: () => {
            props.onPullModeChange(mode);
            props.onPull(mode);
          },
        })),
      ],
    });
  }

  return (
    <header className="toolbar">
      <span className="brand">NachoGit</span>
      {repo && (
        <div className="repo-label" title={repo.path}>
          <span className="repo-name">{repo.name}</span>
          <span className="muted">{branch ? `⎇ ${branch}` : "detached HEAD"}</span>
        </div>
      )}
      {busy && (
        <span className="busy" role="status">
          <span className="spinner" aria-hidden />
          {busy}
        </span>
      )}
      <nav className="actions">
        <button onClick={props.onOpen} disabled={props.opening}>
          Open
        </button>
        {repo && (
          <button onClick={props.onRefresh} disabled={!idle} title="Reload the repository">
            Refresh
          </button>
        )}
        <span className="divider" />
        {LATER.map((a) => (
          <button key={a} disabled title="Coming soon">
            {a}
          </button>
        ))}
        <span className="split">
          <button
            onClick={() => props.onPull(props.pullMode)}
            disabled={!idle || !branch || !upstream}
            title={pullTitle}
          >
            Pull{behind > 0 && <span className="count-badge">↓{behind}</span>}
          </button>
          <button className="caret" onClick={openPullMenu} disabled={!idle} title="Fetch, or pull another way">
            ▾
          </button>
        </span>
        <button onClick={props.onPush} disabled={!idle || !branch} title={pushTitle}>
          Push{ahead > 0 && <span className="count-badge">↑{ahead}</span>}
        </button>
        <button
          onClick={props.onBranch}
          disabled={!idle || !repo || repo.commits.length === 0}
          title="Create a branch at the selected commit"
        >
          Branch
        </button>
      </nav>
    </header>
  );
}
