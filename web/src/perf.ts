import { useEffect, useState } from "react";

/**
 * 流畅度模式：
 * - auto：根据设备 CPU 核数 / 内存 / 系统减少动效偏好自动判断
 * - low ：关闭毛玻璃 backdrop-filter、晶液 SVG 透镜与页面转场动画，保证低配设备流畅
 * - full：始终开启完整玻璃与动效
 */
export type PerfPreference = "auto" | "low" | "full";

const STORAGE_KEY = "detexam_perf_mode";
const CHANGE_EVENT = "detexam-perf-change";

export function getPerfPreference(): PerfPreference {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    if (v === "low" || v === "full" || v === "auto") return v;
  } catch {
    // ignore storage restrictions
  }
  return "auto";
}

export function isLowEndHardware(): boolean {
  if (typeof navigator === "undefined") return false;
  try {
    const cores = navigator.hardwareConcurrency || 0;
    const mem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory || 0;
    const reduceMotion = Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
    const saveData = Boolean((navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData);
    return reduceMotion || saveData || (cores > 0 && cores <= 4) || (mem > 0 && mem <= 4);
  } catch {
    return false;
  }
}

let runtimeSlowDetected = false;

export function isLowPowerMode(): boolean {
  const pref = getPerfPreference();
  if (pref === "low") return true;
  if (pref === "full") return false;
  return runtimeSlowDetected || isLowEndHardware();
}

/**
 * Runtime frame-rate guard for `auto` mode: samples animation frame intervals
 * once per session; if sustained jank is observed (e.g. software rasterizer or
 * embedded WebView with many reported cores), drops to low-power rendering.
 */
export function startAdaptivePerfGuard(): void {
  if (typeof window === "undefined") return;
  if (getPerfPreference() !== "auto" || isLowPowerMode()) return;
  try { if (sessionStorage.getItem("detexam_perf_guard_done")) return; } catch {}
  let samples = 0;
  let slowFrames = 0;
  let startTs = 0;
  let lastTs = 0;
  const finish = () => {
    try { sessionStorage.setItem("detexam_perf_guard_done", "1"); } catch {}
    if (getPerfPreference() === "auto" && samples >= 20 && slowFrames >= 12) {
      runtimeSlowDetected = true;
      applyPerfMode();
      window.dispatchEvent(new Event(CHANGE_EVENT));
    }
  };
  const onFrame = (ts: number) => {
    if (document.hidden) {
      lastTs = 0;
      if (ts - startTs > 6000) finish();
      else requestAnimationFrame(onFrame);
      return;
    }
    if (startTs === 0) { startTs = ts; lastTs = ts; }
    const dt = ts - lastTs;
    lastTs = ts;
    if (dt > 0) {
      samples++;
      if (dt > 55) slowFrames++;
    }
    if (ts - startTs >= 2400 || samples >= 120) finish();
    else requestAnimationFrame(onFrame);
  };
  setTimeout(() => {
    if (getPerfPreference() === "auto" && !isLowPowerMode()) requestAnimationFrame(onFrame);
    else {
      try { sessionStorage.setItem("detexam_perf_guard_done", "1"); } catch {}
    }
  }, 1200);
}

export function applyPerfMode(): boolean {
  const low = isLowPowerMode();
  if (typeof document !== "undefined") {
    document.documentElement.dataset.perf = low ? "low" : "full";
  }
  return low;
}

export function setPerfPreference(pref: PerfPreference): void {
  try {
    localStorage.setItem(STORAGE_KEY, pref);
  } catch {
    // ignore
  }
  applyPerfMode();
  if (typeof window !== "undefined") window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function useLowPowerMode(): boolean {
  const [low, setLow] = useState(isLowPowerMode);
  useEffect(() => {
    const update = () => setLow(applyPerfMode());
    window.addEventListener(CHANGE_EVENT, update);
    return () => window.removeEventListener(CHANGE_EVENT, update);
  }, []);
  return low;
}
