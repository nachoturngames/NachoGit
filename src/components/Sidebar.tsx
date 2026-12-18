import { useContext, useMemo, useRef, useState } from "react";
import type { CiFeed } from "../lib/ci";
import { laneColor } from "../lib/colors";
import { hideSignIn, useSignInHidden } from "../lib/account";
import { PULL_WORDS, pullNumber, pullsByRef } from "../lib/pulls";
import { branchesByRemote, withoutSecrets } from "../lib/remotes";
import { buildTree, folderKeys, type TreeNode } from "../lib/refTree";
import { ThemeContext } from "../lib/theme";
import { cantOpen, folderName, worktreeCheckout, worktreeWithBranch } from "../lib/worktree";
import { submoduleStatus, submoduleTitle } from "../lib/submodule";
import { issueTitle } from "../lib/issues";
import { relativeTime } from "../lib/format";
import type {
  AccountPage,
  FileLock,
  Issue,
  Issues,
  PullRequest,
  PullRequests,
  RefInfo,
  RemoteInfo,
  RepoSnapshot,
  StashInfo,
  SubmoduleInfo,
  WorktreeInfo,
} from "../types";
import { CiMark } from "./CiMark";
import { Icon } from "./Icon";
import { holder } from "../lockActions";

interface Props {
  repo: RepoSnapshot;
  /** The checked-out branch, which may be fresher than `repo.headBranch`. */
  headBranch: string | null;
  /** Commits the checked-out branch has that its upstream doesn't. */
  ahead: number;
  /** Selects the commit with this id in the graph. */
  onJump: (commitId: string) => void;
  /** Double-click: checks out a branch or tag. */
  onCheckout: (ref: RefInfo) => void;
  onRefMenu: (e: React.MouseEvent, ref: RefInfo) => void;
  /** Click or right-click on a stash: apply, pop or drop it. */
  onStashMenu: (e: React.MouseEvent, stash: StashInfo) => void;
  /** The + on the Local header. */
  onNewBranch?: () => void;
  /** The + on the Stashes header; undefined when there's nothing to stash. */
  onStash?: () => void;
  /** Right-click on a remote: rename it, change its URL or remove it. */
  onRemoteMenu?: (e: React.MouseEvent, remote: RemoteInfo) => void;
  /** The + on the Remote header. */
  onAddRemote?: () => void;
  /** A press on a branch or tag, which may become a drag onto another. */
  onRefDragStart?: (e: React.PointerEvent, ref: RefInfo) => void;
  /** Double-click on a worktree, or on a branch checked out in one: opens it in a tab. */
  onOpenWorktree?: (worktree: WorktreeInfo) => void;
  onWorktreeMenu?: (e: React.MouseEvent, worktree: WorktreeInfo) => void;
  /** The + on the Worktrees header; undefined shows it disabled. */
  onNewWorktree?: () => void;
  /** Click or right-click on a submodule: open, set up or update it. */
  onSubmoduleMenu?: (e: React.MouseEvent, submodule: SubmoduleInfo) => void;
  /** The + on the Submodules header; undefined shows it disabled. */
  onAddSubmodule?: () => void;
  /** The open pull requests; null or with no `kind` hides them. */
  pulls?: PullRequests | null;
  /** Click or right-click on a pull request: check it out or open it. */
  onPullMenu?: (e: React.MouseEvent, pull: PullRequest) => void;
  /** The + on the Pull requests header, and why it can't be used. */
  onNewPull?: () => void;
  noNewPull?: string;
  onSignIn?: (page: AccountPage) => void;
  /** Files locked with Git LFS; none hides them. */
  locks?: FileLock[];
  /** Click or right-click on a locked file: unlock it, or see its history. */
  onLockMenu?: (e: React.MouseEvent, lock: FileLock) => void;
  /** Marks each branch with how CI went on its newest commit. */
  ci?: CiFeed | null;
  /** The + on the Sparse checkout header: picks the folders to check out. */
  onSparse?: () => void;
  /** The open issues; null or with no `kind` hides them. */
  issues?: Issues | null;
  /** Click or right-click on an issue: start a branch for it, or open it. */
  onIssueMenu?: (e: React.MouseEvent, issue: Issue) => void;
}

