import { fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startRefDrag } from "./refDrag";

let source: HTMLElement;
let target: HTMLElement;
let plain: HTMLElement;

beforeEach(() => {
  document.body.innerHTML = `
    <button data-ref="refs/heads/feature">feature</button>
    <span data-ref="refs/heads/main"><span class="inner">main</span></span>
    <p>nothing</p>`;
  source = document.querySelector('[data-ref="refs/heads/feature"]')!;
  target = document.querySelector(".inner")!;
  plain = document.querySelector("p")!;
});

afterEach(() => {
  document.body.innerHTML = "";
  document.body.className = "";
});

function press(onDrop = vi.fn(), button = 0) {
  startRefDrag({ button, clientX: 10, clientY: 10 }, "refs/heads/feature", "feature", onDrop);
  return onDrop;
}

const ghost = () => document.querySelector(".ref-drag-ghost");

describe("startRefDrag", () => {
  it("drops on the ref under the pointer, with where it was", () => {
    const onDrop = press();
    fireEvent.pointerMove(target, { clientX: 40, clientY: 60 });
    expect(ghost()).toHaveTextContent("feature");
    expect(target.closest("[data-ref]")).toHaveClass("drop-target");
    expect(document.body).toHaveClass("ref-dragging");

    fireEvent.pointerUp(target, { clientX: 40, clientY: 60 });
    expect(onDrop).toHaveBeenCalledWith("refs/heads/main", { x: 40, y: 60 });
    expect(ghost()).toBeNull();
    expect(document.querySelector(".drop-target")).toBeNull();
    expect(document.body).not.toHaveClass("ref-dragging");
  });

  it("isn't a drag until the pointer moves past the threshold", () => {
    const onDrop = press();
    fireEvent.pointerMove(target, { clientX: 12, clientY: 11 });
    expect(ghost()).toBeNull();
    fireEvent.pointerUp(target, { clientX: 12, clientY: 11 });
    expect(onDrop).not.toHaveBeenCalled();
    // Let go: later moves do nothing.
    fireEvent.pointerMove(target, { clientX: 80, clientY: 80 });
    expect(ghost()).toBeNull();
  });

  it("does nothing dropped on itself or on something that isn't a ref", () => {
    let onDrop = press();
    fireEvent.pointerMove(source, { clientX: 40, clientY: 40 });
    expect(source).not.toHaveClass("drop-target");
    fireEvent.pointerUp(source, { clientX: 40, clientY: 40 });
    onDrop = press(onDrop);
    fireEvent.pointerMove(plain, { clientX: 40, clientY: 40 });
    fireEvent.pointerUp(plain, { clientX: 40, clientY: 40 });
    expect(onDrop).not.toHaveBeenCalled();
  });

  it("is abandoned with Escape, without the key reaching anything else", () => {
    const other = vi.fn();
    window.addEventListener("keydown", other);
    const onDrop = press();
    fireEvent.pointerMove(target, { clientX: 40, clientY: 40 });
    fireEvent.keyDown(document.body, { key: "Escape" });
    window.removeEventListener("keydown", other);
    expect(other).not.toHaveBeenCalled();
    expect(ghost()).toBeNull();
    fireEvent.pointerUp(target, { clientX: 40, clientY: 40 });
    expect(onDrop).not.toHaveBeenCalled();
  });

  it("ignores presses with other buttons", () => {
    const onDrop = press(vi.fn(), 2);
    fireEvent.pointerMove(target, { clientX: 40, clientY: 40 });
    expect(ghost()).toBeNull();
    fireEvent.pointerUp(target, { clientX: 40, clientY: 40 });
    expect(onDrop).not.toHaveBeenCalled();
  });

  it("swallows the click that follows a drag", async () => {
    const clicked = vi.fn();
    document.body.addEventListener("click", clicked);
    press();
    fireEvent.pointerMove(target, { clientX: 40, clientY: 40 });
    fireEvent.pointerUp(target, { clientX: 40, clientY: 40 });
    fireEvent.click(document.body);
    expect(clicked).not.toHaveBeenCalled();
    // Only that one.
    await new Promise((r) => setTimeout(r));
    fireEvent.click(document.body);
    expect(clicked).toHaveBeenCalledTimes(1);
  });
});
