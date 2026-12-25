import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Folder, FolderSurvey } from "../types";

const surveyFolders = vi.fn<(parent: string, filter: string) => Promise<FolderSurvey>>();
const pickParentFolder = vi.fn<() => Promise<string | null>>();
const fetchInBackground = vi.fn<(path: string) => { done: Promise<void>; cancel: () => void }>();
vi.mock("../api", () => ({ surveyFolders, pickParentFolder, fetchInBackground, pickRepoFolder: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: () => Promise.resolve(() => {}) }));
const { FoldersTab } = await import("./FoldersTab");

const folder = (name: string, rest: Partial<Folder> = {}): Folder => ({
  path: `/code/${name}`,
  name,
  kind: "repository",
  main: null,
  branch: "main",
  head: "a".repeat(40),
  changes: 0,
  unpushed: 0,
  lastActivity: 1_700_000_000,
  verdict: "safe",
  reasons: ["Every branch is in origin/main"],
  ...rest,
});
const found: FolderSurvey = {
  parent: "/code",
  folders: [
    folder("app", { changes: 3, unpushed: 2, verdict: "work", reasons: ["3 uncommitted changes", "1 stash"] }),
    folder("app-side", { kind: "worktree", main: "/code/app", branch: null, reasons: ["Its commit is on a branch"] }),
    folder("lib"),
    folder("notes", { kind: "plain" }),
    folder("torn", { kind: "broken", verdict: "check", reasons: ["Its repository is gone"] }),
  ],
};

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("nachogit.folders", JSON.stringify({ parent: "/code", filter: "" }));
  surveyFolders.mockReset().mockResolvedValue(found);
  pickParentFolder.mockReset();
  fetchInBackground.mockReset().mockReturnValue({ done: Promise.resolve(), cancel: () => {} });
});

const row = async (name: string) => (await screen.findByText(name)).closest("tr") as HTMLElement;

