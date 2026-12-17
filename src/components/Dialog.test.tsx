import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Dialog, type DialogSpec } from "./Dialog";

function spec(overrides: Partial<DialogSpec> = {}): DialogSpec {
  return {
    title: "Rename branch",
    input: { value: "feature" },
    checkbox: { label: "Also rename upstream", checked: false },
    confirmLabel: "Rename",
    onConfirm: () => undefined,
    ...overrides,
  };
}

/** A resolvable promise, to hold the dialog busy. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe("Dialog", () => {
  it("focuses and selects the text field when it opens", () => {
    render(<Dialog spec={spec()} onClose={() => {}} />);
    const input = screen.getByRole<HTMLInputElement>("textbox");
    expect(input).toHaveFocus();
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, "feature".length]);
  });

  it("focuses the confirm button when there's no text field", () => {
    render(<Dialog spec={spec({ input: undefined })} onClose={() => {}} />);
    expect(screen.getByRole("button", { name: "Rename" })).toHaveFocus();
  });

  it("keeps Tab and Shift+Tab inside the dialog", async () => {
    const user = userEvent.setup();
    render(
      <>
        <button>Outside</button>
        <Dialog spec={spec()} onClose={() => {}} />
      </>,
    );
    const input = screen.getByRole("textbox");
    const checkbox = screen.getByRole("checkbox");
    const cancel = screen.getByRole("button", { name: "Cancel" });
    const confirm = screen.getByRole("button", { name: "Rename" });

    await user.tab();
    expect(checkbox).toHaveFocus();
    await user.tab();
    expect(cancel).toHaveFocus();
    await user.tab();
    expect(confirm).toHaveFocus();
    await user.tab();
    expect(input).toHaveFocus();
    await user.tab({ shift: true });
    expect(confirm).toHaveFocus();
  });

  it("makes everything beside it inert, and restores it and the focus on close", () => {
    const { rerender } = render(
      <>
        <button>Opener</button>
        <aside>Sidebar</aside>
      </>,
    );
    const opener = screen.getByRole("button", { name: "Opener" });
    opener.focus();
    const sidebar = screen.getByText("Sidebar");

    rerender(
      <>
        <button>Opener</button>
        <aside>Sidebar</aside>
        <Dialog spec={spec()} onClose={() => {}} />
      </>,
    );
    expect(opener.inert).toBe(true);
    expect(sidebar.inert).toBe(true);

    rerender(
      <>
        <button>Opener</button>
        <aside>Sidebar</aside>
      </>,
    );
    expect(opener.inert).toBe(false);
    expect(sidebar.inert).toBe(false);
    expect(opener).toHaveFocus();
  });

  it("closes on Escape, Cancel or a click on the backdrop", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const { container } = render(<Dialog spec={spec()} onClose={onClose} />);

    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(2);
    await user.click(container.querySelector(".dialog-backdrop")!);
    expect(onClose).toHaveBeenCalledTimes(3);
    // A click inside the dialog isn't a click on the backdrop.
    await user.click(screen.getByRole("heading"));
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("keeps Escape from reaching other window listeners", async () => {
    const user = userEvent.setup();
    const other = vi.fn();
    window.addEventListener("keydown", other);
    render(<Dialog spec={spec()} onClose={() => {}} />);
    await user.keyboard("{Escape}");
    window.removeEventListener("keydown", other);
    expect(other).not.toHaveBeenCalled();
  });

  it("keeps Escape from macOS, which would leave full screen", () => {
    render(<Dialog spec={spec()} onClose={() => {}} />);
    expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(false);
  });

  it("passes the field and checkbox to onConfirm, and closes when it succeeds", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    render(<Dialog spec={spec({ onConfirm })} onClose={onClose} />);

    await user.clear(screen.getByRole("textbox"));
    await user.type(screen.getByRole("textbox"), "renamed");
    await user.click(screen.getByRole("checkbox"));
    await user.keyboard("{Enter}");

    expect(onConfirm).toHaveBeenCalledWith("renamed", true);
    expect(onClose).toHaveBeenCalled();
  });

  it("won't confirm a blank field", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    render(<Dialog spec={spec({ onConfirm })} onClose={() => {}} />);
    await user.clear(screen.getByRole("textbox"));
    await user.keyboard("   {Enter}");
    expect(screen.getByRole("button", { name: "Rename" })).toBeDisabled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("stays open and shows the error when onConfirm returns or throws one", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onConfirm = vi.fn().mockResolvedValueOnce("fatal: a branch named 'x' already exists");
    onConfirm.mockRejectedValueOnce("git failed");
    render(<Dialog spec={spec({ onConfirm })} onClose={onClose} />);

    await user.click(screen.getByRole("button", { name: "Rename" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("already exists");
    await user.click(screen.getByRole("button", { name: "Rename" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("git failed");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("while busy, disables its controls, holds focus and ignores Escape", async () => {
    const user = userEvent.setup();
    const work = deferred<string | void>();
    const onClose = vi.fn();
    render(<Dialog spec={spec({ onConfirm: () => work.promise })} onClose={onClose} />);

    await user.click(screen.getByRole("button", { name: "Rename" }));
    const form = screen.getByRole("dialog");
    expect(form).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("button", { name: "Working…" })).toBeDisabled();
    expect(screen.getByRole("textbox")).toBeDisabled();
    expect(form).toHaveFocus();

    await user.tab();
    expect(form).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(onClose).not.toHaveBeenCalled();

    // When the work fails, focus goes back to the field.
    await act(async () => work.resolve("nope"));
    expect(screen.getByRole("textbox")).toHaveFocus();
  });

  it("requires the text field unless it's optional", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const { unmount } = render(<Dialog spec={spec({ input: { value: "" }, onConfirm })} onClose={() => {}} />);
    expect(screen.getByRole("button", { name: "Rename" })).toBeDisabled();
    unmount();

    render(<Dialog spec={spec({ input: { value: "", optional: true }, onConfirm })} onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: "Rename" }));
    expect(onConfirm).toHaveBeenCalledWith("", false);
  });
});
