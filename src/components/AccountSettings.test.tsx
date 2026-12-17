import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, ForgeKind, SignInPrompt, SignInResult } from "../types";

const openUrl = vi.hoisted(() => vi.fn<(url: string) => Promise<void>>(() => Promise.resolve()));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));

let account: Account;
/** The sign-in under way, for a test to carry on. */
let attempt: {
  show: (prompt: SignInPrompt) => void;
  finish: (result: SignInResult) => void;
  fail: (e: string) => void;
};
const cancel = vi.fn();
const signOut = vi.fn(() => Promise.resolve());
vi.mock("../api", () => ({
  forgeAccount: () => Promise.resolve(account),
  signIn: (_kind: string, show: (prompt: SignInPrompt) => void) => {
    const done = new Promise<SignInResult>((finish, fail) => (attempt = { show, finish, fail }));
    return { done, cancel };
  },
  signOut: () => signOut(),
}));
const { AccountSettings } = await import("./AccountSettings");
const { useAccountChanges } = await import("../lib/account");

const OWN: Account = { kind: "own", login: "octo", manageUrl: "https://github.com/settings/nachogit" };
const PROMPT = { code: "WDJB-MJHT", url: "https://github.com/login/device" };

function Changes() {
  return <output>{useAccountChanges()}</output>;
}

function open(kind: ForgeKind = "github") {
  const view = render(
    <>
      <Changes />
      <AccountSettings kind={kind} />
    </>,
  );
  return { user: userEvent.setup(), ...view };
}

const button = (name: string) => screen.findByRole("button", { name });

beforeEach(() => {
  account = { kind: "none" };
  vi.clearAllMocks();
});

describe("AccountSettings", () => {
  it("signs in with a code", async () => {
    const { user, container } = open();
    const before = Number(container.querySelector("output")?.textContent);
    await user.click(await button("Connect GitHub"));
    expect(await screen.findByText("Asking GitHub for a code…")).toBeVisible();
    attempt.show(PROMPT);
    expect(await screen.findByText("WDJB-MJHT")).toBeVisible();
    await user.click(await button("Copy code and open GitHub"));
    expect(openUrl).toHaveBeenCalledWith(PROMPT.url);
    expect(await navigator.clipboard.readText()).toBe("WDJB-MJHT");

    account = OWN;
    attempt.finish({ kind: "done", kept: true });
    expect(await screen.findByText("octo")).toBeVisible();
    expect(screen.getByText("Connected")).toBeVisible();
    // Not on Disconnect, which a second Enter would press.
    await waitFor(() => expect(screen.getByRole("region", { name: "GitHub" })).toHaveFocus());
    // Every tab asks again.
    expect(Number(container.querySelector("output")?.textContent)).toBe(before + 1);
  });

  it("says how a sign-in ended, and lets the user try again", async () => {
    const { user } = open();
    const ends: [SignInResult, RegExp][] = [
      [{ kind: "denied" }, /turned down/],
      [{ kind: "expired" }, /in time/],
      [{ kind: "done", kept: false }, /until you quit/],
    ];
    for (const [result, text] of ends) {
      await user.click(await button("Connect GitHub"));
      attempt.show(PROMPT);
      await screen.findByText("WDJB-MJHT");
      attempt.finish(result);
      expect(await screen.findByText(text)).toBeVisible();
      expect(screen.queryByText("WDJB-MJHT")).toBeNull();
    }
    await user.click(await button("Connect GitHub"));
    attempt.fail("Couldn't sign in to GitHub: no route");
    expect(await screen.findByRole("alert")).toHaveTextContent("no route");
  });

  it("calls the sign-in off when asked to, or when the settings close", async () => {
    const { user, unmount } = open();
    await user.click(await button("Connect GitHub"));
    attempt.show(PROMPT);
    await screen.findByText("WDJB-MJHT");
    await user.click(await button("Cancel"));
    expect(cancel).toHaveBeenCalledTimes(1);
    attempt.finish({ kind: "cancelled" });
    await waitFor(async () => expect(await button("Connect GitHub")).toHaveFocus());

    await user.click(await button("Connect GitHub"));
    unmount();
    expect(cancel).toHaveBeenCalledTimes(2);
  });

  it("signs in to GitLab in the browser, without a code", async () => {
    const { user } = open("gitlab");
    const url = "https://gitlab.com/oauth/authorize?state=made-up";
    await user.click(await button("Connect GitLab"));
    expect(openUrl).not.toHaveBeenCalled();
    attempt.show({ code: null, url });
    expect(await screen.findByText(/approve NachoGit on GitLab/)).toBeVisible();
    expect(openUrl.mock.calls).toEqual([[url]]);
    await user.click(await button("Open GitLab again"));
    expect(openUrl.mock.calls).toEqual([[url], [url]]);
    account = { ...OWN, login: "tanuki" };
    attempt.finish({ kind: "done", kept: true });
    expect(await screen.findByText("tanuki")).toBeVisible();
  });

  it("signs out, and says so when the keychain won't let go", async () => {
    account = OWN;
    const { user } = open();
    signOut.mockRejectedValueOnce("Couldn't remove the sign-in from the keychain: locked");
    await user.click(await button("Disconnect GitHub"));
    expect(await screen.findByRole("alert")).toHaveTextContent("locked");
    await user.click(await button("open its page on GitHub"));
    expect(openUrl).toHaveBeenCalledWith("https://github.com/settings/nachogit");
    let finish = () => {};
    signOut.mockImplementationOnce(() => new Promise<void>((done) => (finish = done)));
    await user.click(await button("Disconnect GitHub"));
    expect(await button("Disconnect GitHub")).toBeDisabled();
    account = { kind: "tool" };
    finish();
    await waitFor(() => expect(screen.getByText(/gh command-line tool/)).toBeVisible());
    expect(screen.queryByText("Connected")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
