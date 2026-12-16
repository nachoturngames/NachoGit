import type { NewRepo } from "../types";

/** Says what making the folder at `path` a repository comes to. */
export function NewRepoMessage({ path, plan }: { path: string; plan: NewRepo }) {
  return (
    <>
      <code>{path}</code> becomes a repository on the branch <code>{plan.branch}</code>, your default in git.
      {plan.hasFiles && " Files already in it stay as they are, ready for a first commit."}
      {plan.inside && (
        <p>
          It's inside another repository, <code>{plan.inside}</code>, which won't pick up new files in it any more.
        </p>
      )}
    </>
  );
}