describe("FoldersTab", () => {
  it("asks for a folder first, and remembers it", async () => {
    localStorage.clear();
    pickParentFolder.mockResolvedValue("/code");
    render(<FoldersTab active onOpen={() => {}} onAsk={() => {}} />);
    expect(surveyFolders).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Choose a folder" }));
    expect(await row("lib")).toBeVisible();
    expect(surveyFolders).toHaveBeenLastCalledWith("/code", "");
    expect(JSON.parse(localStorage.getItem("nachogit.folders") ?? "")).toEqual({ parent: "/code", filter: "" });
  });

  it("says what each folder has going on and why it can or can't go", async () => {
    render(<FoldersTab active onOpen={() => {}} onAsk={() => {}} />);
    const app = within(await row("app"));
    expect(app.getByText("Has work")).toBeVisible();
    expect(app.getByText("3 uncommitted changes")).toBeVisible();
    expect(app.getByText("+1 more")).toBeVisible();
    expect(app.getByTitle(/^3 uncommitted changes\s1 stash$/)).toBeVisible();
    expect(app.getByRole("cell", { name: "3" })).toBeVisible();
    expect(app.getByRole("cell", { name: "2" })).toBeVisible();
    expect(within(await row("app-side")).getByText("detached at aaaaaaa")).toBeVisible();
    // It has no counts to show, and can't be opened.
    const torn = within(await row("torn"));
    expect(torn.getAllByText("—")).toHaveLength(2);
    expect(torn.queryByRole("button")).toBeNull();
    expect(screen.getByText("1 folder isn't a repository")).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("2 safe to delete1 check first1 has work");
  });

  it("opens a folder", async () => {
    const onOpen = vi.fn();
    render(<FoldersTab active onOpen={onOpen} onAsk={() => {}} />);
    await userEvent.click(await screen.findByRole("button", { name: "app-side" }));
    expect(onOpen).toHaveBeenCalledWith("/code/app-side");
  });

  it("looks again when it's shown again, but not while it's hidden", async () => {
    const { rerender } = render(<FoldersTab active={false} onOpen={() => {}} onAsk={() => {}} />);
    expect(surveyFolders).not.toHaveBeenCalled();
    rerender(<FoldersTab active onOpen={() => {}} onAsk={() => {}} />);
    await row("lib");
    rerender(<FoldersTab active={false} onOpen={() => {}} onAsk={() => {}} />);
    rerender(<FoldersTab active onOpen={() => {}} onAsk={() => {}} />);
    await waitFor(() => expect(surveyFolders).toHaveBeenCalledTimes(2));
  });

  it("filters once typing stops, and shows only the newest answer", async () => {
    render(<FoldersTab active onOpen={() => {}} onAsk={() => {}} />);
    await row("lib");
    let late: (found: FolderSurvey) => void = () => {};
    surveyFolders.mockImplementation((_parent, filter) =>
      filter === "l" ? new Promise((done) => (late = done)) : Promise.resolve({ ...found, folders: [folder("lib2")] }),
    );
    const filter = screen.getByRole("searchbox");
    await userEvent.type(filter, "l");
    await waitFor(() => expect(surveyFolders).toHaveBeenLastCalledWith("/code", "l"));
    await userEvent.type(filter, "ib*");
    expect(await row("lib2")).toBeVisible();
    expect(surveyFolders).toHaveBeenCalledTimes(3);
    await act(async () => late(found));
    expect(screen.queryByText("app")).toBeNull();
  });

  it("clears what it showed when it can't look any more", async () => {
    render(<FoldersTab active onOpen={() => {}} onAsk={() => {}} />);
    await row("lib");
    surveyFolders.mockRejectedValue("couldn't look in /code");
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("couldn't look in /code");
    expect(screen.queryByText("lib")).toBeNull();
  });

  it("fetches each repository once, names those it couldn't, and looks again", async () => {
    fetchInBackground.mockImplementation((path) => ({
      done: path === "/code/lib" ? Promise.reject("no access") : Promise.resolve(),
      cancel: () => {},
    }));
    render(<FoldersTab active onOpen={() => {}} onAsk={() => {}} />);
    await row("lib");
    await userEvent.click(screen.getByRole("button", { name: "Fetch all" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't fetch lib. What's shown for it may be");
    expect(fetchInBackground.mock.calls.map(([path]) => path)).toEqual(["/code/app", "/code/lib"]);
    expect(surveyFolders).toHaveBeenCalledTimes(2);
  });

  it("doesn't blame another folder's repositories for a fetch that failed", async () => {
    let fail: (why: string) => void = () => {};
    fetchInBackground.mockImplementation((path) => ({
      done: path === "/code/lib" ? new Promise((_, reject) => (fail = reject)) : Promise.resolve(),
      cancel: () => {},
    }));
    render(<FoldersTab active onOpen={() => {}} onAsk={() => {}} />);
    await row("lib");
    await userEvent.click(screen.getByRole("button", { name: "Fetch all" }));
    pickParentFolder.mockResolvedValue("/other");
    await userEvent.click(screen.getByTitle("Look in another folder"));
    await waitFor(() => expect(surveyFolders).toHaveBeenLastCalledWith("/other", ""));
    await act(async () => fail("no access"));
    expect(await screen.findByRole("button", { name: "Fetch all" })).toBeEnabled();
    expect(screen.queryByRole("alert")).toBeNull();

    pickParentFolder.mockResolvedValue("/code");
    await userEvent.click(screen.getByTitle("Look in another folder"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't fetch lib");
  });

  it("stops fetching when it's closed", async () => {
    const cancel = vi.fn();
    fetchInBackground.mockImplementation(() => ({ done: new Promise(() => {}), cancel: () => cancel() }));
    const { unmount } = render(<FoldersTab active onOpen={() => {}} onAsk={() => {}} />);
    await row("lib");
    await userEvent.click(screen.getByRole("button", { name: "Fetch all" }));
    expect(screen.getByRole("button", { name: "Fetching 0 of 2…" })).toBeDisabled();
    unmount();
    expect(cancel).toHaveBeenCalledTimes(2);
  });
});
