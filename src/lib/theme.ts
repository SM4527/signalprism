export type Theme = "light" | "dark" | "system";

export const THEME_KEY = "prism-theme";
export const DARK_QUERY = "(prefers-color-scheme: dark)";

const NEXT: Record<Theme, Theme> = { light: "dark", dark: "system", system: "light" };

/** Anything but a known value means light. */
export function parseTheme(raw: string | null): Theme {
  return raw === "dark" || raw === "system" ? raw : "light";
}

export function isDark(theme: Theme, systemDark: boolean): boolean {
  return theme === "dark" || (theme === "system" && systemDark);
}

export function nextTheme(theme: Theme): Theme {
  return NEXT[theme];
}

/** Browser storage can be blocked; an unreadable choice means light. */
export function readTheme(): Theme {
  try {
    return parseTheme(localStorage.getItem(THEME_KEY));
  } catch {
    return "light";
  }
}

export function writeTheme(theme: Theme): void {
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    // The choice still applies until the page is reloaded.
  }
}

/** Runs in <head> before the first paint, so a saved dark theme never flashes light. Same rules as readTheme and isDark. */
export const THEME_SCRIPT = `try{var t=localStorage.getItem('${THEME_KEY}');if(t==='dark'||(t==='system'&&matchMedia('${DARK_QUERY}').matches))document.documentElement.classList.add('dark')}catch(e){}`;
