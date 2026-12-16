import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountPage, SignInPrompt } from "../types";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: () => Promise.resolve() }));
const cancel = vi.fn();
let prompt: (p: SignInPrompt) => void;
vi.mock("../api", () => ({
  listEditors: () =>
    Promise.resolve([
      { id: "vscode", name: "VS Code" },
      { id: "zed", name: "Zed" },
    ]),
  logError: vi.fn(),
  forgeAccount: () => Promise.resolve({ kind: "none" }),
  gitlabHosts: () => Promise.resolve([]),
  signIn: (_kind: string, show: (p: SignInPrompt) => void) => {
    prompt = show;
    return { done: new Promise(() => {}), cancel };
  },
}));
const { SettingsDialog } = await import("./SettingsDialog");
const { autoFetchMinutes } = await import("../lib/autoFetch");
const { diffLayout } = await import("../lib/diffLayout");
const { ThemeContext } = await import("../lib/theme");

const setChoice = vi.fn();
function open(page?: AccountPage) {
  const onClose = vi.fn();
  const view = render(
    <ThemeContext.Provider value={{ choice: "ember", theme: "ember", setChoice }}>
      <SettingsDialog page={page} onClose={onClose} />
    </ThemeContext.Provider>,
  );
  return { user: userEvent.setup(), onClose, ...view };
}
const backdrop = () => document.querySelector(".dialog-backdrop") as Element;

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
});

describe("SettingsDialog", () => {
  it("lists the integrations, and applies the other settings at once", async () => {
    const { user, onClose } = open();
    expect(screen.getByRole("dialog", { name: "Settings" })).toHaveFocus();
    expect(await screen.findByRole("button", { name: "Connect GitHub" })).toBeVisible();
    expect(await screen.findByRole("button", { name: "Connect GitLab" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Add a self-hosted GitLab" })).toBeVisible();

    await user.selectOptions(screen.getByLabelText("Theme"), "Daylight (light)");
    expect(setChoice).toHaveBeenCalledWith("daylight");
    const editor = await screen.findByLabelText("Open files in");
    expect(editor).toHaveDisplayValue("VS Code");
    await user.selectOptions(editor, "Zed");
    expect(editor).toHaveDisplayValue("Zed");
    expect(localStorage.getItem("nachogit.editor")).toBe("zed");
    await user.selectOptions(screen.getByLabelText("Fetch in the background"), "Every 15 minutes");
    expect(autoFetchMinutes()).toBe(15);
    await user.selectOptions(screen.getByLabelText("Show diffs"), "Side by side");
    expect(diffLayout()).toBe("split");

    await user.click(backdrop());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("starts at the account it was opened for, and gives the focus back", async () => {
    const opener = document.body.appendChild(document.createElement("button"));
    opener.focus();
    const { unmount } = open("gitlab");
    const connect = await screen.findByRole("button", { name: "Connect GitLab" });
    await vi.waitFor(() => expect(connect).toHaveFocus());
    unmount();
    expect(opener).toHaveFocus();
    opener.remove();
    open("token");
    expect(screen.getByLabelText("Address")).toHaveFocus();
  });

  it("keeps a sign-in through a stray click, and the focus where the user took it", async () => {
    const { user, onClose } = open();
    await user.click(await screen.findByRole("button", { name: "Connect GitHub" }));
    const theme = screen.getByLabelText("Theme");
    theme.focus();
    prompt({ code: "WDJB-MJHT", url: "https://github.com/login/device" });
    expect(await screen.findByText("WDJB-MJHT")).toBeVisible();
    expect(theme).toHaveFocus();
    await user.click(backdrop());
    expect(onClose).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps a typed token through a stray click", async () => {
    const { user, onClose } = open("token");
    await user.type(screen.getByLabelText("Access token"), "made-up");
    await user.click(backdrop());
    expect(onClose).not.toHaveBeenCalled();
  });
});
