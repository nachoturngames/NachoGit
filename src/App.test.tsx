import { StrictMode } from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Folder, RepoSnapshot, WorkingStatus } from "./types";

const snapshot = (path: string): RepoSnapshot => ({
  path,
  name: path.split("/").pop() ?? path,
  headBranch: "main",
  headId: null,
  refs: [],
  stashes: [],
  worktrees: [],
  submodules: [],
  lfs: { patterns: [], state: "unused" },
  commits: [],
  graph: { width: 1, runs: [], bends: [] },
});
const clean: WorkingStatus = {
  staged: [],
  unstaged: [],
  conflicted: [],
  headId: null,
  headBranch: "main",
  upstream: null,
  ahead: 0,
  behind: 0,
  operation: null,
};

const surveyed: Folder = {
  path: "/code/a",
  name: "a",
  kind: "repository",
  main: null,
  branch: "main",
  head: null,
  changes: 0,
  unpushed: 0,
  lastActivity: null,
  verdict: "safe",
  reasons: [],
};

const openRepo = vi.fn((path: string) => Promise.resolve(snapshot(path)));
const launchPath = vi.fn(() => Promise.resolve<string | null>(null));
// The backend resolves a subfolder to its repository's root.
const cancelClone = vi.fn();
const cloneRepo = () => ({ done: new Promise<string>(() => {}), cancel: cancelClone });
const pickNewRepoFolder = vi.fn(() => Promise.resolve<string | null>(null));
const repoRoot = (path: string) => Promise.resolve(path.replace(/\/src$/, ""));
vi.mock("./api", async () => ({
  ...(await import("./test/liveApi")).liveApi,
  INTERNAL_ERROR: "NachoGit hit an internal error",
  cloneRepo,
  launchPath,
  openRepo,
  homeFolder: () => Promise.resolve("/home"),
  pickNewRepoFolder,
  pickRepoFolder: () => Promise.resolve("/code/b/src"),
  repoRoot,
  trackedFiles: () => Promise.resolve({ files: [], truncated: false }),
  workingStatus: () => Promise.resolve(clean),
  listWorktrees: () => Promise.resolve([]),
  listSubmodules: () => Promise.resolve([]),
  logError: vi.fn(),
  surveyFolders: () => Promise.resolve({ parent: "/code", folders: [surveyed] }),
  forgeAccount: () => Promise.resolve({ kind: "none" }),
  gitlabHosts: () => Promise.resolve([]),
}));
type MenuListener = (e: { payload: string }) => void;
const menuListeners = new Set<MenuListener>();
const menu = (payload: string) => act(async () => [...menuListeners].forEach((run) => run({ payload })));
vi.mock("@tauri-apps/api/event", () => ({
  listen: (name: string, run: MenuListener) => {
    if (name === "menu") menuListeners.add(run);
    return Promise.resolve(() => menuListeners.delete(run));
  },
}));
vi.mock("./components/UpdateBanner", () => ({ UpdateBanner: () => null }));
const { default: App } = await import("./App");
const { RepoTab } = await import("./RepoTab");

beforeEach(() => {
  localStorage.clear();
  openRepo.mockClear();
  launchPath.mockResolvedValue(null);
});

const tab = (name: string | RegExp) => screen.findByRole("tab", { name });

describe("App tabs", () => {
  it("reopens the tabs open last time, on the one that was showing", async () => {
    localStorage.setItem("nachogit.openTabs", JSON.stringify({ paths: ["/code/a", "/code/b"], active: 1 }));
    render(<App />);
    expect(await tab("a")).toHaveAttribute("aria-selected", "false");
    expect(await tab("b")).toHaveAttribute("aria-selected", "true");
    await waitFor(() => expect(openRepo).toHaveBeenCalledTimes(2));
  });

  it("switches to the tab that already has a repository instead of opening it twice", async () => {
    const user = userEvent.setup();
    localStorage.setItem("nachogit.openTabs", JSON.stringify({ paths: ["/code/a"], active: 0 }));
    render(<App />);
    await tab("a");
    await waitFor(() => expect(openRepo).toHaveBeenCalledTimes(1));

    await user.click(screen.getByRole("button", { name: "New tab" }));
    expect(await tab("New tab")).toHaveAttribute("aria-selected", "true");
    // The new tab's recent list has /code/a.
    await user.click(await screen.findByRole("button", { name: /\/code\/a$/ }));
    expect(await tab("a")).toHaveAttribute("aria-selected", "true");
    expect(openRepo).toHaveBeenCalledTimes(1);
    expect(screen.getAllByRole("tab")).toHaveLength(2);
  });

  it("opens a subfolder of an open repository in that repository's tab", async () => {
    localStorage.setItem("nachogit.openTabs", JSON.stringify({ paths: ["/code/a", "/code/b"], active: 1 }));
    launchPath.mockResolvedValue("/code/a/src");
    render(<App />);
    expect(await tab("a")).toHaveAttribute("aria-selected", "true");
    await waitFor(() => expect(openRepo).toHaveBeenCalledTimes(2));
    expect(screen.getAllByRole("tab")).toHaveLength(2);
  });

  it("closes tabs from the keyboard, leaving an empty tab after the last", async () => {
    const user = userEvent.setup();
    localStorage.setItem("nachogit.openTabs", JSON.stringify({ paths: ["/code/a", "/code/b"], active: 0 }));
    render(<App />);
    await tab("b");
    await user.keyboard("{Control>}w{/Control}");
    await waitFor(() => expect(screen.getAllByRole("tab")).toHaveLength(1));
    expect(await tab("b")).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{Control>}w{/Control}");
    expect(await tab("New tab")).toHaveAttribute("aria-selected", "true");
    expect(JSON.parse(localStorage.getItem("nachogit.openTabs") ?? "{}")).toEqual({ paths: [], active: 0 });
  });

  it("keeps a tab's clone running through StrictMode's effect replay, and stops it on close", async () => {
    const job = { url: "https://example.com/x.git", parent: "/code", name: "x" };
    const { unmount } = render(
      <StrictMode>
        <RepoTab initial={{ kind: "clone", job }} active route={() => true} onInfo={() => {}} />
      </StrictMode>,
    );
    expect(await screen.findByText(/Cloning/)).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 20));
    expect(cancelClone).not.toHaveBeenCalled();
    unmount();
    await waitFor(() => expect(cancelClone).toHaveBeenCalledTimes(1));
  });
});

