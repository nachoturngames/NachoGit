import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Comparison, RepoSnapshot, WorkingStatus } from "./types";

const row = (id: string, summary: string) => ({ id, summary, author: "Ana", time: 0, col: 0, color: 0, merge: false });
const snapshot: RepoSnapshot = {
  path: "/code/app",
  name: "app",
  headBranch: "main",
  headId: "c2",
  refs: [
    { name: "refs/heads/main", short: "main", kind: "local", target: "c2" },
    { name: "refs/heads/dev", short: "dev", kind: "local", target: "c3" },
  ],
  stashes: [],
  worktrees: [],
  submodules: [],
  lfs: { patterns: [], state: "unused" },
  commits: [row("c3", "on dev"), row("c2", "on main"), row("c1", "first")],
  graph: { width: 1, runs: [], bends: [] },
};
const status: WorkingStatus = {
  staged: [],
  unstaged: [],
  conflicted: [],
  headId: "c2",
  headBranch: "main",
  upstream: null,
  ahead: 0,
  behind: 0,
  operation: null,
};
const comparison: Comparison = {
  from: "c1",
  to: "c3",
  unrelated: false,
  shallow: false,
  commits: [{ id: "c3", summary: "on dev", author: "Ana", time: 0 }],
  ahead: 1,
  behind: 2,
  files: [{ path: "src/b.ts", oldPath: "src/a.ts", status: "renamed" }],
};
const compare = vi.fn<(...args: unknown[]) => Promise<Comparison>>();
const rangeFileDiff = vi.fn<(...args: unknown[]) => Promise<unknown>>(() => new Promise(() => {}));
vi.mock("./api", async () => ({
  ...(await import("./test/liveApi")).liveApi,
  INTERNAL_ERROR: "NachoGit hit an internal error",
  openRepo: () => Promise.resolve(snapshot),
  workingStatus: () => Promise.resolve(status),
  compare,
  rangeFileDiff,
  listWorktrees: () => Promise.resolve([]),
  listSubmodules: () => Promise.resolve([]),
  lfsInfo: () => Promise.resolve(snapshot.lfs),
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
  compare.mockResolvedValue(comparison);
});

async function refMenu(name: string) {
  const user = userEvent.setup();
  render(<RepoTab initial={{ kind: "open", path: "/code/app" }} active route={() => true} onInfo={() => {}} />);
  const sidebar = await waitFor(() => {
    const el = document.querySelector<HTMLElement>(".sidebar");
    if (!el) throw new Error("no sidebar yet");
    return el;
  });
  await user.pointer({ keys: "[MouseRight]", target: within(sidebar).getByText(name) });
  return user;
}

describe("comparing", () => {
  it("shows what a branch has that the one checked out doesn't", async () => {
    const user = await refMenu("dev");
    await user.click(screen.getByRole("menuitem", { name: "Compare with main" }));
    const panel = await screen.findByRole("complementary", { name: "Comparison" });
    expect(compare).toHaveBeenLastCalledWith("/code/app", "refs/heads/main", "refs/heads/dev", false);
    expect(await within(panel).findByRole("heading", { name: /^1 commit ?\(2 the other way\)$/ })).toBeVisible();

    await user.click(within(panel).getByTitle("src/a.ts → src/b.ts"));
    expect(rangeFileDiff).toHaveBeenCalledWith("/code/app", "c1", "c3", "src/b.ts", "src/a.ts", false);

    await user.click(within(panel).getByRole("button", { name: "Swap sides" }));
    await waitFor(() =>
      expect(compare).toHaveBeenLastCalledWith("/code/app", "refs/heads/dev", "refs/heads/main", false),
    );
    await user.click(within(panel).getByRole("checkbox"));
    await waitFor(() =>
      expect(compare).toHaveBeenLastCalledWith("/code/app", "refs/heads/dev", "refs/heads/main", true),
    );

    // Going to one of its commits keeps it; closing it doesn't.
    await user.click(within(panel).getByRole("button", { name: /on dev/ }));
    expect(screen.getByRole("complementary", { name: "Comparison" })).toBeVisible();
    await user.click(within(panel).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("complementary", { name: "Comparison" })).toBeNull();
  });

  it("asks what else to compare with, and says when there's no such thing", async () => {
    const user = await refMenu("main");
    await user.click(screen.getByRole("menuitem", { name: "Compare with…" }));
    const dialog = await screen.findByRole("dialog", { name: "Compare main" });
    compare.mockRejectedValueOnce('there\'s no branch, tag or commit "nope" here');
    const input = within(dialog).getByRole("combobox");
    await user.type(input, "nope{Enter}");
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("there's no branch");
    await user.clear(input);
    await user.type(input, "dev{Enter}");
    expect(await screen.findByRole("complementary", { name: "Comparison" })).toBeVisible();
    expect(compare).toHaveBeenLastCalledWith("/code/app", "refs/heads/dev", "refs/heads/main", false);
  });
});
