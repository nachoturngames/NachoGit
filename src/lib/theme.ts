import { createContext } from "react";

/** A theme the app can be drawn in. */
export type ThemeName = "ember" | "daylight";

/** What the user picked: a theme, or whichever matches the system's light or dark mode. */
export type ThemeChoice = ThemeName | "system";

export const THEME_CHOICES: { choice: ThemeChoice; label: string }[] = [
  { choice: "ember", label: "Ember (dark)" },
  { choice: "daylight", label: "Daylight (light)" },
  { choice: "system", label: "Follow the system" },
];

const THEME_KEY = "nachogit.theme";

/** The theme picked last time; Ember until one is. */
export function savedTheme(): ThemeChoice {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (THEME_CHOICES.some((t) => t.choice === saved)) return saved as ThemeChoice;
  } catch {
    // Not readable; the default it is.
  }
  return "ember";
}

export function saveTheme(choice: ThemeChoice) {
  try {
    localStorage.setItem(THEME_KEY, choice);
  } catch {
    // Not remembered; fine.
  }
}

const LIGHT_QUERY = "(prefers-color-scheme: light)";

/** Whether the system is in light mode. */
export function systemIsLight(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia(LIGHT_QUERY).matches;
}

/** Calls `onChange` when the system switches between light and dark mode. Returns a function that stops. */
export function watchSystemTheme(onChange: () => void): () => void {
  if (typeof window.matchMedia !== "function") return () => {};
  const query = window.matchMedia(LIGHT_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

export function resolveTheme(choice: ThemeChoice, light: boolean): ThemeName {
  if (choice === "system") return light ? "daylight" : "ember";
  return choice;
}

/** Draws the page in `theme`: App.css keys its colors off this attribute. */
export function applyTheme(theme: ThemeName) {
  if (theme === "ember") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
}

export interface ThemeState {
  choice: ThemeChoice;
  /** The theme on screen. */
  theme: ThemeName;
  setChoice: (choice: ThemeChoice) => void;
}

/** The theme on screen, and how to change it. */
export const ThemeContext = createContext<ThemeState>({ choice: "ember", theme: "ember", setChoice: () => {} });
