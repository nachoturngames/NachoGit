import type { LfsState } from "../types";

interface Props {
  state: Extract<LfsState, "notInstalled" | "notSetUp">;
  /** A git operation is running; the button waits for it. */
  busy: boolean;
  onSetUp: () => void;
  onDismiss: () => void;
}

/** Shown when the repository stores large files with Git LFS but git-lfs can't handle them here. */
export function LfsBanner({ state, busy, onSetUp, onDismiss }: Props) {
  return (
    <div className="notice-banner" role="status" aria-label="Git LFS">
      {state === "notInstalled" ? (
        <span>
          This repository stores large files with Git LFS, but Git LFS isn't installed. Those files show as small
          pointer files, and committing changes to them stores the wrong content. Install it from{" "}
          <code>git-lfs.com</code>, then reopen the repository.
        </span>
      ) : (
        <span>
          This repository stores large files with Git LFS, but Git LFS isn't set up for your account, so those files
          show as small pointer files. Setting it up runs <code>git lfs install</code>, which changes your global git
          settings, then downloads the large files.
        </span>
      )}
      <div className="banner-actions">
        {state === "notSetUp" && (
          <button className="link" disabled={busy} onClick={onSetUp}>
            Set up Git LFS
          </button>
        )}
        <button className="link" onClick={onDismiss}>
          Dismiss
        </button>
      </div>
    </div>
  );
}
