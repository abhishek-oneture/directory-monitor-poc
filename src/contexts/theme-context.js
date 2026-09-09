import { createContext, useContext } from "react";

export const STORAGE_KEY = "directory-monitor-theme";
export const THEMES = { LIGHT: "light", DARK: "dark" };

export const ThemeContext = createContext(null);

/** Hook to read/update the current theme. Must be used within ThemeProvider. */
export function useTheme() {
  const context = useContext(ThemeContext);
  if (context === null) {
    throw new Error("useTheme must be used within a ThemeProvider");
  }
  return context;
}

/** Resolves the initial theme: saved choice > OS preference > light. */
export function getInitialTheme() {
  if (typeof window === "undefined") return THEMES.LIGHT;

  const saved = window.localStorage.getItem(STORAGE_KEY);
  if (saved === THEMES.LIGHT || saved === THEMES.DARK) {
    return saved;
  }

  const prefersDark =
    window.matchMedia &&
    window.matchMedia("(prefers-color-scheme: dark)").matches;
  return prefersDark ? THEMES.DARK : THEMES.LIGHT;
}
