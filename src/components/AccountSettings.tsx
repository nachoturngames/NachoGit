import { openUrl } from "@tauri-apps/plugin-opener";
import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "../api";
import { accountChanged } from "../lib/account";
import type { Account, ForgeKind, SignInPrompt, SignInResult } from "../types";
import { Connected } from "./Connected";

const NAME: Record<ForgeKind, string> = { github: "GitHub", gitlab: "GitLab" };
const TOOL: Record<ForgeKind, string> = { github: "gh", gitlab: "glab" };
/** What the forge asks the user to allow, and why. */
const ACCESS: Record<ForgeKind, string> = {
  github:
    "GitHub will say that NachoGit wants full control of your private repositories. Reading their CI and pull requests takes that, as GitHub offers nothing narrower.",
  gitlab:
    "GitLab will say that NachoGit wants to read and write everything you can reach there. It reads how CI went and merge requests, and only makes a merge request when you create one.",
};

interface Props {
  kind: ForgeKind;
  /** Whether to start with the focus here, as when the settings were opened for this account. */
  focus?: boolean;
}

/** Which account on github.com or gitlab.com is in use, with buttons to connect and disconnect it. */
export function AccountSettings({ kind, focus = false }: Props) {
  const name = NAME[kind];
  /** Null while that's being looked up. */
  const [account, setAccount] = useState<Account | null>(null);
  /** Set while signing in, with where to approve it once that's there. */
  const [waiting, setWaiting] = useState<{ prompt: SignInPrompt | null } | null>(null);
  /** A second sign-out could end a sign-in made after the first. */
  const [signingOut, setSigningOut] = useState(false);
  /** How the last try went, if there's something to say about it. */
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const attempt = useRef<{ cancel: () => void } | null>(null);
  const cardRef = useRef<HTMLElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);
  /** Whether the user has been at this card, so that the focus may be its to move. */
  const here = useRef(focus);

  // Closing the settings calls the sign-in off.
  useEffect(() => () => attempt.current?.cancel(), []);

  const lookUp = useCallback(
    () =>
      api
        .forgeAccount(kind)
        .then(setAccount)
        .catch((e) => {
          setAccount({ kind: "none" });
          setError(String(e));
        }),
    [kind],
  );
  useEffect(() => void lookUp(), [lookUp]);

  // The button just used goes away as the steps change. Never to Disconnect, which a second Enter would press.
  const next = waiting ? waiting.prompt !== null : account !== null && account.kind !== "own";
  useEffect(() => {
    const at = document.activeElement;
    // Nor away from another setting the user has moved on to.
    if (!here.current || (at?.closest(".settings-body") && !cardRef.current?.contains(at))) return;
    (next ? primaryRef : cardRef).current?.focus();
  }, [next, waiting, account]);

  async function connect() {
    here.current = true;
    setNote(null);
    setError(null);
    setWaiting({ prompt: null });
    const { done, cancel } = api.signIn(kind, (prompt) => {
      setWaiting({ prompt });
      // With a code to type in, the user goes there once they have it.
      if (prompt.code === null) void open(prompt.url);
    });
    attempt.current = { cancel };
    try {
      const result = await done;
      if (result.kind === "done") accountChanged();
      setNote(outcome(result, name));
      await lookUp();
    } catch (e) {
      setError(String(e));
    } finally {
      attempt.current = null;
      setWaiting(null);
    }
  }

  async function disconnect() {
    here.current = true;
    setNote(null);
    setError(null);
    setSigningOut(true);
    try {
      await api.signOut(kind);
      accountChanged();
    } catch (e) {
      setError(String(e));
    }
    await lookUp();
    setSigningOut(false);
  }

  const open = (url: string) => openUrl(url).catch((e) => setError(`Couldn't open ${name} in your browser: ${e}`));

  async function copyAndOpen({ code, url }: SignInPrompt) {
    setError(null);
    // The code is there to read, so it's no matter if this fails.
    if (code !== null) await navigator.clipboard.writeText(code).catch(() => {});
    await open(url);
  }

  return (
    <section
      ref={cardRef}
      className="integration"
      aria-label={name}
      tabIndex={-1}
      data-unfinished={waiting ? "" : undefined}
    >
      <div className="integration-head">
        <div aria-live="polite">
          <h4>
            {name}
            {!waiting && account?.kind === "own" && <Connected />}
          </h4>
          <span className="muted">{waiting ? "Connecting…" : <State kind={kind} account={account} />}</span>
        </div>
        {waiting ? (
          <button type="button" className="secondary" onClick={() => attempt.current?.cancel()}>
            Cancel
          </button>
        ) : account?.kind === "own" ? (
          <button
            type="button"
            className="secondary"
            aria-label={`Disconnect ${name}`}
            disabled={signingOut}
            onClick={() => void disconnect()}
          >
            Disconnect
          </button>
        ) : (
          account && (
            <button
              ref={primaryRef}
              type="button"
              className="primary"
              aria-label={`Connect ${name}`}
              onClick={() => void connect()}
            >
              Connect
            </button>
          )
        )}
      </div>
      {waiting && (
        <>
          <div className="integration-text" aria-live="polite">
            <Waiting kind={kind} prompt={waiting.prompt} />
          </div>
          {waiting.prompt && (
            <button
              ref={primaryRef}
              type="button"
              className="primary"
              onClick={() => waiting.prompt && void copyAndOpen(waiting.prompt)}
            >
              {waiting.prompt.code === null ? `Open ${name} again` : `Copy code and open ${name}`}
            </button>
          )}
        </>
      )}
      {!waiting && account && account.kind !== "own" && <p className="integration-text">{ACCESS[kind]}</p>}
      {!waiting && account?.kind === "own" && (
        <p className="integration-text">
          Disconnecting removes the account from this computer. To take back NachoGit's access altogether,{" "}
          <button type="button" className="link" onClick={() => void open(account.manageUrl)}>
            open its page on {name}
          </button>
        </p>
      )}
      {note && (
        <p className="integration-text" role="status">
          {note}
        </p>
      )}
      {error && (
        <pre className="dialog-error" role="alert">
          {error}
        </pre>
      )}
    </section>
  );
}

function State({ kind, account }: { kind: ForgeKind; account: Account | null }) {
  switch (account?.kind) {
    case undefined:
      return "Looking for your account…";
    case "own":
      return account.login ? (
        <>
          Signed in as <strong>{account.login}</strong>
        </>
      ) : (
        "Signed in"
      );
    case "tool":
      return `Using the account that the ${TOOL[kind]} command-line tool is signed in to`;
    case "none":
      return "Not connected";
  }
}

function Waiting({ kind, prompt }: { kind: ForgeKind; prompt: SignInPrompt | null }) {
  if (!prompt) return kind === "github" ? "Asking GitHub for a code…" : "Getting ready to open GitLab…";
  if (prompt.code === null) return `Waiting for you to approve NachoGit on ${NAME[kind]}, in your browser…`;
  return (
    <>
      Enter this code on GitHub to let NachoGit in:
      <code className="sign-in-code">{prompt.code}</code>
      Waiting for you to approve it at {prompt.url.replace("https://", "")}…
    </>
  );
}

/** What to say about how signing in went, unless the account that's shown says it. */
function outcome(result: SignInResult, name: string): string | null {
  switch (result.kind) {
    case "done":
      return result.kept ? null : "Your keychain couldn't keep the sign-in, so it lasts until you quit NachoGit.";
    case "denied":
      return `The sign-in was turned down on ${name}.`;
    case "expired":
      return `${name} didn't hear from you in time. Connect again to start over.`;
    case "cancelled":
      return null;
  }
}
