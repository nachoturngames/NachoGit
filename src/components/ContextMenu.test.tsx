import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ContextMenu, type MenuItem } from "./ContextMenu";

function items(onSelect = vi.fn()): MenuItem[] {
  return [
    { label: "Check out", onSelect },
    { label: "Disabled", onSelect, disabled: true },
    "separator",
    { label: "Rename", onSelect },
    { label: "Delete", onSelect, danger: true },
  ];
}

describe("ContextMenu", () => {
  it("focuses the first enabled item", () => {
    render(<ContextMenu spec={{ x: 10, y: 10, items: items() }} onClose={() => {}} />);
    expect(screen.getByRole("menuitem", { name: "Check out" })).toHaveFocus();
  });

  it("moves with the arrow keys, skipping disabled items and wrapping", async () => {
    const user = userEvent.setup();
    render(<ContextMenu spec={{ x: 10, y: 10, items: items() }} onClose={() => {}} />);
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "Rename" })).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "Delete" })).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "Check out" })).toHaveFocus();
    await user.keyboard("{ArrowUp}");
    expect(screen.getByRole("menuitem", { name: "Delete" })).toHaveFocus();
  });

  it("closes, then runs the item, on click", async () => {
    const user = userEvent.setup();
    const order: string[] = [];
    const onSelect = vi.fn(() => order.push("select"));
    render(<ContextMenu spec={{ x: 0, y: 0, items: items(onSelect) }} onClose={() => order.push("close")} />);
    await user.click(screen.getByRole("menuitem", { name: "Rename" }));
    expect(order).toEqual(["close", "select"]);
  });

  it("doesn't run a disabled item", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(<ContextMenu spec={{ x: 0, y: 0, items: items(onSelect) }} onClose={() => {}} />);
    await user.click(screen.getByRole("menuitem", { name: "Disabled" }));
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("closes on Escape without letting it reach other listeners", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const other = vi.fn();
    window.addEventListener("keydown", other);
    render(<ContextMenu spec={{ x: 0, y: 0, items: items() }} onClose={onClose} />);
    await user.keyboard("{Escape}");
    window.removeEventListener("keydown", other);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
  });

  it("keeps Escape from macOS, which would leave full screen", () => {
    render(<ContextMenu spec={{ x: 0, y: 0, items: items() }} onClose={() => {}} />);
    // False if its default was prevented.
    expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(false);
  });

  it("closes on a click outside, scrolling elsewhere or losing focus, but not on a click inside", () => {
    const onClose = vi.fn();
    render(
      <>
        <p>Elsewhere</p>
        <ContextMenu spec={{ x: 0, y: 0, items: items() }} onClose={onClose} />
      </>,
    );
    fireEvent.mouseDown(screen.getByRole("menu"));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(screen.getByText("Elsewhere"));
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.wheel(screen.getByText("Elsewhere"));
    expect(onClose).toHaveBeenCalledTimes(2);
    fireEvent.blur(window);
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("stays inside the window", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 200,
      height: 300,
    } as DOMRect);
    render(<ContextMenu spec={{ x: 5000, y: 5000, items: items() }} onClose={() => {}} />);
    const menu = screen.getByRole("menu");
    expect(menu.style.left).toBe(`${window.innerWidth - 200 - 4}px`);
    expect(menu.style.top).toBe(`${window.innerHeight - 300 - 4}px`);
    vi.restoreAllMocks();
  });
});

function openNested() {
  const onClose = vi.fn();
  const pull = vi.fn();
  const items: MenuItem[] = [
    { label: "First", onSelect: vi.fn() },
    {
      label: "dev",
      items: [
        { label: "Pull", onSelect: pull },
        { label: "Push", onSelect: vi.fn() },
      ],
    },
    { label: "Last", onSelect: vi.fn() },
  ];
  render(<ContextMenu spec={{ x: 10, y: 10, items }} onClose={onClose} />);
  return { onClose, pull };
}

describe("ContextMenu submenus", () => {
  it("opens one with the pointer, and closes it over another item", async () => {
    const user = userEvent.setup();
    const { pull, onClose } = openNested();
    await user.hover(screen.getByRole("menuitem", { name: "dev" }));
    expect(await screen.findByRole("menu", { name: "dev" })).toBeInTheDocument();
    await user.hover(screen.getByRole("menuitem", { name: "Last" }));
    await waitFor(() => expect(screen.queryByRole("menu", { name: "dev" })).toBeNull());

    await user.click(screen.getByRole("menuitem", { name: "dev" }));
    await user.click(within(screen.getByRole("menu", { name: "dev" })).getByRole("menuitem", { name: "Pull" }));
    expect(pull).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("works from the keyboard", async () => {
    const user = userEvent.setup();
    const { onClose } = openNested();
    await user.keyboard("{ArrowDown}{ArrowRight}");
    expect(screen.getByRole("menuitem", { name: "Pull" })).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "Push" })).toHaveFocus();
    await user.keyboard("{ArrowLeft}");
    expect(screen.queryByRole("menu", { name: "dev" })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "dev" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledOnce();
  });
});
