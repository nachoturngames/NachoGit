import { MOD } from "../lib/platform";
import type { ServicesState } from "../useTerminals";
import { Icon } from "./Icon";

export interface TabSummary {
  id: number;
  label: string;
  /** The repository's path, shown on hover. */
  path: string | null;
  /** What the tab is busy with; a busy tab can't be closed. */
  busy: string | null;
  /** How the commands started in its terminal are doing; null when there are none. */
  services: ServicesState;
}

interface Props {
  tabs: TabSummary[];
  activeId: number;
  onSelect: (id: number) => void;
  onClose: (id: number) => void;
  onNew: () => void;
  onSettings: () => void;
}

/** One tab per open repository, a button for a new one, and one for the app's settings. */
export function TabBar({ tabs, activeId, onSelect, onClose, onNew, onSettings }: Props) {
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
                {tab.services && (
                  <span
                    className={`run-dot run-${tab.services}`}
                    role="img"
                    aria-label={tab.services === "crashed" ? "A command crashed" : "Commands are running"}
                    title={tab.services === "crashed" ? "A command crashed" : "Commands are running"}
                  />
                )}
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
      {/* The tab on screen says so itself, in its status bar. */}
      <span className="sr-only" role="status">
        {tabs
          .filter((tab) => tab.id !== activeId && tab.services === "crashed")
          .map((tab) => `A command crashed in ${tab.label}`)
          .join(", ")}
      </span>
      <button className="tab-new" aria-label="New tab" title={`New tab (${MOD}T)`} onClick={onNew}>
        +
      </button>
      <button className="tab-settings" aria-label="Settings" title={`Settings (${MOD},)`} onClick={onSettings}>
        <Icon name="settings" size={15} />
      </button>
    </div>
  );
}
