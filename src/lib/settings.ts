import { createContext } from "react";
import type { AccountPage } from "../types";

/** Opens the settings, at the account given if there is one. */
export const SettingsContext = createContext<(page?: AccountPage) => void>(() => {});
