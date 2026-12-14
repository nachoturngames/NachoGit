import { afterEach, describe, expect, it, vi } from "vitest";
import css from "../App.css?raw";
import { applyTheme, resolveTheme, savedTheme, saveTheme, systemIsLight } from "./theme";

afterEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.theme;
  vi.unstubAllGlobals();
});

describe("theme choice", () => {
  it("is Ember until one is picked, then remembered", () => {
    expect(savedTheme()).toBe("ember");
    saveTheme("system");
    expect(savedTheme()).toBe("system");
  });

  it("ignores a saved value it doesn't know", () => {
    localStorage.setItem("nachogit.theme", "neon");
    expect(savedTheme()).toBe("ember");
  });

  it("follows the system's light or dark mode when asked to", () => {
    expect(resolveTheme("system", true)).toBe("daylight");
    expect(resolveTheme("system", false)).toBe("ember");
    expect(resolveTheme("daylight", false)).toBe("daylight");
  });

  it("reads the system's mode", () => {
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("light") }));
    expect(systemIsLight()).toBe(true);
  });

  it("marks the page with the theme, Ember being the default", () => {
    applyTheme("daylight");
    expect(document.documentElement.dataset.theme).toBe("daylight");
    applyTheme("ember");
    expect(document.documentElement.dataset.theme).toBeUndefined();
  });
});

describe("App.css", () => {
  const block = (selector: string) => {
    const start = css.indexOf(`${selector} {`);
    return css.slice(start, css.indexOf("\n}", start));
  };
  const defined = (text: string) => new Set([...text.matchAll(/^\s*(--[\w-]+):/gm)].map((m) => m[1]));
  const ember = defined(block(":root"));
  const daylight = defined(block(':root[data-theme="daylight"]'));

  it("defines every color variable it uses", () => {
    expect(ember.size).toBeGreaterThan(40);
    expect(daylight.size).toBeGreaterThan(30);
    const used = new Set([...css.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]));
    // Set by the components themselves: sizes, and how new a blamed line is.
    const inline = ["--details-w", "--depth", "--heat"];
    expect([...used].filter((v) => !ember.has(v) && !inline.includes(v))).toEqual([]);
  });

  it("gives Daylight every color Ember has", () => {
    // The font, and the status badges, which are the same in both.
    const shared = (v: string) => v === "--mono" || v.startsWith("--status-") || v === "--on-status";
    const colors = [...ember].filter((v) => !shared(v));
    expect(colors.filter((v) => !daylight.has(v))).toEqual([]);
    expect([...daylight].filter((v) => !ember.has(v))).toEqual([]);
  });

  it("leaves no colors outside the variables", () => {
    const rest = css.slice(css.indexOf("\n}", css.indexOf(':root[data-theme="daylight"]')));
    expect(rest.match(/#[0-9a-f]{3,8}\b|rgba?\(/gi)).toBeNull();
  });
});
