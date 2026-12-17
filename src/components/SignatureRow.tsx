import { useEffect, useState } from "react";
import { commitSignature } from "../api";
import type { Signature } from "../types";

const STATES: Record<Signature["state"], { text: string; tone: "good" | "bad" | "muted"; title: string }> = {
  good: { text: "Verified", tone: "good", title: "It matches the commit, by a key you trust." },
  untrusted: {
    text: "Matches, key not trusted",
    tone: "muted",
    title: "It matches the commit, but nothing here says the key belongs to who it claims.",
  },
  expired: { text: "Matches, but expired", tone: "muted", title: "The signature or its key has expired." },
  revoked: { text: "Key revoked", tone: "bad", title: "The key it was signed with has been revoked." },
  bad: { text: "Doesn't match the commit", tone: "bad", title: "The commit isn't what was signed." },
  refused: {
    text: "Signature not accepted",
    tone: "bad",
    title: "The commit isn't what was signed, or its key has been revoked or isn't allowed to sign commits.",
  },
  unchecked: {
    text: "Signed, not checked",
    tone: "muted",
    title: "The key isn't known here, or git isn't set up to check this kind of signature.",
  },
};

interface Props {
  repoPath: string;
  id: string;
  /** Changes when it should be checked again: whom to trust may have changed. */
  version: unknown;
}

/** Whether a signed commit's signature checks out, as a row of its details. */
export function SignatureRow({ repoPath, id, version }: Props) {
  const [signature, setSignature] = useState<Signature | null>(null);
  useEffect(() => {
    let current = true;
    commitSignature(repoPath, id)
      .catch((): Signature => ({ state: "unchecked", signer: null, key: null }))
      .then((s) => current && setSignature(s));
    return () => {
      current = false;
    };
  }, [repoPath, id, version]);

  const state = signature && STATES[signature.state];
  return (
    <>
      <dt>Signature</dt>
      <dd title={state ? state.title + (signature.key ? `\n${signature.key}` : "") : undefined}>
        {state ? (
          <span className={`signature ${state.tone}`}>{state.text}</span>
        ) : (
          <span className="muted">Checking…</span>
        )}{" "}
        {signature?.signer && <span className="muted">· {signature.signer}</span>}
      </dd>
    </>
  );
}
