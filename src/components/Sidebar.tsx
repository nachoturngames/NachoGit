import { useMemo, useState } from "react";
import { laneColor } from "../lib/colors";
import type { RefInfo, RepoSnapshot, StashInfo } from "../types";
import { Icon } from "./Icon";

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
  /** A press on a branch or tag, which may become a drag onto another. */
  onRefDragStart?: (e: React.PointerEvent, ref: RefInfo) => void;
}

export function Sidebar({
  repo,
  headBranch,
  ahead,
  onJump,
  onCheckout,
  onRefMenu,
  onStashMenu,
  onRefDragStart,
}: Props) {
  const [filter, setFilter] = useState("");
  const needle = filter.trim().toLowerCase();
  const matches = (s: string) => needle === "" || s.toLowerCase().includes(needle);

  const { local, remotes, tags } = useMemo(() => {
    const local: RefInfo[] = [];
    const remotes = new Map<string, RefInfo[]>();
    const tags: RefInfo[] = [];
    for (const r of repo.refs) {
      if (r.kind === "local") local.push(r);
      else if (r.kind === "tag") tags.push(r);
      else {
        const slash = r.short.indexOf("/");
        const remote = slash > 0 ? r.short.slice(0, slash) : r.short;
        const list = remotes.get(remote) ?? [];
        list.push(r);
        remotes.set(remote, list);
      }
    }
    const byName = (a: RefInfo, b: RefInfo) => a.short.localeCompare(b.short, undefined, { numeric: true });
    local.sort(byName);
    tags.sort(byName).reverse(); // Newest-looking versions first (v2.0 before v1.9).
    for (const list of remotes.values()) list.sort(byName);
    return { local, remotes: [...remotes.entries()].sort(([a], [b]) => a.localeCompare(b)), tags };
  }, [repo.refs]);

  // Each ref's dot takes the lane color of the commit it points at.
  const colorById = useMemo(() => new Map(repo.commits.map((c) => [c.id, laneColor(c.color)])), [repo.commits]);
  const dot = (r: RefInfo) => colorById.get(r.target) ?? "var(--muted)";

  const shownLocal = local.filter((r) => matches(r.short));
  const shownTags = tags.filter((r) => matches(r.short));
  const shownStashes = repo.stashes.filter((s) => matches(s.message));
  const shownRemotes = remotes
    .map(([name, refs]) => [name, refs.filter((r) => matches(r.short))] as const)
    .filter(([, refs]) => refs.length > 0);
  const remoteCount = shownRemotes.reduce((n, [, refs]) => n + refs.length, 0);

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
        <Section title="Local" count={shownLocal.length}>
          {shownLocal.map((r) => (
            <Item
              key={r.name}
              label={r.short}
              active={r.short === headBranch}
              dot={dot(r)}
              meta={r.short === headBranch && ahead > 0 ? `↑${ahead}` : undefined}
              title={r.short === headBranch ? `${r.short} (checked out)` : `${r.short} · double-click to check out`}
              onClick={() => onJump(r.target)}
              onDoubleClick={() => onCheckout(r)}
              onContextMenu={(e) => onRefMenu(e, r)}
              dragRef={r.name}
              onPointerDown={onRefDragStart && ((e) => onRefDragStart(e, r))}
            />
          ))}
        </Section>
        <Section title="Remote" count={remoteCount}>
          {shownRemotes.map(([name, refs]) => (
            <Section key={name} title={name} count={refs.length} nested>
              {refs.map((r) => (
                <Item
                  key={r.name}
                  label={r.short.startsWith(`${name}/`) ? r.short.slice(name.length + 1) : r.short}
                  dot={dot(r)}
                  title={`${r.short} · double-click to check out`}
                  onClick={() => onJump(r.target)}
                  onDoubleClick={() => onCheckout(r)}
                  onContextMenu={(e) => onRefMenu(e, r)}
                  dragRef={r.name}
                  onPointerDown={onRefDragStart && ((e) => onRefDragStart(e, r))}
                />
              ))}
            </Section>
          ))}
        </Section>
        <Section title="Tags" count={shownTags.length} startOpen={false}>
          {shownTags.map((r) => (
            <Item
              key={r.name}
              label={r.short}
              icon="tag"
              onClick={() => onJump(r.target)}
              onDoubleClick={() => onCheckout(r)}
              onContextMenu={(e) => onRefMenu(e, r)}
              dragRef={r.name}
              onPointerDown={onRefDragStart && ((e) => onRefDragStart(e, r))}
            />
          ))}
        </Section>
        <Section title="Stashes" count={shownStashes.length}>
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
      </div>
    </aside>
  );
}

function Section(props: {
  title: string;
  count: number;
  nested?: boolean;
  startOpen?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(props.startOpen ?? true);
  return (
    <section className={props.nested ? "section nested" : "section"}>
      <button className="section-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="chevron">{open ? "▾" : "▸"}</span>
        <span className="section-title">{props.title}</span>
        <span className="count">{props.count}</span>
      </button>
      {open && <div className="section-body">{props.children}</div>}
    </section>
  );
}

function Item(props: {
  label: string;
  /** A lane-colored dot, or else an icon. */
  dot?: string;
  icon?: "tag" | "stash";
  meta?: string;
  active?: boolean;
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
      className={`item${props.active ? " active" : ""}`}
      data-ref={props.dragRef}
      onPointerDown={props.onPointerDown}
      onClick={props.onClick}
      onDoubleClick={props.onDoubleClick}
      onContextMenu={props.onContextMenu}
      disabled={!props.onClick}
      title={props.title ?? props.label}
    >
      <span className="item-icon">
        {props.dot ? (
          <span className="item-dot" style={{ background: props.dot }} />
        ) : props.icon ? (
          <Icon name={props.icon} size={13} />
        ) : null}
      </span>
      <span className="item-label">{props.label}</span>
      {props.meta && <span className="item-meta">{props.meta}</span>}
    </button>
  );
}
