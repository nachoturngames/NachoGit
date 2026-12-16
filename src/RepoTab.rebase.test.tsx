import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Integration, RebasePlan, RepoSnapshot, WorkingStatus } from "./types";

const row = (id: string, summary: string) => ({ id, summary, author: "Ana", time: 0, col: 0, color: 0, merge: false });
const snapshot: RepoSnapshot = {
  path: "/repo",
  name: "repo",
  headBranch: "main",
  headId: "c3",
  refs: [{ name: "refs/heads/main", short: "main", kind: "local", target: "c3" }],
  stashes: [],
  worktrees: [],
  submodules: [],
  lfs: { patterns: [], state: "unused" },
  commits: [row("c3", "Third"), row("c2", "Second"), row("c1", "First")],
  graph: { width: 1, runs: [], bends: [] },
};
const clean: WorkingStatus = {
  staged: [],
  unstaged: [],
  conflicted: [],
  headId: "c3",
  headBranch: "main",
  upstream: null,
  ahead: 0,
  behind: 0,
  operation: null,
};
let status = clean;
const plan: RebasePlan = {
  branch: "main",
  base: "c1",
  baseSummary: "First",
  commits: [
    { id: "c2", summary: "Second", message: "Second", author: "Ana", time: 0 },
    { id: "c3", summary: "Third", message: "Third", author: "Ana", time: 0 },
  ],
};
const rebasePlan = vi.fn<(...args: unknown[]) => Promise<RebasePlan>>(() => Promise.resolve(plan));
const rebaseInteractive = vi.fn<(...args: unknown[]) => Promise<Integration>>(() =>
  Promise.resolve({ outcome: { kind: "rebased" }, step: null }),
);
vi.mock("./api", async () => ({
  ...(await import("./test/liveApi")).liveApi,
  INTERNAL_ERROR: "NachoGit hit an internal error",
  openRepo: () => Promise.resolve(snapshot),
  workingStatus: () => Promise.resolve(status),
  rebasePlan,
  rebaseInteractive,
  homeFolder: () => Promise.resolve("/home"),
  commitDetails: () => new Promise(() => {}),
  logError: vi.fn(),
}));
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    disconnect() {}
  },
);
HTMLCanvasElement.prototype.getContext = () => null;
Element.prototype.scrollIntoView = () => {};
const { RepoTab } = await import("./RepoTab");

beforeEach(() => {
  vi.clearAllMocks();
  status = clean;
});

async function openRepo() {
  render(<RepoTab initial={{ kind: "open", path: "/repo" }} active route={() => true} onInfo={() => {}} />);
  await screen.findByText("First");
  await waitFor(() => expect(document.querySelector(".loading-overlay")).toBeNull());
}

async function menuFor(user: ReturnType<typeof userEvent.setup>, summary: string) {
  await user.pointer({ keys: "[MouseRight]", target: screen.getByText(summary) });
  return within(await screen.findByRole("menu"));
}

describe("editing commits", () => {
  it("opens the editor from a commit's menu and runs the rebase", async () => {
    const user = userEvent.setup();
    await openRepo();
    const menu = await menuFor(user, "First");
    await user.click(menu.getByRole("menuitem", { name: "Edit commits after this one…" }));
    expect(rebasePlan).toHaveBeenCalledWith("/repo", "c1");
    const dialog = await screen.findByRole("dialog", { name: "Edit commits on main" });
    await user.selectOptions(within(dialog).getByRole("combobox", { name: "What to do with Third" }), "squash");
    await user.click(within(dialog).getByRole("button", { name: "Start rebase" }));
    await waitFor(() =>
      expect(rebaseInteractive).toHaveBeenCalledWith("/repo", "main", "c1", [
        { id: "c2", action: "pick", message: null },
        { id: "c3", action: "squash", message: null },
      ]),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens the list for the latest commit asked for, not the one answered last", async () => {
    const user = userEvent.setup();
    let answerFirst: (p: RebasePlan) => void = () => {};
    rebasePlan.mockImplementationOnce(() => new Promise((resolve) => (answerFirst = resolve)));
    const later: RebasePlan = { ...plan, base: "c2", baseSummary: "Second", commits: plan.commits.slice(1) };
    rebasePlan.mockImplementationOnce(() => Promise.resolve(later));
    await openRepo();
    await user.click((await menuFor(user, "First")).getByRole("menuitem", { name: "Edit commits after this one…" }));
    await user.click((await menuFor(user, "Second")).getByRole("menuitem", { name: "Edit commits after this one…" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit commits on main" });
    answerFirst(plan);
    await new Promise((r) => setTimeout(r, 0));
    expect(within(dialog).getAllByRole("listitem")).toHaveLength(1);
    await user.selectOptions(within(dialog).getByRole("combobox", { name: "What to do with Third" }), "drop");
    await user.click(within(dialog).getByRole("button", { name: "Start rebase" }));
    await waitFor(() =>
      expect(rebaseInteractive).toHaveBeenCalledWith("/repo", "main", "c2", [
        { id: "c3", action: "drop", message: null },
      ]),
    );
  });

  it("can't edit after the newest commit", async () => {
    const user = userEvent.setup();
    await openRepo();
    const menu = await menuFor(user, "Third");
    expect(menu.getByRole("menuitem", { name: "Edit commits after this one…" })).toBeDisabled();
  });

  it("asks to stash uncommitted changes first", async () => {
    const user = userEvent.setup();
    status = { ...clean, unstaged: [{ path: "a.txt", status: "modified", oldPath: null }] } as WorkingStatus;
    await openRepo();
    const menu = await menuFor(user, "First");
    await user.click(menu.getByRole("menuitem", { name: "Edit commits after this one…" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("You have uncommitted changes");
    expect(within(alert).getByRole("button", { name: "Stash changes…" })).toBeInTheDocument();
    expect(rebasePlan).not.toHaveBeenCalled();
  });
});