export function Sidebar(props: Props) {
  const { repo, headBranch, ahead, onJump, onCheckout, onRefMenu, onStashMenu, onRefDragStart } = props;
  const [filter, setFilter] = useState("");
  const needle = filter.trim().toLowerCase();
  const matches = (s: string) => needle === "" || s.toLowerCase().includes(needle);

  const { local, remotes, tags } = useMemo(() => {
    const local: RefInfo[] = [];
    const tags: RefInfo[] = [];
    for (const r of repo.refs) {
      if (r.kind === "local") local.push(r);
      else if (r.kind === "tag") tags.push(r);
    }
    const byName = (a: RefInfo, b: RefInfo) => a.short.localeCompare(b.short, undefined, { numeric: true });
    local.sort(byName);
    tags.sort(byName).reverse(); // Newest-looking versions first (v2.0 before v1.9).
    const remotes = branchesByRemote(repo.refs, repo.remotes ?? []);
    for (const [, list] of remotes) list.sort(byName);
    return { local, remotes, tags };
  }, [repo.refs, repo.remotes]);

  // Each ref's dot takes the lane color of the commit it points at.
  const { theme } = useContext(ThemeContext);
  const colorById = useMemo(
    () => new Map(repo.commits.map((c) => [c.id, laneColor(c.color, theme)])),
    [repo.commits, theme],
  );
  const dot = (r: RefInfo) => colorById.get(r.target) ?? "var(--muted)";

  const pulls = props.pulls ?? null;
  const signInHidden = useSignInHidden();
  const offer = pulls?.kind == null && !signInHidden ? (pulls?.signIn ?? null) : null;
  const pullOf = useMemo(() => pullsByRef(repo.refs, pulls?.list ?? []), [repo.refs, pulls?.list]);
  const shownPulls = (pulls?.list ?? []).filter((p) =>
    [p.title, p.branch, p.author ?? "", pullNumber(p)].some(matches),
  );
  const severalProjects = new Set(shownPulls.map((p) => p.project)).size > 1;

  const shownLocal = local.filter((r) => matches(r.short));
  const shownTags = tags.filter((r) => matches(r.short));
  const shownStashes = repo.stashes.filter((s) => matches(s.message));
  const shownWorktrees = repo.worktrees.filter((w) => matches(w.path) || matches(w.branch ?? ""));
  const shownSubmodules = repo.submodules.filter((s) => matches(s.path));
  const shownRemotes = remotes
    .map(([name, refs]) => [name, refs.filter((r) => matches(r.short))] as const)
    .filter(([name, refs]) => refs.length > 0 || matches(name));
  const remoteCount = shownRemotes.reduce((n, [, refs]) => n + refs.length, 0);

  // Folders the user opened or closed; the rest follow `folderOpen`'s default.
  const [toggled, setToggled] = useState<Map<string, boolean>>(() => new Map());
  const headFolders = useMemo(() => folderKeys("local", headBranch), [headBranch]);
  const folderOpen = (key: string) => needle !== "" || (toggled.get(key) ?? headFolders.has(key));
  const toggleFolder = (key: string) => setToggled((m) => new Map(m).set(key, !folderOpen(key)));

  const branchItem = (r: RefInfo, label: string) => {
    const isHead = r.kind === "local" && r.short === headBranch;
    // Checked out in another worktree, so git won't check it out here too.
    const elsewhere = r.kind === "local" && !isHead ? worktreeWithBranch(repo.worktrees, r.short) : undefined;
    const pull = pullOf.get(r.name);
    const openElsewhere = elsewhere && props.onOpenWorktree && cantOpen(elsewhere) === null;
    return (
      <Item
        key={r.name}
        label={label}
        active={isHead}
        dot={dot(r)}
        meta={isHead && ahead > 0 ? `↑${ahead}` : elsewhere ? folderName(elsewhere.path) : undefined}
        mark={
          <>
            {pull && <PullBadge pull={pull} />}
            {props.ci && <CiMark ci={props.ci} id={r.target} scrolls />}
          </>
        }
        title={
          isHead
            ? `${r.short} (checked out)`
            : elsewhere
              ? `${r.short} · checked out in ${elsewhere.path}${openElsewhere ? " · double-click to open it" : ""}`
              : `${r.short} · double-click to check out`
        }
        onClick={() => onJump(r.target)}
        onDoubleClick={() => (elsewhere ? openElsewhere && props.onOpenWorktree?.(elsewhere) : onCheckout(r))}
        onContextMenu={(e) => onRefMenu(e, r)}
        dragRef={r.name}
        onPointerDown={onRefDragStart && ((e) => onRefDragStart(e, r))}
      />
    );
  };

  /** The tooltip and menu of a remote's header; none for branches left from a remote that's gone. */
  const remoteHead = (name: string) => {
    const remote = repo.remotes?.find((r) => r.name === name);
    if (!remote) return {};
    return {
      tooltip: remote.url ? withoutSecrets(remote.url) : "No URL",
      onContextMenu: (e: React.MouseEvent) => props.onRemoteMenu?.(e, remote),
    };
  };

  const hasPulls = pulls?.kind != null || offer !== null;
  const words = PULL_WORDS[pulls?.kind ?? (offer === "github" ? "github" : "gitlab")];
  const hasLocks = (props.locks?.length ?? 0) > 0;
  const shownLocks = (props.locks ?? []).filter((l) => matches(l.path) || matches(l.owner ?? ""));
  const sparse = repo.sparse ?? null;
  const shownSparse = sparse?.cone ? sparse.folders.filter(matches) : (sparse?.patterns ?? []).filter(matches);
  const issues = props.issues?.kind != null ? props.issues : null;
  const shownIssues = (issues?.list ?? []).filter((i) => matches(i.title) || matches(`#${i.number}`));
  const hasIssues = issues !== null;
  const sections = 6 + (hasPulls ? 1 : 0) + (hasIssues ? 1 : 0) + (hasLocks ? 1 : 0) + (sparse ? 1 : 0);
  /** Where a section after the pull requests and issues comes, which aren't always there. */
  const after = (index: number) => index + (hasPulls ? 1 : 0) + (hasIssues ? 1 : 0);
  return (
    <aside className="sidebar">
      <input
        className="sidebar-filter"
        placeholder="Filter"
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
        spellCheck={false}
      />
      <div className="sidebar-scroll">
        <Section
          title="Local"
          count={shownLocal.length}
          index={0}
          of={sections}
          action={props.onNewBranch && { label: "New branch…", run: props.onNewBranch }}
        >
          <Tree
            node={buildTree(shownLocal, (r) => r.short)}
            prefix="local"
            depth={0}
            isOpen={folderOpen}
            onToggle={toggleFolder}
            leaf={branchItem}
          />
        </Section>
        <Section
          title="Remote"
          count={remoteCount}
          index={1}
          of={sections}
          action={props.onAddRemote && { label: "Add remote…", run: props.onAddRemote }}
        >
          {shownRemotes.map(([name, refs]) => (
            <Section key={name} title={name} count={refs.length} nested {...remoteHead(name)}>
              <Tree
                node={buildTree(refs, (r) =>
                  r.short.startsWith(`${name}/`) ? r.short.slice(name.length + 1) : r.short,
                )}
                prefix={`remote/${name}`}
                depth={1}
                isOpen={folderOpen}
                onToggle={toggleFolder}
                leaf={branchItem}
              />
            </Section>
          ))}
        </Section>
        {hasPulls && (
          <Section
            title={words.title}
            count={shownPulls.length}
            uncounted={offer !== null}
            index={2}
            of={sections}
            action={
              offer === null
                ? {
                    label: props.noNewPull ?? `Create ${words.one}…`,
                    run: props.noNewPull ? undefined : props.onNewPull,
                  }
                : undefined
            }
          >
            {offer !== null && (
              <p className="section-note">
                <button className="link" onClick={() => props.onSignIn?.(offer)}>
                  {SIGN_IN[offer]}
                </button>{" "}
                to see {words.one}s ·{" "}
                <button className="link" onClick={hideSignIn} title="You can still sign in from the settings">
                  Hide
                </button>
              </p>
            )}
            {offer === null && needle === "" && pulls?.retryIn != null ? (
              <p className="section-note">
                {shownPulls.length === 0
                  ? `Can't reach ${words.site} right now`
                  : "Some projects can't be reached right now"}
              </p>
            ) : (
              offer === null && needle === "" && shownPulls.length === 0 && <p className="section-note">None open</p>
            )}
            {shownPulls.map((p) => (
              <Item
                key={p.url}
                label={p.title}
                icon="pullRequest"
                faded={p.draft}
                meta={pullNumber(p)}
                mark={props.ci && p.head !== null && <CiMark ci={props.ci} id={p.head} scrolls />}
                title={pullTitle(p, severalProjects)}
                onClick={(e) => props.onPullMenu?.(e, p)}
                onContextMenu={(e) => props.onPullMenu?.(e, p)}
              />
            ))}
            {pulls?.more && needle === "" && (
              <p className="section-note">Only the {shownPulls.length} updated last are listed</p>
            )}
          </Section>
        )}
        {issues && (
          <Section
            title="Issues"
            count={shownIssues.length}
            startOpen={issues.list.some((i) => i.mine)}
            index={hasPulls ? 3 : 2}
            of={sections}
          >
            {needle === "" && issues.retryIn != null && shownIssues.length === 0 ? (
              <p className="section-note">Can't reach {PULL_WORDS[issues.kind!].site} right now</p>
            ) : (
              needle === "" && shownIssues.length === 0 && <p className="section-note">None open</p>
            )}
            {shownIssues.map((i) => (
              <Item
                key={i.url}
                label={i.title}
                icon="issue"
                meta={i.mine ? `#${i.number} · you` : `#${i.number}`}
                title={issueTitle(i)}
                onClick={(e) => props.onIssueMenu?.(e, i)}
                onContextMenu={(e) => props.onIssueMenu?.(e, i)}
              />
            ))}
            {issues.more && needle === "" && (
              <p className="section-note">Only the {issues.list.length} updated last are listed</p>
            )}
          </Section>
        )}
        <Section title="Tags" count={shownTags.length} startOpen={false} index={after(2)} of={sections}>
          {shownTags.map((r) => (
            <Item
              key={r.name}
              label={r.short}
              icon="tag"
              title={`${r.short} · double-click to check out`}
              onClick={() => onJump(r.target)}
              onDoubleClick={() => onCheckout(r)}
              onContextMenu={(e) => onRefMenu(e, r)}
              dragRef={r.name}
              onPointerDown={onRefDragStart && ((e) => onRefDragStart(e, r))}
            />
          ))}
        </Section>
        <Section
          title="Stashes"
          count={shownStashes.length}
          index={after(3)}
          of={sections}
          action={{ label: props.onStash ? "Stash changes…" : "No changes to stash", run: props.onStash }}
        >
          {shownStashes.map((s) => (
            <Item
              key={s.name}
              label={s.message}
              icon="stash"
              title={`${s.name} · click to apply, pop or drop`}
              onClick={(e) => onStashMenu(e, s)}
              onContextMenu={(e) => onStashMenu(e, s)}
            />
          ))}
        </Section>
        <Section
          title="Worktrees"
          count={shownWorktrees.length}
          startOpen={repo.worktrees.length > 1}
          index={after(4)}
          of={sections}
          action={{ label: "New worktree…", run: props.onNewWorktree }}
        >
          {shownWorktrees.map((w) => (
            <Item
              key={w.path}
              label={folderName(w.path)}
              icon="folder"
              active={w.current}
              faded={w.prunable !== null}
              meta={`${worktreeCheckout(w)}${w.locked !== null ? " · locked" : ""}${w.prunable ? " · missing" : ""}`}
              title={worktreeTitle(w)}
              onClick={() => w.head && onJump(w.head)}
              onDoubleClick={() => cantOpen(w) === null && props.onOpenWorktree?.(w)}
              onContextMenu={(e) => props.onWorktreeMenu?.(e, w)}
            />
          ))}
        </Section>
        <Section
          title="Submodules"
          count={shownSubmodules.length}
          startOpen={repo.submodules.length > 0}
          index={after(5)}
          of={sections}
          action={{ label: "Add submodule…", run: props.onAddSubmodule }}
        >
          {shownSubmodules.map((s) => (
            <Item
              key={s.path}
              label={s.path}
              icon="folder"
              faded={s.state === "notSetUp"}
              meta={submoduleStatus(s)}
              title={submoduleTitle(s)}
              onClick={(e) => props.onSubmoduleMenu?.(e, s)}
              onContextMenu={(e) => props.onSubmoduleMenu?.(e, s)}
            />
          ))}
        </Section>
        {hasLocks && (
          <Section title="Locked files" count={shownLocks.length} index={after(6)} of={sections}>
            {shownLocks.map((l) => (
              <Item
                key={l.id}
                label={l.path.slice(l.path.lastIndexOf("/") + 1)}
                icon="lock"
                meta={holder(l)}
                title={lockTitle(l)}
                onClick={(e) => props.onLockMenu?.(e, l)}
                onContextMenu={(e) => props.onLockMenu?.(e, l)}
              />
            ))}
          </Section>
        )}
        {sparse && (
          <Section
            title="Sparse checkout"
            count={shownSparse.length}
            index={after(hasLocks ? 7 : 6)}
            of={sections}
            action={{ label: "Choose folders…", run: props.onSparse }}
          >
            {sparse.cone && sparse.folders.length === 0 && (
              <Item label="Only the files at the top" icon="folder" faded onClick={() => props.onSparse?.()} />
            )}
            {shownSparse.map((f) => (
              <Item
                key={f}
                label={f}
                icon="folder"
                title={sparse.cone ? `${f} and everything in it` : "A pattern of what's checked out"}
                onClick={() => props.onSparse?.()}
              />
            ))}
          </Section>
        )}
      </div>
    </aside>
  );
}

