import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RepoSnapshot, WorkingStatus } from "./types";

const snapshot = (path: string): RepoSnapshot => ({
  path,
  name: path.split("/").pop() ?? path,
  headBranch: "main",
  headId: null,
  refs: [],
  stashes: [],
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
};

const openRepo = vi.fn((path: string) => Promise.resolve(snapshot(path)));
vi.mock("./api", () => ({
  INTERNAL_ERROR: "NachoGit hit an internal error",
  launchPath: () => Promise.resolve(null),
  openRepo,
  workingStatus: () => Promise.resolve(clean),
  logError: vi.fn(),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: () => Promise.resolve(() => {}) }));
vi.mock("./components/UpdateBanner", () => ({ UpdateBanner: () => null }));
const { default: App } = await import("./App");

beforeEach(() => {
  localStorage.clear();
  openRepo.mockClear();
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
});
