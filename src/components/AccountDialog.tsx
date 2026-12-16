import { openUrl } from "@tauri-apps/plugin-opener";
import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "../api";
import { accountChanged } from "../lib/account";
import type { Account, ForgeKind, SignInPrompt, SignInResult } from "../types";
import { useModal } from "./useModal";

const NAME: Record<ForgeKind, string> = { github: "GitHub", gitlab: "GitLab" };
const TOOL: Record<ForgeKind, string> = { github: "gh", gitlab: "glab" };
/** What the forge asks the user to allow, and why. */
const ACCESS: Record<ForgeKind, string> = {
  github:
    "GitHub will say that NachoGit wants full control of your private repositories. Reading their CI takes that, as GitHub offers nothing narrower.",
  gitlab:
    "GitLab will say that NachoGit wants to read and write everything you can reach there. So far, NachoGit only reads how CI went.",
};

interface Props {
  kind: ForgeKind;
  onClose: () => void;
}

/** Shows which account on github.com or gitlab.com is in use, and signs in and out. */
export function AccountDialog({ kind, onClose }: Props) {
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
  const backdropRef = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);

  useModal(backdropRef, formRef, false, onClose);
  // Closing the dialog calls the sign-in off.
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

  const ready = waiting ? waiting.prompt !== null : account !== null;
  useEffect(() => (ready ? primaryRef : formRef).current?.focus(), [ready, waiting, account]);

  async function signIn() {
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
      setNote(outcome(result, NAME[kind]));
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
      await api.signOut(kind);
      accountChanged();
    } catch (e) {
      setError(String(e));
    }
    await lookUp();
    setSigningOut(false);
  }

  const open = (url: string) =>
    openUrl(url).catch((e) => setError(`Couldn't open ${NAME[kind]} in your browser: ${e}`));

  async function copyAndOpen({ code, url }: SignInPrompt) {
    setError(null);
    // The code is there to read, so it's no matter if this fails.
    if (code !== null) await navigator.clipboard.writeText(code).catch(() => {});
    await open(url);
  }

  function submit() {
    if (waiting) {
      if (waiting.prompt) void copyAndOpen(waiting.prompt);
    } else if (account?.kind === "own") onClose();
    else if (account) void signIn();
  }

  const primary = !waiting
    ? account?.kind === "own"
      ? "Done"
      : `Sign in to ${NAME[kind]}`
    : kind === "github"
      ? "Copy code and open GitHub"
      : "Open GitLab again";

  return (
    <div
      ref={backdropRef}
      className="dialog-backdrop"
      onMouseDown={(e) => {
        // Not while signing in: a stray click would call it off.
        if (e.target === e.currentTarget && !waiting) onClose();
      }}
    >
      <form
        ref={formRef}
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-label={`${NAME[kind]} account`}
        tabIndex={-1}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <h2>{NAME[kind]} account</h2>
        <div className="dialog-message" aria-live="polite">
          {waiting ? (
            <Waiting kind={kind} prompt={waiting.prompt} />
          ) : account ? (
            <About kind={kind} account={account} onManage={(url) => void open(url)} />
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
            {primary}
          </button>
        </div>
      </form>
    </div>
  );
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

interface AboutProps {
  kind: ForgeKind;
  account: Account;
  onManage: (url: string) => void;
}

function About({ kind, account, onManage }: AboutProps) {
  if (account.kind === "own") {
    return (
      <>
        Signed in{account.login && <> as {<strong>{account.login}</strong>}</>}. Signing out removes the account from
        this computer. To take back NachoGit's access altogether,{" "}
        <button type="button" className="link" onClick={() => onManage(account.manageUrl)}>
          open its page on {NAME[kind]}
        </button>
      </>
    );
  }
  return (
    <>
      {account.kind === "tool"
        ? `NachoGit is using the account that the ${TOOL[kind]} command-line tool is signed in to. You can sign in here to use another.`
        : "Sign in to see how CI went on your commits."}{" "}
      {ACCESS[kind]} The sign-in is kept in your system's keychain.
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
      return `${name} didn't hear from you in time. Sign in again to start over.`;
    case "cancelled":
      return null;
  }
}
