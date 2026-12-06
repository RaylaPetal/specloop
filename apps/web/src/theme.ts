// Light, dark, or whatever the operating system prefers. The choice is kept in localStorage; `data-theme` on <html>
// switches the color tokens (styles.css). index.html applies the same choice before the first paint.
import { useSyncExternalStore } from "react";

export type ThemeChoice = "light" | "dark" | "system";
export const THEME_CHOICES: { value: ThemeChoice; label: string }[] = [
  { value: "system", label: "System default" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

const KEY = "specloop.theme";
const prefersDark = window.matchMedia("(prefers-color-scheme: dark)");
const listeners = new Set<() => void>();

function read(): ThemeChoice {
  const v = localStorage.getItem(KEY);
  return v === "light" || v === "dark" ? v : "system";
}

function apply(choice: ThemeChoice) {
  const dark = choice === "dark" || (choice === "system" && prefersDark.matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
}

export function setTheme(choice: ThemeChoice) {
  if (choice === "system") localStorage.removeItem(KEY);
  else localStorage.setItem(KEY, choice);
  apply(choice);
  for (const l of listeners) l();
}

/** Applies the saved choice and follows the operating system while "System default" is chosen. */
export function initTheme() {
  apply(read());
  prefersDark.addEventListener("change", () => read() === "system" && apply("system"));
  // Another window of Specloop changed it.
  window.addEventListener("storage", (e) => {
    if (e.key !== KEY) return;
    apply(read());
    for (const l of listeners) l();
  });
}

export function useTheme(): [ThemeChoice, (c: ThemeChoice) => void] {
  const choice = useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    read,
  );
  return [choice, setTheme];
}
