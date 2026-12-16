import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GitHubAccount, SignInPrompt, SignInResult } from "../types";

const openUrl = vi.hoisted(() => vi.fn<(url: string) => Promise<void>>(() => Promise.resolve()));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));

let account: GitHubAccount;
/** The sign-in under way, for a test to carry on. */
let attempt: {
  show: (prompt: SignInPrompt) => void;
  finish: (result: SignInResult) => void;
  fail: (e: string) => void;
};
const cancel = vi.fn();
const signOutOfGitHub = vi.fn(() => Promise.resolve());
vi.mock("../api", () => ({
  githubAccount: () => Promise.resolve(account),
  signInToGitHub: (show: (prompt: SignInPrompt) => void) => {
    const done = new Promise<SignInResult>((finish, fail) => (attempt = { show, finish, fail }));
    return { done, cancel };
  },
  signOutOfGitHub: () => signOutOfGitHub(),
}));
const { GitHubDialog } = await import("./GitHubDialog");
const { useAccountChanges } = await import("../lib/account");

const OWN: GitHubAccount = { kind: "own", login: "octo", manageUrl: "https://github.com/settings/nachogit" };
const PROMPT = { code: "WDJB-MJHT", url: "https://github.com/login/device" };

function Changes() {
  return <output>{useAccountChanges()}</output>;
}

function open() {
  const onClose = vi.fn();
  const view = render(
    <>
      <Changes />
      <GitHubDialog onClose={onClose} />
    </>,
  );
  return { user: userEvent.setup(), onClose, ...view };
}

const button = (name: string) => screen.findByRole("button", { name });

beforeEach(() => {
  account = { kind: "none" };
  vi.clearAllMocks();
});

describe("GitHubDialog", () => {
  it("signs in with a code", async () => {
    const { user, container } = open();
    const before = Number(container.querySelector("output")?.textContent);
    await user.click(await button("Sign in to GitHub"));
    expect(await button("Copy code and open GitHub")).toBeDisabled();
    attempt.show(PROMPT);
    expect(await screen.findByText("WDJB-MJHT")).toBeVisible();
    await user.click(await button("Copy code and open GitHub"));
    expect(openUrl).toHaveBeenCalledWith(PROMPT.url);
    expect(await navigator.clipboard.readText()).toBe("WDJB-MJHT");

    account = OWN;
    attempt.finish({ kind: "done", kept: true });
    expect(await screen.findByText("octo")).toBeVisible();
    expect(await button("Done")).toHaveFocus();
    // Every tab asks again.
    expect(Number(container.querySelector("output")?.textContent)).toBe(before + 1);
  });

  it("says how a sign-in ended, and lets the user try again", async () => {
    const { user } = open();
    const ends: [SignInResult, RegExp][] = [
      [{ kind: "denied" }, /turned down/],
      [{ kind: "expired" }, /ran out/],
      [{ kind: "done", kept: false }, /until you quit/],
    ];
    for (const [result, text] of ends) {
      await user.click(await button("Sign in to GitHub"));
      attempt.show(PROMPT);
      await screen.findByText("WDJB-MJHT");
      attempt.finish(result);
      expect(await screen.findByText(text)).toBeVisible();
      expect(screen.queryByText("WDJB-MJHT")).toBeNull();
    }
    await user.click(await button("Sign in to GitHub"));
    attempt.fail("Couldn't sign in to GitHub: no route");
    expect(await screen.findByRole("alert")).toHaveTextContent("no route");
  });

  it("calls the sign-in off when it's closed", async () => {
    const { user, onClose, unmount } = open();
    await user.click(await button("Sign in to GitHub"));
    attempt.show(PROMPT);
    await screen.findByText("WDJB-MJHT");
    // A stray click beside it doesn't lose the code.
    await user.click(document.querySelector(".dialog-backdrop") as Element);
    expect(onClose).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalled();
    unmount();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("signs out, and says so when the keychain won't let go", async () => {
    account = OWN;
    const { user } = open();
    signOutOfGitHub.mockRejectedValueOnce("Couldn't remove the sign-in from the keychain: locked");
    await user.click(await button("Sign out"));
    expect(await screen.findByRole("alert")).toHaveTextContent("locked");
    await user.click(await button("open its page on GitHub"));
    expect(openUrl).toHaveBeenCalledWith("https://github.com/settings/nachogit");
    let finish = () => {};
    signOutOfGitHub.mockImplementationOnce(() => new Promise<void>((done) => (finish = done)));
    await user.click(await button("Sign out"));
    expect(await button("Sign out")).toBeDisabled();
    account = { kind: "gh" };
    finish();
    await waitFor(() => expect(screen.getByText(/gh command-line tool/)).toBeVisible());
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
