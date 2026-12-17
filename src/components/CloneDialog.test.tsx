import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const checkCloneTarget = vi.fn<(parent: string, name: string) => Promise<void>>(() => Promise.resolve());
const pickCloneFolder = vi.fn<(start: string | null) => Promise<string | null>>(() => Promise.resolve("/work"));
vi.mock("../api", () => ({
  checkCloneTarget,
  pickCloneFolder,
  homeFolder: () => Promise.resolve("/home/ana"),
}));
const { CloneDialog } = await import("./CloneDialog");

beforeEach(() => {
  localStorage.clear();
  checkCloneTarget.mockClear();
});

function renderDialog(initial = {}) {
  const handlers = { onClone: vi.fn(), onClose: vi.fn() };
  render(<CloneDialog initial={initial} {...handlers} />);
  return handlers;
}

describe("CloneDialog", () => {
  it("names the folder after the URL until the name is edited", async () => {
    const user = userEvent.setup();
    renderDialog();
    expect(await screen.findByText("/home/ana")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Clone" })).toBeDisabled();
    await user.type(screen.getByLabelText("Repository URL"), "git@github.com:team/project.git");
    const name = screen.getByLabelText("Folder name");
    expect(name).toHaveValue("project");
    expect(screen.getByText("/home/ana/project")).toBeInTheDocument();
    await user.clear(name);
    await user.type(name, "mine");
    await user.type(screen.getByLabelText("Repository URL"), "x");
    expect(name).toHaveValue("mine");
  });

  it("checks the destination, then hands the clone over and remembers the folder", async () => {
    const user = userEvent.setup();
    const { onClone, onClose } = renderDialog();
    await user.type(screen.getByLabelText("Repository URL"), "  https://example.com/a/b.git ");
    await user.click(screen.getByRole("button", { name: "Browse…" }));
    expect(await screen.findByText("/work")).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText("What to get"), "Only the latest commits");
    expect(screen.getByText(/you can get the rest later/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Clone" }));
    expect(checkCloneTarget).toHaveBeenCalledWith("/work", "b");
    expect(onClone).toHaveBeenCalledWith({
      url: "https://example.com/a/b.git",
      parent: "/work",
      name: "b",
      amount: "latest",
    });
    expect(onClose).toHaveBeenCalled();
    expect(localStorage.getItem("nachogit.cloneFolder")).toBe("/work");
  });

  it("stays open with the reason when the destination is taken", async () => {
    const user = userEvent.setup();
    checkCloneTarget.mockRejectedValueOnce("/home/ana/b already exists; choose another name or folder");
    const { onClone, onClose } = renderDialog({ url: "https://example.com/a/b.git", parent: "/home/ana" });
    await user.click(screen.getByRole("button", { name: "Clone" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("already exists");
    expect(onClone).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});
