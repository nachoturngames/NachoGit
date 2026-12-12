import { createContext } from "react";

/**
 * Whether the tab a component is in is the one on screen. Hidden tabs stay
 * mounted, so window-wide listeners (keys, focus) check this to leave the
 * tab on screen alone.
 */
export const TabActive = createContext(true);