function lockTitle(lock: FileLock): string {
  const at = Date.parse(lock.lockedAt ?? "") / 1000;
  return `${lock.path} · locked by ${holder(lock)}${Number.isNaN(at) ? "" : ` ${relativeTime(at)}`}`;
}

/** Height of a top-level section header, in px; keep in step with `.section-head.pinned` in App.css. */
const HEAD_H = 28;

/**
 * A collapsible group. Top-level sections (those given `index` and `of`) pin
 * their headers to the top or bottom of the sidebar, so every section stays
 * one click away however long the lists get.
 */
function Section(props: {
  title: string;
  count: number;
  /** Leaves the count out, when it isn't known. */
  uncounted?: boolean;
  nested?: boolean;
  startOpen?: boolean;
  /** Position among the top-level sections, and how many there are. */
  index?: number;
  of?: number;
  /** A + button on the header; `run` undefined shows it disabled. */
  action?: { label: string; run?: () => void };
  /** On the header. */
  tooltip?: string;
  onContextMenu?: (e: React.MouseEvent) => void;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(props.startOpen ?? true);
  const headRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const pinned = props.index !== undefined && props.of !== undefined;

  function onHeadClick() {
    const head = headRef.current;
    const body = bodyRef.current;
    const scroller = head?.closest(".sidebar-scroll");
    // A header pinned away from its section scrolls to the section first.
    const stuck = head && body && Math.abs(head.getBoundingClientRect().bottom - body.getBoundingClientRect().top) > 1;
    if (pinned && scroller && body && stuck) {
      const top = body.offsetTop - HEAD_H * ((props.index ?? 0) + 1);
      if (!open) setOpen(true);
      scroller.scrollTo({ top, behavior: "smooth" });
      return;
    }
    setOpen(!open);
  }

  const head = (
    <div
      ref={headRef}
      className={`section-head${pinned ? " pinned" : ""}`}
      style={
        pinned
          ? { top: (props.index ?? 0) * HEAD_H, bottom: ((props.of ?? 1) - 1 - (props.index ?? 0)) * HEAD_H }
          : undefined
      }
    >
      <button
        className="section-toggle"
        onClick={onHeadClick}
        onContextMenu={props.onContextMenu}
        title={props.tooltip}
        aria-expanded={open}
      >
        <span className="chevron">{open ? "▾" : "▸"}</span>
        <span className="section-title">{props.title}</span>
        {!props.uncounted && <span className="count">{props.count}</span>}
      </button>
      {props.action && (
        <button
          className="section-action"
          onClick={props.action.run}
          disabled={!props.action.run}
          title={props.action.label}
          aria-label={props.action.label}
        >
          <Icon name="plus" size={13} strokeWidth={2.2} />
        </button>
      )}
    </div>
  );
  const body = (
    <div ref={bodyRef} className="section-body">
      {open && props.children}
    </div>
  );
  // Pinned headers must be siblings in the scroller to stack at its edges.
  if (pinned)
    return (
      <>
        {head}
        {body}
      </>
    );
  return (
    <section className={props.nested ? "section nested" : "section"}>
      {head}
      {body}
    </section>
  );
}

function Tree(props: {
  node: TreeNode;
  prefix: string;
  depth: number;
  isOpen: (key: string) => boolean;
  onToggle: (key: string) => void;
  leaf: (ref: RefInfo, label: string) => React.ReactNode;
}) {
  const { node, prefix, depth } = props;
  // Folders first, then branches, each in the order they came.
  return (
    <div className="tree" style={{ "--depth": depth } as React.CSSProperties}>
      {[...node.folders].map(([name, child]) => {
        const key = `${prefix}/${name}`;
        const open = props.isOpen(key);
        return (
          <div key={key}>
            <button className="item folder" onClick={() => props.onToggle(key)} aria-expanded={open} title={`${name}/`}>
              <span className="item-icon">
                <Icon name="folder" size={13} />
              </span>
              <span className="item-label">{name}</span>
              <span className="item-meta">{open ? "" : child.count}</span>
            </button>
            {open && <Tree {...props} node={child} prefix={key} depth={depth + 1} />}
          </div>
        );
      })}
      {node.leaves.map(({ ref, label }) => props.leaf(ref, label))}
    </div>
  );
}

function Item(props: {
  label: string;
  /** A lane-colored dot, or else an icon. */
  dot?: string;
  icon?: "tag" | "stash" | "folder" | "pullRequest" | "lock" | "issue";
  meta?: string;
  /** At the very end of the row. */
  mark?: React.ReactNode;
  active?: boolean;
  /** Dims the row, for something that's gone missing or isn't there yet. */
  faded?: boolean;
  title?: string;
  onClick?: (e: React.MouseEvent) => void;
  onDoubleClick?: () => void;
  onContextMenu?: (e: React.MouseEvent) => void;
  /** The full ref name, for dragging this item onto another or another onto it. */
  dragRef?: string;
  onPointerDown?: (e: React.PointerEvent) => void;
}) {
  return (
    <button
      className={`item${props.active ? " active" : ""}${props.faded ? " faded" : ""}`}
      data-ref={props.dragRef}
      onPointerDown={props.onPointerDown}
      onClick={props.onClick}
      onDoubleClick={props.onDoubleClick}
      onContextMenu={props.onContextMenu}
      disabled={!props.onClick}
      title={props.title ?? props.label}
    >
      <span className="item-icon">
        {props.active ? (
          <span className="item-check">
            <Icon name="check" size={12} strokeWidth={3} />
          </span>
        ) : props.dot ? (
          <span className="item-dot" style={{ background: props.dot }} />
        ) : props.icon ? (
          <Icon name={props.icon} size={13} />
        ) : null}
      </span>
      <span className="item-label">{props.label}</span>
      {props.meta && <span className="item-meta">{props.meta}</span>}
      {props.mark}
    </button>
  );
}

const SIGN_IN: Record<AccountPage, string> = {
  github: "Sign in to GitHub",
  gitlab: "Sign in to GitLab",
  token: "Add a new GitLab token",
};

/** Says that a branch has an open pull request, and which. */
function PullBadge({ pull }: { pull: PullRequest }) {
  return (
    <span
      className={`pull-badge${pull.draft ? " draft" : ""}`}
      title={`${pullNumber(pull)} ${pull.title}${pull.draft ? " · draft" : ""}`}
    >
      {pullNumber(pull)}
    </span>
  );
}

/** A pull request row's tooltip; `project` adds where it is. */
function pullTitle(p: PullRequest, project: boolean): string {
  const from = p.fork ? `${p.source ?? "a fork that's gone"}:${p.branch}` : p.branch;
  const about = [
    p.draft ? "Draft" : null,
    p.author ? `by ${p.author}` : null,
    `updated ${relativeTime(Date.parse(p.updated) / 1000)}`,
  ];
  return [
    `${pullNumber(p)} ${p.title}`,
    `${from} → ${p.base}`,
    about.filter(Boolean).join(" · "),
    ...(project ? [p.project] : []),
  ].join("\n");
}

/** A worktree row's tooltip: where it is, what's wrong with it, and what a double-click does. */
function worktreeTitle(w: WorktreeInfo): string {
  const lines = [w.path];
  if (w.main) lines.push("The main worktree");
  if (w.locked !== null) lines.push(w.locked ? `Locked: ${w.locked}` : "Locked");
  if (w.prunable) lines.push(`Missing: ${w.prunable}`);
  if (w.current) lines.push("Open in this tab");
  else if (cantOpen(w) === null) lines.push("Double-click to open it in a tab");
  return lines.join("\n");
}
