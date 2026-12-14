import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { RebasePlan } from "../types";
import { RebaseEditor } from "./RebaseEditor";

const plan: RebasePlan = {
  branch: "main",
  base: "0000000000",
  baseSummary: "Base",
  commits: [
    { id: "a111111111", summary: "Add a", message: "Add a", author: "Ana", time: 0 },
    { id: "b222222222", summary: "Add b", message: "Add b\n\nWith a body", author: "Ana", time: 0 },
    { id: "c333333333", summary: "Fix a", message: "Fix a", author: "Ana", time: 0 },
  ],
};

function renderEditor() {
  const onStart = vi.fn();
  const onClose = vi.fn();
  render(<RebaseEditor plan={plan} onStart={onStart} onClose={onClose} />);
  const rows = () => within(screen.getByRole("list", { name: "Commits, newest first" })).getAllByRole("listitem");
  return { onStart, onClose, rows };
}

describe("RebaseEditor", () => {
  it("lists the commits newest first, and starts only once something changes", async () => {
    const user = userEvent.setup();
    const { onStart, rows } = renderEditor();
    expect(rows().map((r) => r.getAttribute("aria-label"))).toEqual(["Pick Fix a", "Pick Add b", "Pick Add a"]);
    const start = screen.getByRole("button", { name: "Start rebase" });
    expect(start).toBeDisabled();
    await user.selectOptions(screen.getByRole("combobox", { name: "What to do with Add b" }), "drop");
    await user.click(start);
    expect(onStart).toHaveBeenCalledWith([
      { id: "a111111111", action: "pick", message: null },
      { id: "b222222222", action: "drop", message: null },
      { id: "c333333333", action: "pick", message: null },
    ]);
  });

  it("moves and sets actions from the keyboard", async () => {
    const user = userEvent.setup();
    const { onStart, rows } = renderEditor();
    expect(rows()[0]).toHaveFocus();
    // Down past "Add b", then back up, and down again: focus follows the row.
    await user.keyboard("{Alt>}{ArrowDown}{ArrowDown}{/Alt}");
    expect(rows()[2]).toHaveFocus();
    await user.keyboard("{Alt>}{ArrowUp}{/Alt}");
    // Now just above "Add a": fix it up into it.
    expect(rows()[1]).toHaveFocus();
    await user.keyboard("f");
    expect(rows().map((r) => r.getAttribute("aria-label"))).toEqual(["Pick Add b", "Fixup Fix a", "Pick Add a"]);
    expect(screen.getByText("Melds, without its message, into “Add a”")).toBeInTheDocument();
    await user.keyboard("{Control>}{Enter}{/Control}");
    expect(onStart).toHaveBeenCalledWith([
      { id: "a111111111", action: "pick", message: null },
      { id: "c333333333", action: "fixup", message: null },
      { id: "b222222222", action: "pick", message: null },
    ]);
  });

  it("rewords with a new message", async () => {
    const user = userEvent.setup();
    const { onStart } = renderEditor();
    await user.keyboard("r");
    const box = screen.getByRole("textbox", { name: "New message for Fix a" });
    expect(box).toHaveValue("Fix a");
    await user.clear(box);
    expect(screen.getByRole("alert")).toHaveTextContent("needs a message");
    expect(screen.getByRole("button", { name: "Start rebase" })).toBeDisabled();
    await user.type(box, "Fix the a file");
    await user.click(screen.getByRole("button", { name: "Start rebase" }));
    expect(onStart.mock.calls[0][0][2]).toEqual({ id: "c333333333", action: "reword", message: "Fix the a file" });
  });

  it("won't squash the oldest commit kept", async () => {
    const user = userEvent.setup();
    renderEditor();
    await user.selectOptions(screen.getByRole("combobox", { name: "What to do with Add a" }), "squash");
    expect(screen.getByRole("alert")).toHaveTextContent("no kept commit below");
    expect(screen.getByRole("button", { name: "Start rebase" })).toBeDisabled();
  });

  it("reorders by dragging a row's grip", () => {
    const { rows } = renderEditor();
    // jsdom lays nothing out: give each row a place.
    rows().forEach((r, i) => {
      r.getBoundingClientRect = () => ({ top: i * 30, height: 30, bottom: i * 30 + 30 }) as DOMRect;
    });
    const grip = rows()[2].querySelector(".rebase-grip")!;
    fireEvent.pointerDown(grip, { button: 0, clientY: 75 });
    fireEvent.pointerMove(window, { clientY: 5 });
    fireEvent.pointerUp(window, { clientY: 5 });
    expect(rows().map((r) => r.getAttribute("aria-label"))).toEqual(["Pick Add a", "Pick Fix a", "Pick Add b"]);
  });

  it("closes on Cancel", async () => {
    const user = userEvent.setup();
    const { onClose } = renderEditor();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalled();
  });
});
