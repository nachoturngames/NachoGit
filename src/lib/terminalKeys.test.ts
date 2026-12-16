import { describe, expect, it } from "vitest";
import { isToggle, keyOwner } from "./terminalKeys";

const MAC = { mac: true, windows: false };
const WINDOWS = { mac: false, windows: true };
const LINUX = { mac: false, windows: false };

/** A key from how it's written: "Ctrl+Shift+c". */
function key(chord: string) {
  const parts = chord.split("+");
  const name = parts.pop() ?? "";
  return {
    key: name,
    code: name === "`" ? "Backquote" : "",
    ctrlKey: parts.includes("Ctrl"),
    shiftKey: parts.includes("Shift"),
    altKey: parts.includes("Alt"),
    metaKey: parts.includes("Cmd"),
  };
}

describe("keyOwner", () => {
  it("always leaves a way out of the terminal", () => {
    for (const system of [MAC, WINDOWS, LINUX]) {
      expect(keyOwner(key("Ctrl+`"), system, false)).toBe("app");
      expect(keyOwner(key("Ctrl+Tab"), system, false)).toBe("app");
      expect(keyOwner(key("Ctrl+Shift+Tab"), system, false)).toBe("app");
    }
  });

  it("gives programs the keys they use", () => {
    for (const system of [MAC, WINDOWS, LINUX]) {
      for (const chord of ["Escape", "Tab", "a", "Ctrl+c", "Ctrl+w", "Ctrl+r", "Ctrl+z", "Alt+f"]) {
        expect(keyOwner(key(chord), system, false), chord).toBe("terminal");
      }
    }
  });

  it("leaves ⌘ to the app on a Mac", () => {
    for (const chord of ["Cmd+w", "Cmd+c", "Cmd+v", "Cmd+1"]) {
      expect(keyOwner(key(chord), MAC, true), chord).toBe("app");
    }
    expect(keyOwner(key("Ctrl+c"), MAC, true)).toBe("terminal");
  });

  it("copies and pastes the way each system's terminals do", () => {
    for (const system of [WINDOWS, LINUX]) {
      expect(keyOwner(key("Ctrl+Shift+C"), system, true)).toBe("copy");
      expect(keyOwner(key("Ctrl+Shift+V"), system, false)).toBe("paste");
    }
    expect(keyOwner(key("Ctrl+c"), WINDOWS, true)).toBe("copy");
    expect(keyOwner(key("Ctrl+v"), WINDOWS, false)).toBe("paste");
    // Elsewhere Ctrl+C interrupts even with text selected, and Ctrl+V is the program's.
    expect(keyOwner(key("Ctrl+c"), LINUX, true)).toBe("terminal");
    expect(keyOwner(key("Ctrl+v"), LINUX, false)).toBe("terminal");
  });
});

describe("isToggle", () => {
  it("goes by the key's place on keyboards that have something else there", () => {
    expect(isToggle({ ...key("Ctrl+^"), code: "Backquote" })).toBe(true);
    expect(isToggle(key("`"))).toBe(false);
    expect(isToggle(key("Ctrl+Shift+`"))).toBe(false);
  });
});
