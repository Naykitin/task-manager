// Light / dark / follow-the-system theme, remembered per device.

import { syncGlassRefraction } from "./glassRefraction.ts";

export type ThemeMode = "dark" | "light" | "system";
const KEY = "tm_theme";

export function getThemeMode(): ThemeMode {
  try {
    const v = localStorage.getItem(KEY);
    if (v === "light" || v === "dark" || v === "system") return v;
  } catch {
    // storage unavailable (private mode): fall through to the default
  }
  return "dark";
}

function resolve(mode: ThemeMode): "dark" | "light" {
  if (mode !== "system") return mode;
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

// Status-bar / browser UI colour per theme (matches the top bar).
const THEME_COLOR = { dark: "#12171e", light: "#fdfdfe" } as const;

export function applyTheme(mode: ThemeMode = getThemeMode()): void {
  const theme = resolve(mode);
  document.documentElement.dataset.theme = theme;
  // Follow the app theme, not only the system one (e.g. Dark chosen on a light system).
  document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]').forEach((m) => {
    m.content = THEME_COLOR[theme];
  });
}

export function setThemeMode(mode: ThemeMode): void {
  try {
    localStorage.setItem(KEY, mode);
  } catch {
    // not persisted, still applied for this session
  }
  applyTheme(mode);
}

// Skin = the look of the board (material), independent of light/dark.
export type Skin = "default" | "glass";
const SKIN_KEY = "tm_skin";

export function getSkin(): Skin {
  try {
    if (localStorage.getItem(SKIN_KEY) === "glass") return "glass";
  } catch {
    // storage unavailable: default look
  }
  return "default";
}

function applySkin(skin: Skin = getSkin()): void {
  if (skin === "default") delete document.documentElement.dataset.skin;
  else document.documentElement.dataset.skin = skin;
  syncGlassRefraction(skin);
}

export function setSkin(skin: Skin): void {
  try {
    localStorage.setItem(SKIN_KEY, skin);
  } catch {
    // not persisted, still applied for this session
  }
  applySkin(skin);
}

export function initTheme(): void {
  applySkin();
  applyTheme();
  window
    .matchMedia("(prefers-color-scheme: light)")
    .addEventListener("change", () => getThemeMode() === "system" && applyTheme());
}
