import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RepoSnapshot, SearchKind, WorkingStatus } from "./types";

const commit = (id: string, summary: string) => ({
  id,
  summary,
  author: "Ana",
  time: 0,
  col: 0,
  color: 0,
  merge: false,
});
const snapshot: RepoSnapshot = {
  path: "/code/app",
  name: "app",
  headBranch: "main",
  headId: "c1",
  refs: [{ name: "refs/heads/main", short: "main", kind: "local", target: "c1" }],
  stashes: [],
  worktrees: [],
  submodules: [],
  lfs: { patterns: [], state: "unused" },
  commits: [commit("c1", "Third"), commit("c2", "Second quokka"), commit("c3", "First")],
  graph: { width: 1, runs: [], bends: [] },
};
const status: WorkingStatus = {
  staged: [],
  unstaged: [],
  conflicted: [],
  headId: "c1",
  headBranch: "main",
  upstream: null,
  ahead: 0,
  behind: 0,
  operation: null,
};

/** A search git was asked for, to answer by hand. */
interface Search {
  query: string;
  kind: SearchKind;
  found: (ids: string[]) => void;
  finish: () => void;
  fail: (why: string) => void;
  cancel: ReturnType<typeof vi.fn>;
}
let searches: Search[] = [];
const searchCommits = (_path: string, query: string, kind: SearchKind, found: (ids: string[]) => void) => {
  let finish = () => {};
  let fail: (why: string) => void = () => {};
  const done = new Promise<void>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  const search = { query, kind, found, finish, fail, cancel: vi.fn(() => finish()) };
  searches.push(search);
  return { done, cancel: search.cancel };
};

vi.mock("./api", async () => ({
  ...(await import("./test/liveApi")).liveApi,
  INTERNAL_ERROR: "NachoGit hit an internal error",
  openRepo: () => Promise.resolve(snapshot),
  workingStatus: () => Promise.resolve(status),
  listWorktrees: () => Promise.resolve([]),
  listSubmodules: () => Promise.resolve([]),
  lfsInfo: () => Promise.resolve(snapshot.lfs),
  homeFolder: () => Promise.resolve("/home"),
  commitDetails: () => new Promise(() => {}),
  trackedFiles: () => Promise.resolve({ files: [], truncated: false }),
  logError: vi.fn(),
  searchCommits,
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
  searches = [];
});

async function openTab() {
  const tab = render(
    <RepoTab initial={{ kind: "open", path: "/code/app" }} active route={() => true} onInfo={() => {}} />,
  );
  await screen.findByRole("button", { name: "Command palette" });
  await waitFor(() => expect(document.querySelector(".loading-overlay")).toBeNull());
  return tab;
}
const field = () => document.querySelector<HTMLInputElement>(".search input")!;
const count = () => document.querySelector(".search-count")?.textContent;
const strip = () => screen.getByRole("status", { name: "Commit search" });
const type = (value: string) => fireEvent.change(field(), { target: { value } });

describe("commit search", () => {
  it("matches what's in memory at once, then adds what git finds in whole messages", async () => {
    await openTab();
    expect(screen.queryByRole("status", { name: "Commit search" })).toBeNull();
    type("quokka");
    expect(count()).toBe("1 found");
    await waitFor(() => expect(searches).toHaveLength(1));
    expect(searches[0]).toMatchObject({ query: "quokka", kind: "message" });
    act(() => searches[0].found(["c2", "c3", "elsewhere"]));
    await waitFor(() => expect(count()).toBe("2 found"));
    await act(async () => searches[0].finish());
    expect(strip()).toHaveTextContent("Searched messages, authors and IDs");
  });

  it("asks git once typing pauses, and stops a search that's out of date", async () => {
    await openTab();
    type("q");
    type("qu");
    type("quo");
    await waitFor(() => expect(searches).toHaveLength(1));
    expect(searches[0].query).toBe("quo");
    type("quok");
    expect(searches[0].cancel).toHaveBeenCalled();
    // What it still says is ignored.
    act(() => searches[0].found(["c1", "c3"]));
    await waitFor(() => expect(searches).toHaveLength(2));
    await act(async () => searches[1].finish());
    expect(count()).toBe("1 found");
  });

  it("stays on the same match when more turn up above it", async () => {
    await openTab();
    type("quokka");
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(count()).toBe("1/1");
    await waitFor(() => expect(searches).toHaveLength(1));
    act(() => searches[0].found(["c1"]));
    await waitFor(() => expect(count()).toBe("2/2"));
  });

  it("searches changed code only when asked, and can be stopped", async () => {
    const user = userEvent.setup();
    await openTab();
    type("quokka");
    await waitFor(() => expect(searches).toHaveLength(1));
    await user.click(within(strip()).getByRole("button", { name: "Search changed code" }));
    expect(searches[0].cancel).toHaveBeenCalled();
    expect(searches[1]).toMatchObject({ query: "quokka", kind: "code" });
    // The message that matches isn't one of these.
    expect(count()).toBe("None");
    act(() => searches[1].found(["c3"]));
    await waitFor(() => expect(strip()).toHaveTextContent("1 commit so far"));
    // Found just before Stop, so not shown yet.
    act(() => searches[1].found(["c1"]));
    await user.click(within(strip()).getByRole("button", { name: "Stop" }));
    expect(searches[1].cancel).toHaveBeenCalled();
    expect(strip()).toHaveTextContent("Stopped early. 2 commits found that added or removed quokka");
    await user.click(within(strip()).getByRole("button", { name: "Back to messages" }));
    expect(count()).toBe("1 found");
    await waitFor(() => expect(searches).toHaveLength(3));
    expect(searches[2].kind).toBe("message");
  });

  it("leaves a code search when the text changes or the tab closes", async () => {
    const user = userEvent.setup();
    const { unmount } = await openTab();
    type("quokka");
    await user.click(within(strip()).getByRole("button", { name: "Search changed code" }));
    type("quokk");
    expect(searches[0].cancel).toHaveBeenCalled();
    expect(count()).toBe("1 found");
    await waitFor(() => expect(searches).toHaveLength(2));
    unmount();
    expect(searches[1].cancel).toHaveBeenCalled();
  });

  it("says why a search failed", async () => {
    const user = userEvent.setup();
    await openTab();
    type("quokka");
    await user.click(within(strip()).getByRole("button", { name: "Search changed code" }));
    await act(async () => searches[0].fail("bad object"));
    expect(strip()).toHaveTextContent("Couldn't search changed code: bad object");
    expect(within(strip()).getByRole("button", { name: "Search again" })).toBeInTheDocument();
  });

  it("asks for the text from the palette", async () => {
    const user = userEvent.setup();
    await openTab();
    await user.click(screen.getByRole("button", { name: "Command palette" }));
    await user.keyboard("changed code{Enter}");
    const dialog = await screen.findByRole("dialog", { name: "Search changed code" });
    await user.type(within(dialog).getByRole("textbox"), "old_name{Enter}");
    await waitFor(() => expect(searches[searches.length - 1]).toMatchObject({ query: "old_name", kind: "code" }));
    expect(field().value).toBe("old_name");
  });
});
