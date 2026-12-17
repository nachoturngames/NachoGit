interface Props {
  /** A git operation is running; the button waits for it. */
  busy: boolean;
  onTurnOn: () => void;
  onDismiss: () => void;
}

/** Offers to merge a Unity project's scenes and prefabs with Unity's own tool. */
export function UnityBanner({ busy, onTurnOn, onDismiss }: Props) {
  return (
    <div className="notice-banner" role="status" aria-label="Unity">
      <span>
        NachoGit can merge this project's scenes and prefabs with Unity's own tool. It knows the objects in them, so far
        more merges by itself. This only changes settings on this computer.
      </span>
      <div className="banner-actions">
        <button className="link" disabled={busy} onClick={onTurnOn}>
          Turn on
        </button>
        <button className="link" onClick={onDismiss}>
          Dismiss
        </button>
      </div>
    </div>
  );
}
