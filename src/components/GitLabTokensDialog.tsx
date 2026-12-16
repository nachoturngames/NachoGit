import { useEffect, useRef, useState } from "react";
import { addGitLabHost, gitlabHosts, removeGitLabHost } from "../api";
import { accountChanged } from "../lib/account";
import type { GitLabHost } from "../types";
import { useModal } from "./useModal";

/** Takes access tokens for self-hosted GitLabs, and shows which there are. */
export function GitLabTokensDialog({ onClose }: { onClose: () => void }) {
  const [hosts, setHosts] = useState<GitLabHost[]>([]);
  const [address, setAddress] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const addressRef = useRef<HTMLInputElement>(null);

  useModal(backdropRef, formRef, busy, onClose);

  const lookUp = () =>
    gitlabHosts()
      .then(setHosts)
      .catch((e) => setError(String(e)));
  useEffect(() => {
    addressRef.current?.focus();
    void lookUp();
  }, []);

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

  const add = () =>
    change(async () => {
      await addGitLabHost(address, token);
      setAddress("");
      setToken("");
      addressRef.current?.focus();
    });

  return (
    <div
      ref={backdropRef}
      className="dialog-backdrop"
      onMouseDown={(e) => {
        // Not over a token that's been typed in.
        if (e.target === e.currentTarget && !busy && !token) onClose();
      }}
    >
      <form
        ref={formRef}
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Self-hosted GitLab"
        aria-busy={busy}
        tabIndex={-1}
        onSubmit={(e) => {
          e.preventDefault();
          if (ready) void add();
        }}
      >
        <h2>Self-hosted GitLab</h2>
        {hosts.length > 0 && (
          <ul className="token-hosts">
            {hosts.map(({ host, login, refused }) => (
              <li key={host}>
                <span>
                  <strong>{host}</strong>
                  {refused ? " no longer accepts its token. Add a new one." : login && ` as ${login}`}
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
        <p className="dialog-message">
          To see how CI went on a GitLab of your own, make a personal access token with the <code>read_api</code> scope
          there, under your profile's access tokens. It's kept in your system's keychain.
        </p>
        <label className="dialog-field">
          <span>Address</span>
          <input
            ref={addressRef}
            value={address}
            placeholder="gitlab.example.com"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            onChange={(e) => setAddress(e.target.value)}
          />
        </label>
        <label className="dialog-field">
          <span>Access token</span>
          <input type="password" value={token} autoComplete="off" onChange={(e) => setToken(e.target.value)} />
        </label>
        {error && (
          <pre className="dialog-error" role="alert">
            {error}
          </pre>
        )}
        <div className="dialog-buttons">
          <button type="button" className="secondary" disabled={busy} onClick={onClose}>
            Close
          </button>
          <button type="submit" className="primary" disabled={!ready || busy}>
            {busy ? "Checking…" : "Add token"}
          </button>
        </div>
      </form>
    </div>
  );
}
