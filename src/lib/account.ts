import { useSyncExternalStore } from "react";

/*
 * What every tab goes by about accounts: when the user signs in or out, and
 * whether they want to be offered to.
 */

const KEY = "nachogit.hideSignIn";

const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const tell = () => listeners.forEach((listener) => listener());

let changes = 0;

/** To call once the user has signed in or out, so that what depends on it is asked again. */
export function accountChanged() {
  changes += 1;
  tell();
}

/** How many times the user has signed in or out. */
export function useAccountChanges(): number {
  return useSyncExternalStore(subscribe, () => changes);
}

function savedHidden(): boolean {
  try {
    return localStorage.getItem(KEY) === "1";
  } catch {
    // Storage blocked: offer it.
    return false;
  }
}

let hidden: boolean | null = null;

/** Whether the user would rather not be offered to sign in. */
export function useSignInHidden(): boolean {
  return useSyncExternalStore(subscribe, () => (hidden ??= savedHidden()));
}

export function hideSignIn() {
  hidden = true;
  try {
    localStorage.setItem(KEY, "1");
  } catch {
    // Not remembered; fine.
  }
  tell();
}
