import { useCallback, useEffect, useState } from "react";

export type ThemeMode = "light" | "dark";
export const PALETTES = [
  { id: "mineral", label: "青灰", color: "oklch(.68 .06 200)" },
  { id: "ice", label: "冰蓝", color: "oklch(.68 .13 258)" },
  { id: "sand", label: "暖砂", color: "oklch(.72 .075 68)" },
  { id: "sage", label: "苔绿", color: "oklch(.66 .085 140)" },
  { id: "iris", label: "雾紫", color: "oklch(.64 .1 292)" },
  { id: "rose", label: "玫红", color: "oklch(.66 .095 350)" },
] as const;
export type PaletteId = (typeof PALETTES)[number]["id"];

export function applyTheme(mode: ThemeMode, palette: PaletteId) {
  document.documentElement.dataset.theme = mode;
  document.documentElement.dataset.palette = palette;
}

export function useTheme() {
  const [mode, setMode] = useState<ThemeMode>(() => {
    try {
      return (localStorage.getItem("detexam_theme") as ThemeMode) || "light";
    } catch {
      return "light";
    }
  });
  const [palette, setPalette] = useState<PaletteId>(() => {
    try {
      return (localStorage.getItem("detexam_palette") as PaletteId) || "mineral";
    } catch {
      return "mineral";
    }
  });
  useEffect(() => {
    applyTheme(mode, palette);
    try {
      localStorage.setItem("detexam_theme", mode);
      localStorage.setItem("detexam_palette", palette);
    } catch {
      // sandboxed iframe without allow-same-origin: keep theme in memory
    }
  }, [mode, palette]);
  const toggleMode = useCallback(() => setMode((m) => (m === "light" ? "dark" : "light")), []);
  return { mode, setMode, palette, setPalette, toggleMode };
}
