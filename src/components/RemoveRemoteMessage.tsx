import { goesWithRemote, withoutSecrets } from "../lib/remotes";
import type { RemoteInfo, RepoSnapshot } from "../types";

/** How many branches to name before only counting. */
const NAMED = 5;

/** Says what goes when a remote is removed, and what stays. */
export function RemoveRemoteMessage({ repo, remote }: { repo: RepoSnapshot; remote: RemoteInfo }) {
  const { branches, tracking } = goesWithRemote(repo, remote.name);
  const named = tracking.slice(0, NAMED);
  const more = tracking.length - named.length;
  return (
    <>
      Forgets <code>{remote.url ? withoutSecrets(remote.url) : remote.name}</code>. Nothing is deleted on the remote
      itself.
      {(branches > 0 || tracking.length > 0) && (
        <ul>
          {branches > 0 && (
            <li>
              {branches === 1 ? "Its remote branch goes" : `Its ${branches} remote branches go`} from the sidebar and
              the graph, with any commits that are on no other branch or tag.
            </li>
          )}
          {tracking.length > 0 && (
            <li>
              {named.map((b, i) => (
                <span key={b}>
                  {i > 0 && (i === named.length - 1 && more === 0 ? " and " : ", ")}
                  <code>{b}</code>
                </span>
              ))}
              {more > 0 && ` and ${more} more`}{" "}
              {tracking.length === 1 ? "stays, but no longer has" : "stay, but no longer have"} an upstream.
            </li>
          )}
        </ul>
      )}
    </>
  );
}