describe("App folders", () => {
  beforeEach(() => localStorage.setItem("nachogit.folders", JSON.stringify({ parent: "/code", filter: "" })));

  it("shows them in place of an empty tab, once, and opens one beside them", async () => {
    const user = userEvent.setup();
    localStorage.setItem("nachogit.openTabs", JSON.stringify({ paths: ["/code/b"], active: 0 }));
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "New tab" }));
    await tab("New tab");
    const shown = await screen.findAllByRole("button", { name: "See all folders" });
    await user.click(shown[shown.length - 1]);
    expect(await tab("Folders")).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("tab", { name: "New tab" })).toBeNull();

    await user.click(await screen.findByRole("button", { name: "a" }));
    expect(await tab("a")).toHaveAttribute("aria-selected", "true");
    expect(screen.getAllByRole("tab")).toHaveLength(3);

    // From a repository's tab, it's back to the one there is.
    Element.prototype.scrollIntoView = () => {};
    await waitFor(() => expect(screen.queryByText(/^Opening/)).toBeNull());
    await user.keyboard("{Control>}k{/Control}");
    await user.type(await screen.findByRole("combobox"), "show all folders{Enter}");
    await waitFor(async () => expect(await tab("Folders")).toHaveAttribute("aria-selected", "true"));
    expect(screen.getAllByRole("tab")).toHaveLength(3);
  });

  it("take the Mac menu's commands to open, create and clone", async () => {
    localStorage.setItem("nachogit.openTabs", JSON.stringify({ paths: ["/code/b"], active: 1, folders: 1 }));
    render(<App />);
    expect(await tab("Folders")).toHaveAttribute("aria-selected", "true");
    await menu("open-repository");
    // The folder picked is inside the repository that's open already.
    expect(await tab("b")).toHaveAttribute("aria-selected", "true");
    expect(screen.getAllByRole("tab")).toHaveLength(2);

    await userEvent.click(await tab("Folders"));
    await menu("new-repository");
    expect(await tab("New tab")).toHaveAttribute("aria-selected", "true");
    expect(pickNewRepoFolder).toHaveBeenCalledTimes(1);

    await userEvent.click(await tab("Folders"));
    await menu("clone-repository");
    expect(await screen.findByRole("dialog")).toHaveTextContent(/clone/i);
    expect(screen.getAllByRole("tab")).toHaveLength(4);
  });

  it("are there again next time, where they were", async () => {
    localStorage.setItem("nachogit.openTabs", JSON.stringify({ paths: ["/code/b", "/code/c"], active: 1, folders: 1 }));
    render(<App />);
    expect(await tab("Folders")).toHaveAttribute("aria-selected", "true");
    expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["b", "Folders", "c"]);
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem("nachogit.openTabs") ?? "{}")).toEqual({
        paths: ["/code/b", "/code/c"],
        active: 1,
        folders: 1,
      }),
    );
  });
});

describe("App theme", () => {
  it("switches theme from the command palette and remembers it", async () => {
    const user = userEvent.setup();
    Element.prototype.scrollIntoView = () => {};
    render(<App />);
    await screen.findByRole("button", { name: "Open a repository" });
    expect(document.documentElement.dataset.theme).toBeUndefined();
    // The window may be listening for shortcuts only a moment after the button shows.
    await act(async () => {});

    await user.keyboard("{Control>}k{/Control}");
    await user.type(await screen.findByRole("combobox"), "daylight{Enter}");
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe("daylight"));
    expect(localStorage.getItem("nachogit.theme")).toBe("daylight");

    await user.keyboard("{Control>}k{/Control}");
    await user.type(await screen.findByRole("combobox"), "ember{Enter}");
    await waitFor(() => expect(document.documentElement.dataset.theme).toBeUndefined());
  });
});

describe("App settings", () => {
  it("opens them from the keyboard, the tab bar and the command palette", async () => {
    const user = userEvent.setup();
    Element.prototype.scrollIntoView = () => {};
    render(<App />);
    await screen.findByRole("button", { name: "Open a repository" });
    const dialog = () => screen.queryByRole("dialog", { name: "Settings" });

    await user.keyboard("{Control>},{/Control}");
    expect(dialog()).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(dialog()).toBeNull();

    await user.click(screen.getByRole("button", { name: "Settings" }));
    expect(dialog()).toBeVisible();
    await user.keyboard("{Escape}");
    expect(dialog()).toBeNull();

    await user.keyboard("{Control>}k{/Control}");
    await user.type(await screen.findByRole("combobox"), "sign in to gitlab{Enter}");
    expect(dialog()).toBeVisible();
    await waitFor(() => expect(screen.getByRole("button", { name: "Connect GitLab" })).toHaveFocus());
  });
});
