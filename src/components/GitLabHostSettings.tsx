import { useEffect, useRef, useState } from "react";
import { addGitLabHost, gitlabHosts, removeGitLabHost } from "../api";
import { accountChanged } from "../lib/account";
import type { GitLabHost } from "../types";
import { Connected } from "./Connected";

/** Which self-hosted GitLabs there are access tokens for, with a form to add one. `focus` starts with it open. */
export function GitLabHostSettings({ focus = false }: { focus?: boolean }) {
  const [hosts, setHosts] = useState<GitLabHost[]>([]);
  const [adding, setAdding] = useState(focus);
  const [address, setAddress] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const addressRef = useRef<HTMLInputElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);

  const lookUp = () =>
    gitlabHosts()
      .then(setHosts)
      .catch((e) => setError(String(e)));
  useEffect(() => void lookUp(), []);

  // To the form as it opens, and back to the button that opened it.
  const wasAdding = useRef(false);
  useEffect(() => {
    if (adding) addressRef.current?.focus();
    else if (wasAdding.current) addRef.current?.focus();
    wasAdding.current = adding;
  }, [adding]);

  const ready = address.trim() !== "" && token.trim() !== "";

  async function change(act: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await act();
      accountChanged();
      await lookUp();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  function closeForm() {
    setAddress("");
    setToken("");
    setAdding(false);
  }

  const add = () =>
    change(async () => {
      await addGitLabHost(address, token);
      closeForm();
    });

  return (
    <section
      className="integration"
      aria-label="Self-hosted GitLab"
      aria-busy={busy}
      data-unfinished={token ? "" : undefined}
    >
      <div className="integration-head">
        <div>
          <h4>Self-hosted GitLab</h4>
          {hosts.length === 0 && <span className="muted">Not connected</span>}
        </div>
        {!adding && (
          <button
            ref={addRef}
            type="button"
            className={hosts.length === 0 ? "primary" : "secondary"}
            aria-label="Add a self-hosted GitLab"
            onClick={() => {
              setError(null);
              setAdding(true);
            }}
          >
            Add
          </button>
        )}
      </div>
      {hosts.length > 0 && (
        <ul className="token-hosts">
          {hosts.map(({ host, login, refused }) => (
            <li key={host}>
              <span>
                <strong>{host}</strong>
                {refused ? (
                  " no longer accepts its token. Add a new one."
                ) : (
                  <>
                    {login && ` as ${login}`}
                    <Connected />
                  </>
                )}
              </span>
              <button
                type="button"
                className="link"
                aria-label={`Remove ${host}`}
                disabled={busy}
                onClick={() => void change(() => removeGitLabHost(host))}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      {adding && (
        <form
          className="integration-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (ready) void add();
          }}
        >
          <p className="integration-text">
            Make a personal access token with the <code>api</code> scope there, under your profile's access tokens. With{" "}
            <code>read_api</code>, NachoGit shows CI and merge requests but can't create them.
          </p>
          <label className="dialog-field">
            <span>Address</span>
            <input
              ref={addressRef}
              value={address}
              readOnly={busy}
              placeholder="gitlab.example.com or example.com/gitlab"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              onChange={(e) => setAddress(e.target.value)}
            />
          </label>
          <label className="dialog-field">
            <span>Access token</span>
            <input
              type="password"
              value={token}
              readOnly={busy}
              autoComplete="off"
              onChange={(e) => setToken(e.target.value)}
            />
          </label>
          <div className="dialog-buttons">
            <button type="button" className="secondary" disabled={busy} onClick={closeForm}>
              Cancel
            </button>
            <button type="submit" className="primary" disabled={!ready || busy}>
              {busy ? "Checking…" : "Add token"}
            </button>
          </div>
        </form>
      )}
      {error && (
        <pre className="dialog-error" role="alert">
          {error}
        </pre>
      )}
    </section>
  );
}
