import type { RefInfo, RemoteInfo, RepoSnapshot } from "../types";

/** The remote a remote branch belongs to. Remotes can have slashes in their names, so it takes the list of them. */
export function remoteOf(ref: RefInfo, remotes: RemoteInfo[]): string {
  let found = "";
  for (const { name } of remotes) {
    if (name.length > found.length && ref.short.startsWith(`${name}/`)) found = name;
  }
  if (found) return found;
  const slash = ref.short.indexOf("/");
  return slash > 0 ? ref.short.slice(0, slash) : ref.short;
}

/**
 * Remote branches by remote, in name order. Remotes without branches are in it too, and so are
 * branches left from a remote that's gone.
 */
export function branchesByRemote(refs: RefInfo[], remotes: RemoteInfo[]): [string, RefInfo[]][] {
  const groups = new Map<string, RefInfo[]>(remotes.map((r) => [r.name, []]));
  for (const ref of refs) {
    if (ref.kind !== "remote") continue;
    const name = remoteOf(ref, remotes);
    const group = groups.get(name);
    if (group) group.push(ref);
    else groups.set(name, [ref]);
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b));
}

/** What removing a remote takes along: its remote branches, and the upstream of the local branches given. */
export function goesWithRemote(repo: RepoSnapshot, name: string): { branches: number; tracking: string[] } {
  const remotes = repo.remotes ?? [];
  const branches = repo.refs.filter((r) => r.kind === "remote" && remoteOf(r, remotes) === name);
  const tracking = repo.refs.filter(
    (r) => r.kind === "local" && r.upstream && remoteOf({ ...r, short: r.upstream }, remotes) === name,
  );
  return { branches: branches.length, tracking: tracking.map((r) => r.short) };
}

/** `url` without a password or token in it, for showing. */
export function withoutSecrets(url: string): string {
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)([^/]*)@/i, (_, scheme: string, user: string) =>
    user.includes(":") || /^https?:/i.test(scheme) ? `${scheme}***@` : `${scheme}${user}@`,
  );
}
