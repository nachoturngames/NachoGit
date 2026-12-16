import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { NewPull, PullDraft, PullTarget } from "../types";
import { PullRequestDialog } from "./PullRequestDialog";

const target = (owner: string, rest: Partial<PullTarget> = {}): PullTarget => ({
  project: `github.com/${owner}/repo`,
  bases: ["main", "next"],
  base: "main",
  from: null,
  browserOnly: false,
  ...rest,
});

function open(rest: Partial<PullDraft> = {}, outcome: string | void = undefined) {
  const draft: PullDraft = {
    kind: "github",
    branch: "fix",
    targets: [target("team", { from: "fix" })],
    title: "Fix it",
    body: "",
    push: null,
    ...rest,
  };
  const onCreate = vi.fn<(pull: NewPull) => Promise<string | void>>(() => Promise.resolve(outcome));
  const onBrowser = vi.fn<(target: string, base: string) => Promise<string | void>>(() => Promise.resolve());
  const onClose = vi.fn();
  render(<PullRequestDialog draft={draft} onCreate={onCreate} onBrowser={onBrowser} onClose={onClose} />);
  return { user: userEvent.setup(), onCreate, onBrowser, onClose };
}

describe("PullRequestDialog", () => {
  it("creates one with what was typed", async () => {
    const { user, onCreate, onClose } = open({ push: { remote: "origin", commits: 2, isNew: false } });
    expect(screen.getByText(/2 commits aren't on/)).toBeInTheDocument();
    await user.type(screen.getByRole("textbox", { name: "Description" }), "Why");
    await user.click(screen.getByRole("checkbox", { name: "Create it as a draft" }));
    const base = screen.getByRole("combobox", { name: "Into" });
    await user.clear(base);
    await user.type(base, "next");
    await user.click(screen.getByRole("button", { name: "Push and create" }));
    expect(onCreate).toHaveBeenCalledWith({
      target: "github.com/team/repo",
      title: "Fix it",
      body: "Why",
      base: "next",
      draft: true,
    });
    expect(onClose).toHaveBeenCalled();
  });

  it("keeps what was typed when it fails", async () => {
    const { user, onClose } = open({}, "github.com says: no");
    await user.type(screen.getByRole("textbox", { name: "Description" }), "Why");
    await user.click(screen.getByRole("button", { name: "Create" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("github.com says: no");
    expect(screen.getByRole("textbox", { name: "Description" })).toHaveValue("Why");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("doesn't lose what was changed to a stray click", async () => {
    const { user, onClose } = open();
    const backdrop = screen.getByRole("dialog").parentElement!;
    const draft = screen.getByRole("checkbox", { name: "Create it as a draft" });
    await user.click(draft);
    await user.click(backdrop);
    expect(onClose).not.toHaveBeenCalled();
    await user.click(draft);
    await user.click(backdrop);
    expect(onClose).toHaveBeenCalled();
  });

  it("takes the focus when there's no title to write", () => {
    open({ targets: [target("team", { browserOnly: true })] });
    expect(screen.getByRole("dialog")).toHaveFocus();
  });

  it("won't put a branch into itself", async () => {
    const { user, onBrowser } = open();
    const base = screen.getByRole("combobox", { name: "Into" });
    await user.clear(base);
    await user.type(base, "fix");
    expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("Pick another branch");
    await user.clear(base);
    await user.type(base, "next");
    await user.click(screen.getByRole("button", { name: "Write it on GitHub instead" }));
    expect(onBrowser).toHaveBeenCalledWith("github.com/team/repo", "next");
  });

  it("goes to the browser for what GitLab only allows there", async () => {
    const targets = [target("team", { browserOnly: true, base: "trunk" }), target("me", { from: "fix" })];
    const { user, onBrowser, onCreate } = open({ kind: "gitlab", targets });
    expect(screen.queryByRole("textbox", { name: "Title" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Open GitLab" }));
    expect(onBrowser).toHaveBeenCalledWith("github.com/team/repo", "trunk");
    await user.selectOptions(screen.getByRole("combobox", { name: "In" }), "github.com/me/repo");
    await user.click(screen.getByRole("button", { name: "Create" }));
    expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ target: "github.com/me/repo", base: "main" }));
  });
});
