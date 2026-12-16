import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NewRepo, TabTarget } from "./types";

const pickNewRepoFolder = vi.fn<() => Promise<string | null>>(() => Promise.resolve("/code/new"));
const checkNewRepo = vi.fn<(path: string) => Promise<NewRepo>>(() =>
  Promise.resolve({ branch: "trunk", hasFiles: false, inside: null }),
);
const createRepo = vi.fn<(path: string) => Promise<void>>(() => Promise.resolve());
let menu: (e: { payload: string }) => void = () => {};
vi.mock("./api", async () => ({
  ...(await import("./test/liveApi")).liveApi,
  INTERNAL_ERROR: "NachoGit hit an internal error",
  ALREADY_REPO: "is already a repository",
  pickNewRepoFolder,
  checkNewRepo,
  createRepo,
  repoRoot: (path: string) => Promise.resolve(path),
  homeFolder: () => Promise.resolve("/home"),
  logError: vi.fn(),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: (_: string, handler: typeof menu) => {
    menu = handler;
    return Promise.resolve(() => {});
  },
}));
const { RepoTab } = await import("./RepoTab");

beforeEach(() => vi.clearAllMocks());

function emptyTab() {
  // Another tab takes what's opened, so this one stays as it is.
  const route = vi.fn<(target: TabTarget, empty: boolean) => boolean>(() => false);
  render(<RepoTab initial={null} active route={route} onInfo={() => {}} />);
  return route;
}

describe("creating a repository", () => {
  it("says what will happen, then makes it and opens it", async () => {
    const user = userEvent.setup();
    const route = emptyTab();
    checkNewRepo.mockResolvedValueOnce({ branch: "trunk", hasFiles: true, inside: "/code" });
    await user.click(screen.getByRole("button", { name: "Create a repository" }));
    const dialog = await screen.findByRole("dialog", { name: "Create a repository in new?" });
    expect(dialog).toHaveTextContent("on the branch trunk");
    expect(dialog).toHaveTextContent("Files already in it stay as they are");
    expect(dialog).toHaveTextContent("inside another repository, /code");
    expect(createRepo).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Create" }));
    expect(createRepo).toHaveBeenCalledWith("/code/new");
    await waitFor(() => expect(route).toHaveBeenCalledWith({ kind: "open", path: "/code/new" }, true));
  });

  it("refuses a folder that's a repository, offering to open it", async () => {
    const user = userEvent.setup();
    const route = emptyTab();
    checkNewRepo.mockRejectedValueOnce("/code/new is already a repository");
    await user.click(screen.getByRole("button", { name: "Create a repository" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("/code/new is already a repository");
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Open it" }));
    await waitFor(() => expect(route).toHaveBeenCalledWith({ kind: "open", path: "/code/new" }, true));
    expect(createRepo).not.toHaveBeenCalled();
  });

  it("does nothing when no folder is picked", async () => {
    const user = userEvent.setup();
    emptyTab();
    pickNewRepoFolder.mockResolvedValueOnce(null);
    await user.click(screen.getByRole("button", { name: "Create a repository" }));
    expect(checkNewRepo).not.toHaveBeenCalled();
  });

  it("starts from the toolbar's repository menu", async () => {
    const user = userEvent.setup();
    emptyTab();
    await user.click(screen.getByRole("button", { name: "No repository" }));
    await user.click(await screen.findByRole("menuitem", { name: "Create a repository…" }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });

  it("starts from the Mac menu, but not over a dialog", async () => {
    emptyTab();
    act(() => menu({ payload: "new-repository" }));
    await screen.findByRole("dialog");
    act(() => menu({ payload: "new-repository" }));
    act(() => menu({ payload: "close-tab" }));
    expect(pickNewRepoFolder).toHaveBeenCalledTimes(1);
  });
});
