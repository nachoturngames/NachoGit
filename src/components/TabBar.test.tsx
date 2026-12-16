import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { TabBar, type TabSummary } from "./TabBar";

const tabs: TabSummary[] = [
  { id: 1, label: "nachogit", path: "/code/nachogit", busy: null, services: null },
  { id: 2, label: "website", path: "/code/website", busy: "Pulling…", services: null },
];

function renderBar() {
  const handlers = { onSelect: vi.fn(), onClose: vi.fn(), onNew: vi.fn(), onSettings: vi.fn() };
  render(<TabBar tabs={tabs} activeId={1} {...handlers} />);
  return handlers;
}

describe("TabBar", () => {
  it("marks the active tab and switches on click", async () => {
    const { onSelect } = renderBar();
    expect(screen.getByRole("tab", { name: "nachogit" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: /website/ })).toHaveAttribute("aria-selected", "false");
    await userEvent.click(screen.getByRole("tab", { name: /website/ }));
    expect(onSelect).toHaveBeenCalledWith(2);
  });

  it("closes a tab, but not one that's busy", async () => {
    const { onClose } = renderBar();
    await userEvent.click(screen.getByRole("button", { name: "Close nachogit" }));
    expect(onClose).toHaveBeenCalledWith(1);
    const busy = screen.getByRole("button", { name: "Close website" });
    expect(busy).toBeDisabled();
    expect(busy).toHaveAttribute("title", "Wait for “Pulling” to finish");
    // Middle click closes too, except a busy tab.
    fireEvent(screen.getByRole("tab", { name: /website/ }), new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent(screen.getByRole("tab", { name: "nachogit" }), new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("opens the settings", async () => {
    const { onSettings } = renderBar();
    await userEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(onSettings).toHaveBeenCalledTimes(1);
  });

  it("opens a new tab", async () => {
    const { onNew } = renderBar();
    await userEvent.click(screen.getByRole("button", { name: "New tab" }));
    expect(onNew).toHaveBeenCalled();
  });
});
