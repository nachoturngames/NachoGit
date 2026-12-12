export interface TabSummary {
  id: number;
  label: string;
  /** The repository's path, shown on hover. */
  path: string | null;
  /** What the tab is busy with; a busy tab can't be closed. */
  busy: string | null;
}

interface Props {
  tabs: TabSummary[];
  activeId: number;
  onSelect: (id: number) => void;
  onClose: (id: number) => void;
  onNew: () => void;
}

const MOD = /Mac|iPhone|iPad/.test(navigator.userAgent) ? "⌘" : "Ctrl+";

/** One tab per open repository, and a button for a new one. */
export function TabBar({ tabs, activeId, onSelect, onClose, onNew }: Props) {
  return (
    <div className="tab-bar">
      <div className="tab-list" role="tablist" aria-label="Open repositories">
        {tabs.map((tab) => {
          const active = tab.id === activeId;
          return (
            <div
              key={tab.id}
              className={`tab${active ? " active" : ""}`}
              onAuxClick={(e) => {
                // Middle click closes, as in a browser.
                if (e.button === 1 && !tab.busy) onClose(tab.id);
              }}
            >
              <button
                role="tab"
                className="tab-select"
                aria-selected={active}
                title={tab.path ?? undefined}
                onClick={() => onSelect(tab.id)}
              >
                {tab.busy && <span className="tab-busy" aria-label={tab.busy} />}
                <span className="tab-label">{tab.label}</span>
              </button>
              <button
                className="tab-close"
                aria-label={`Close ${tab.label}`}
                title={tab.busy ? `Wait for “${tab.busy.replace(/…$/, "")}” to finish` : `Close tab (${MOD}W)`}
                disabled={tab.busy !== null}
                onClick={() => onClose(tab.id)}
              >
                ✕
              </button>
            </div>
          );
        })}
      </div>
      <button className="tab-new" aria-label="New tab" title={`New tab (${MOD}T)`} onClick={onNew}>
        +
      </button>
    </div>
  );
}
