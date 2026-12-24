"use client";

import { useSyncExternalStore } from "react";
import { Monitor, Moon, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DARK_QUERY, THEME_KEY, isDark, nextTheme, readTheme, writeTheme, type Theme } from "@/lib/theme";

const CHOICES = {
  light: { label: "Theme: Light", Icon: Sun },
  dark: { label: "Theme: Dark", Icon: Moon },
  system: { label: "Theme: System", Icon: Monitor },
} as const;

let current: Theme | undefined;
const listeners = new Set<() => void>();

const getTheme = () => (current ??= readTheme());

/** Never called on mount: the script in <head> has already set the class by then. */
function apply(theme: Theme) {
  current = theme;
  document.documentElement.classList.toggle("dark", isDark(theme, matchMedia(DARK_QUERY).matches));
  listeners.forEach((notify) => notify());
}

function subscribe(notify: () => void) {
  const media = matchMedia(DARK_QUERY);
  const onSystemChange = () => apply(getTheme());
  const onStorage = (e: StorageEvent) => {
    if (e.key === THEME_KEY || e.key === null) apply(readTheme());
  };
  listeners.add(notify);
  media.addEventListener("change", onSystemChange);
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(notify);
    media.removeEventListener("change", onSystemChange);
    window.removeEventListener("storage", onStorage);
  };
}

/** Header button that cycles Light, Dark and System. */
export function ThemeToggle() {
  const theme = useSyncExternalStore(subscribe, getTheme, () => "light" as const);
  const { label, Icon } = CHOICES[theme];

  function cycle() {
    const next = nextTheme(theme);
    writeTheme(next);
    apply(next);
  }

  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={label}
      title={label}
      onClick={cycle}
      className="text-white hover:bg-slate-800 hover:text-white dark:hover:bg-slate-800"
    >
      <Icon className="size-4 text-sky-400" aria-hidden />
    </Button>
  );
}
