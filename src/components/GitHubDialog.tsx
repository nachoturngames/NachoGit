import { openUrl } from "@tauri-apps/plugin-opener";
import { useEffect, useRef, useState } from "react";
import { githubAccount, signInToGitHub, signOutOfGitHub } from "../api";
import { accountChanged } from "../lib/account";
import type { GitHubAccount, SignInPrompt, SignInResult } from "../types";
import { useModal } from "./useModal";

/** Shows which GitHub account is in use, and signs in and out. */
export function GitHubDialog({ onClose }: { onClose: () => void }) {
  /** Null while that's being looked up. */
  const [account, setAccount] = useState<GitHubAccount | null>(null);
  /** Set while signing in, with the code to show once it's there. */
  const [waiting, setWaiting] = useState<{ prompt: SignInPrompt | null } | null>(null);
  /** A second sign-out could end a sign-in made after the first. */
  const [signingOut, setSigningOut] = useState(false);
  /** How the last try went, if there's something to say about it. */
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const attempt = useRef<{ cancel: () => void } | null>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);

  useModal(backdropRef, formRef, false, onClose);
  // Closing the dialog calls the sign-in off.
  useEffect(() => () => attempt.current?.cancel(), []);

  const lookUp = () =>
    githubAccount()
      .then(setAccount)
      .catch((e) => {
        setAccount({ kind: "none" });
        setError(String(e));
      });
  useEffect(() => void lookUp(), []);

  const ready = waiting ? waiting.prompt !== null : account !== null;
  useEffect(() => (ready ? primaryRef : formRef).current?.focus(), [ready, waiting, account]);

  async function signIn() {
    setNote(null);
    setError(null);
    setWaiting({ prompt: null });
    const { done, cancel } = signInToGitHub((prompt) => setWaiting({ prompt }));
    attempt.current = { cancel };
    try {
      const result = await done;
      if (result.kind === "done") accountChanged();
      setNote(outcome(result));
      await lookUp();
    } catch (e) {
      setError(String(e));
    } finally {
      attempt.current = null;
      setWaiting(null);
    }
  }

  async function signOut() {
    setNote(null);
    setError(null);
    setSigningOut(true);
    try {
      await signOutOfGitHub();
      accountChanged();
    } catch (e) {
      setError(String(e));
    }
    await lookUp();
    setSigningOut(false);
  }

  const open = (url: string) => openUrl(url).catch((e) => setError(`Couldn't open ${url}: ${e}`));

  async function copyAndOpen({ code, url }: SignInPrompt) {
    setError(null);
    // The code is there to read, so it's no matter if this fails.
    await navigator.clipboard.writeText(code).catch(() => {});
    await open(url);
  }

  function submit() {
    if (waiting) {
      if (waiting.prompt) void copyAndOpen(waiting.prompt);
    } else if (account?.kind === "own") onClose();
    else if (account) void signIn();
  }

  return (
    <div
      ref={backdropRef}
      className="dialog-backdrop"
      onMouseDown={(e) => {
        // Not while a code is waiting: a stray click would make it useless.
        if (e.target === e.currentTarget && !waiting) onClose();
      }}
    >
      <form
        ref={formRef}
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-label="GitHub account"
        tabIndex={-1}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <h2>GitHub account</h2>
        <div className="dialog-message" aria-live="polite">
          {waiting ? (
            <Waiting prompt={waiting.prompt} />
          ) : account ? (
            <About account={account} onManage={(url) => void open(url)} />
          ) : (
            "Looking for your account…"
          )}
        </div>
        {note && (
          <p className="dialog-message" role="status">
            {note}
          </p>
        )}
        {error && (
          <pre className="dialog-error" role="alert">
            {error}
          </pre>
        )}
        <div className="dialog-buttons">
          {!waiting && account?.kind === "own" ? (
            <button type="button" className="secondary" disabled={signingOut} onClick={() => void signOut()}>
              Sign out
            </button>
          ) : (
            <button type="button" className="secondary" onClick={onClose}>
              Cancel
            </button>
          )}
          <button ref={primaryRef} type="submit" className="primary" disabled={!ready}>
            {waiting ? "Copy code and open GitHub" : account?.kind === "own" ? "Done" : "Sign in to GitHub"}
          </button>
        </div>
      </form>
    </div>
  );
}

function Waiting({ prompt }: { prompt: SignInPrompt | null }) {
  if (!prompt) return "Asking GitHub for a code…";
  return (
    <>
      Enter this code on GitHub to let NachoGit in:
      <code className="sign-in-code">{prompt.code}</code>
      Waiting for you to approve it at {prompt.url.replace("https://", "")}…
    </>
  );
}

function About({ account, onManage }: { account: GitHubAccount; onManage: (url: string) => void }) {
  if (account.kind === "own") {
    return (
      <>
        Signed in{account.login && <> as {<strong>{account.login}</strong>}</>}. Signing out removes the account from
        this computer. To take back NachoGit's access altogether,{" "}
        <button type="button" className="link" onClick={() => onManage(account.manageUrl)}>
          open its page on GitHub
        </button>
      </>
    );
  }
  return (
    <>
      {account.kind === "gh"
        ? "NachoGit is using the account that the gh command-line tool is signed in to. You can sign in here to use another."
        : "Sign in to see how CI went on your commits."}{" "}
      GitHub will say that NachoGit wants full control of your private repositories. Reading their CI takes that, as
      GitHub offers nothing narrower. The sign-in is kept in your system's keychain.
    </>
  );
}

/** What to say about how signing in went, unless the account that's shown says it. */
function outcome(result: SignInResult): string | null {
  switch (result.kind) {
    case "done":
      return result.kept ? null : "Your keychain couldn't keep the sign-in, so it lasts until you quit NachoGit.";
    case "denied":
      return "The sign-in was turned down on GitHub.";
    case "expired":
      return "The code ran out before it was used. Sign in again for a new one.";
    case "cancelled":
      return null;
  }
}
