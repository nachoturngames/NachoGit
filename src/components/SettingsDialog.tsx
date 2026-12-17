import { useContext, useEffect, useRef } from "react";
import { AUTO_FETCH_CHOICES, setAutoFetchMinutes, useAutoFetchMinutes } from "../lib/autoFetch";
import { setDiffLayout, useDiffLayout, type DiffLayout } from "../lib/diffLayout";
import { setEditor, useEditors } from "../lib/editor";
import { THEME_CHOICES, ThemeContext, type ThemeChoice } from "../lib/theme";
import type { AccountPage } from "../types";
import { AccountSettings } from "./AccountSettings";
import { GitLabHostSettings } from "./GitLabHostSettings";
import { useModal } from "./useModal";

interface Props {
  /** The account to start at, if that's what the settings were opened for. */
  page?: AccountPage;
  onClose: () => void;
}

/** The app's settings: the accounts it's connected to, and how it looks and behaves. Changes apply at once. */
export function SettingsDialog({ page, onClose }: Props) {
  const theme = useContext(ThemeContext);
  const fetchEvery = useAutoFetchMinutes();
  const layout = useDiffLayout();
  const editors = useEditors();
  const backdropRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);

  useModal(backdropRef, boxRef, false, onClose);
  // An account opened for takes the focus itself.
  useEffect(() => {
    if (!page) boxRef.current?.focus();
  }, [page]);

  return (
    <div
      ref={backdropRef}
      className="dialog-backdrop"
      onMouseDown={(e) => {
        // A stray click would call a sign-in off, or lose a token that's been typed in.
        if (e.target === e.currentTarget && !boxRef.current?.querySelector("[data-unfinished]")) onClose();
      }}
    >
      <div
        ref={boxRef}
        className="dialog settings"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        tabIndex={-1}
      >
        <h2 id="settings-title">Settings</h2>
        <div className="settings-body">
          <section aria-labelledby="settings-integrations">
            <h3 id="settings-integrations">Integrations</h3>
            <p className="muted">
              Connect an account to see how CI went on your commits, and to work with pull requests. Sign-ins and tokens
              are kept in your system's keychain.
            </p>
            <AccountSettings kind="github" focus={page === "github"} />
            <AccountSettings kind="gitlab" focus={page === "gitlab"} />
            <GitLabHostSettings focus={page === "token"} />
          </section>
          <section aria-labelledby="settings-general">
            <h3 id="settings-general">General</h3>
            <label className="settings-row">
              <span>Theme</span>
              <select value={theme.choice} onChange={(e) => theme.setChoice(e.target.value as ThemeChoice)}>
                {THEME_CHOICES.map(({ choice, label }) => (
                  <option key={choice} value={choice}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label className="settings-row">
              <span>Fetch in the background</span>
              <select value={fetchEvery} onChange={(e) => setAutoFetchMinutes(Number(e.target.value))}>
                {AUTO_FETCH_CHOICES.map(({ minutes, label }) => (
                  <option key={minutes} value={minutes}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label className="settings-row">
              <span>Show diffs</span>
              <select value={layout} onChange={(e) => setDiffLayout(e.target.value as DiffLayout)}>
                <option value="unified">In one column</option>
                <option value="split">Side by side</option>
              </select>
            </label>
            {editors.installed.length > 0 && (
              <label className="settings-row">
                <span>Open files in</span>
                <select value={editors.chosen?.id} onChange={(e) => setEditor(e.target.value)}>
                  {editors.installed.map(({ id, name }) => (
                    <option key={id} value={id}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </section>
        </div>
        <div className="dialog-buttons">
          <button type="button" className="primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
