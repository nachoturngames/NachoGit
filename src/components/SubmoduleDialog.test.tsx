import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { SubmoduleDialog } from "./SubmoduleDialog";

describe("SubmoduleDialog", () => {
  it("names the folder after the URL until it's edited", async () => {
    const user = userEvent.setup();
    const onAdd = vi.fn<(url: string, folder: string) => Promise<string | void>>(() => Promise.resolve());
    const onClose = vi.fn();
    render(<SubmoduleDialog onAdd={onAdd} onClose={onClose} />);
    const add = screen.getByRole("button", { name: "Add" });
    expect(add).toBeDisabled();
    await user.type(screen.getByRole("textbox", { name: "Repository URL" }), "https://example.com/icons.git");
    const folder = screen.getByRole("textbox", { name: "Folder in this repository" });
    expect(folder).toHaveValue("icons");
    await user.clear(folder);
    await user.type(folder, "vendor/icons");
    await user.click(add);
    expect(onAdd).toHaveBeenCalledWith("https://example.com/icons.git", "vendor/icons");
    expect(onClose).toHaveBeenCalled();
  });

  it("stays open with git's error", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<SubmoduleDialog onAdd={() => Promise.resolve("fatal: repository not found")} onClose={onClose} />);
    await user.type(screen.getByRole("textbox", { name: "Repository URL" }), "https://example.com/x.git{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent("repository not found");
    expect(onClose).not.toHaveBeenCalled();
  });
});
