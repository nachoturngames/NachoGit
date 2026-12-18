import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const tree: Record<string, string[]> = {
  "": ["art", "docs", "src"],
  src: ["src/app", "src/lib"],
  "src/app": [],
  art: [],
};
const sparseFolders = vi.fn((_path: string, parent: string) => Promise.resolve(tree[parent] ?? []));
vi.mock("../api", () => ({ sparseFolders }));
const { SparseDialog } = await import("./SparseDialog");

beforeEach(() => vi.clearAllMocks());

function show(current: Parameters<typeof SparseDialog>[0]["current"] = null) {
  const onSave = vi.fn<(folders: string[]) => Promise<string | void>>(() => Promise.resolve());
  const onCheckOutAll = vi.fn<() => Promise<string | void>>(() => Promise.resolve());
  const onClose = vi.fn();
  render(
    <SparseDialog repoPath="/r" current={current} onSave={onSave} onCheckOutAll={onCheckOutAll} onClose={onClose} />,
  );
  return { onSave, onCheckOutAll, onClose };
}

describe("SparseDialog", () => {
  it("picks folders, opening one to pick inside it", async () => {
    const user = userEvent.setup();
    const { onSave, onClose } = show();
    await user.click(await screen.findByLabelText("docs"));
    await user.click(screen.getByRole("button", { name: "Open src" }));
    await user.click(await screen.findByLabelText("app"));
    expect(sparseFolders).toHaveBeenCalledWith("/r", "src");
    await user.click(screen.getByRole("button", { name: "Check out 2 folders" }));
    expect(onSave).toHaveBeenCalledWith(["docs", "src/app"]);
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("shows what's checked out, with the folders inside a picked one taken in", async () => {
    const user = userEvent.setup();
    show({ cone: true, folders: ["src"], patterns: [] });
    expect(await screen.findByLabelText("src")).toBeChecked();
    await user.click(screen.getByRole("button", { name: "Open src" }));
    const app = await screen.findByLabelText("app");
    expect(app).toBeChecked();
    expect(app).toBeDisabled();
  });

  it("takes the focus when it opens", async () => {
    show();
    await screen.findByLabelText("docs");
    expect(screen.getByRole("dialog")).toHaveFocus();
  });

  it("lets a folder list that couldn't be read be asked for again", async () => {
    const user = userEvent.setup();
    sparseFolders.mockRejectedValueOnce(new Error("git broke"));
    show();
    await user.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByLabelText("docs")).toBeInTheDocument();
    expect(screen.queryByText(/git broke/)).toBeNull();
  });

  it("can check out everything again, once some folders are left out", async () => {
    const user = userEvent.setup();
    const { onCheckOutAll } = show({ cone: true, folders: [], patterns: [] });
    await user.click(await screen.findByRole("button", { name: "Check out everything" }));
    expect(onCheckOutAll).toHaveBeenCalled();
  });

  it("checks out only the files at the top when nothing is picked", async () => {
    const user = userEvent.setup();
    const { onSave } = show();
    await screen.findByLabelText("docs");
    expect(screen.queryByRole("button", { name: "Check out everything" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Only files at the top" }));
    expect(onSave).toHaveBeenCalledWith([]);
  });

  it("keeps the dialog open with git's error", async () => {
    const user = userEvent.setup();
    const { onSave, onClose } = show();
    onSave.mockResolvedValueOnce("error: something");
    await user.click(await screen.findByLabelText("art"));
    await user.click(screen.getByRole("button", { name: "Check out 1 folder" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("error: something");
    expect(onClose).not.toHaveBeenCalled();
  });
});
