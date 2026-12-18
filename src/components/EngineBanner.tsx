import { ENGINE_NAMES, setUpSummary } from "../lib/engines";
import type { EngineProject } from "../types";

interface Props {
  project: EngineProject;
  busy: boolean;
  onSetUp: () => void;
  onDismiss: () => void;
}

/** Offers to set a Godot or Unreal project up: what to ignore, and what to store with Git LFS. */
export function EngineBanner({ project, busy, onSetUp, onDismiss }: Props) {
  return (
    <div className="notice-banner" role="status" aria-label={ENGINE_NAMES[project.engine]}>
      <span>{setUpSummary(project)} The changes are left for you to commit.</span>
      <div className="banner-actions">
        <button className="link" disabled={busy} onClick={onSetUp}>
          Set up
        </button>
        <button className="link" onClick={onDismiss}>
          Dismiss
        </button>
      </div>
    </div>
  );
}
