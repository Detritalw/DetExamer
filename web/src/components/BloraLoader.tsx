import { useEffect, useRef } from "react";

/**
 * Blora Agent's official morphing-star loader, ported from Blora Web
 * (`web/blora-agent.js`: BA_LOADER_SHAPES + mountBloraLoader, interval 420ms,
 * easeOutBack enter -> hold -> cubic shrink exit, `#fecb3e` star inside a glass pill).
 */

interface ShapeDef {
  d: string;
  mode: "stroke" | "fill";
  sw?: number;
  dash?: [number, number];
  fillRule?: string;
}

const BA_LOADER_INTERVAL = 420;

const BA_LOADER_SHAPES: ShapeDef[] = (() => {
  const starD = (n: number, outer = 44, inner = 18, start = -90) => {
    const pts: string[] = [];
    for (let i = 0; i < n * 2; i += 1) {
      const r = i % 2 === 0 ? outer : inner;
      const a = ((start + (i * 180) / n) * Math.PI) / 180;
      pts.push(`${(50 + r * Math.cos(a)).toFixed(2)} ${(50 + r * Math.sin(a)).toFixed(2)}`);
    }
    return `M${pts.join(" L")} Z`;
  };
  const polyD = (n: number, r = 40, start = -90) => {
    const pts: string[] = [];
    for (let i = 0; i < n; i += 1) {
      const a = ((start + (i * 360) / n) * Math.PI) / 180;
      pts.push(`${(50 + r * Math.cos(a)).toFixed(2)} ${(50 + r * Math.sin(a)).toFixed(2)}`);
    }
    return `M${pts.join(" L")} Z`;
  };
  const burstD = (count: number, innerR: number, outerR: number) => {
    const parts: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const a = (i * (360 / count) * Math.PI) / 180;
      parts.push(`M${(50 + innerR * Math.cos(a)).toFixed(2)} ${(50 + innerR * Math.sin(a)).toFixed(2)} L${(50 + outerR * Math.cos(a)).toFixed(2)} ${(50 + outerR * Math.sin(a)).toFixed(2)}`);
    }
    return parts.join(" ");
  };
  const circleD = (r: number) => `M50 ${50 - r} a${r} ${r} 0 1 0 0.01 0 Z`;
  const hexagramD = () => {
    const up: string[] = [];
    const dn: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const a1 = ((-90 + i * 120) * Math.PI) / 180;
      up.push(`${(50 + 42 * Math.cos(a1)).toFixed(2)} ${(50 + 42 * Math.sin(a1)).toFixed(2)}`);
      const a2 = ((30 + i * 120) * Math.PI) / 180;
      dn.push(`${(50 + 42 * Math.cos(a2)).toFixed(2)} ${(50 + 42 * Math.sin(a2)).toFixed(2)}`);
    }
    return `M${up.join(" L")} Z M${dn.join(" L")} Z`;
  };
  const gearD = (teeth: number, outerR: number, innerR: number) => {
    const total = teeth * 4;
    const pts: string[] = [];
    for (let i = 0; i < total; i += 1) {
      const m = i % 4;
      const r = m === 0 || m === 1 ? outerR : innerR;
      const a = ((i * 360) / total) * Math.PI / 180;
      pts.push(`${(50 + r * Math.cos(a)).toFixed(2)} ${(50 + r * Math.sin(a)).toFixed(2)}`);
    }
    return `M${pts.join(" L")} Z`;
  };

  const map: Record<string, ShapeDef> = {
    star4: { d: starD(4, 45, 14), mode: "stroke", sw: 5 },
    star5: { d: starD(5, 45, 18), mode: "stroke", sw: 5 },
    star6: { d: starD(6, 44, 20), mode: "stroke", sw: 5 },
    star7: { d: starD(7, 44, 21), mode: "stroke", sw: 4.5 },
    star8: { d: starD(8, 44, 22), mode: "stroke", sw: 4.5 },
    star9: { d: starD(9, 44, 24), mode: "stroke", sw: 4 },
    star10: { d: starD(10, 44, 26), mode: "stroke", sw: 4 },
    star12: { d: starD(12, 44, 30), mode: "stroke", sw: 3.5 },
    star15: { d: starD(15, 44, 34), mode: "stroke", sw: 3 },
    star3f: { d: starD(3, 45, 20), mode: "fill" },
    star4f: { d: starD(4, 45, 14), mode: "fill" },
    star5f: { d: starD(5, 45, 18), mode: "fill" },
    star6f: { d: starD(6, 44, 20), mode: "fill" },
    star8f: { d: starD(8, 44, 22), mode: "fill" },
    star10f: { d: starD(10, 44, 26), mode: "fill" },
    star12f: { d: starD(12, 44, 30), mode: "fill" },
    sharp3: { d: starD(3, 47, 10), mode: "stroke", sw: 4.5 },
    sharp5: { d: starD(5, 47, 12), mode: "stroke", sw: 4.5 },
    sharp8: { d: starD(8, 47, 15), mode: "stroke", sw: 4 },
    fat5: { d: starD(5, 40, 28), mode: "stroke", sw: 5 },
    fat8: { d: starD(8, 40, 30), mode: "stroke", sw: 5 },
    cross: { d: "M50 6 L57 43 L94 50 L57 57 L50 94 L43 57 L6 50 L43 43 Z", mode: "fill" },
    sparkle: { d: "M50 6 Q54 46 94 50 Q54 54 50 94 Q46 54 6 50 Q46 46 50 6 Z", mode: "fill" },
    hexagram: { d: hexagramD(), mode: "stroke", sw: 4.5 },
    david: { d: hexagramD(), mode: "fill" },
    burst4: { d: burstD(4, 12, 42), mode: "stroke", sw: 6 },
    burst6: { d: burstD(6, 14, 42), mode: "stroke", sw: 5 },
    burst8: { d: burstD(8, 15, 41), mode: "stroke", sw: 5.5 },
    burst12: { d: burstD(12, 20, 42), mode: "stroke", sw: 3.5 },
    burst16: { d: burstD(16, 22, 42), mode: "stroke", sw: 3 },
    tri: { d: polyD(3, 42), mode: "stroke", sw: 5 },
    sq: { d: polyD(4, 40, -45), mode: "stroke", sw: 5 },
    penta: { d: polyD(5, 42), mode: "stroke", sw: 5 },
    hexa: { d: polyD(6, 42), mode: "stroke", sw: 5 },
    octa: { d: polyD(8, 42), mode: "stroke", sw: 5 },
    deca: { d: polyD(10, 42), mode: "stroke", sw: 5 },
    dot: { d: circleD(28), mode: "fill" },
    circle: { d: circleD(38), mode: "stroke", sw: 5 },
    ring: { d: circleD(36), mode: "stroke", sw: 5.5, dash: [18, 12] },
    ringdot: { d: `${circleD(38)} ${circleD(12)}`, mode: "fill", fillRule: "evenodd" },
    gear6: { d: gearD(6, 42, 34), mode: "fill" },
    gear8: { d: gearD(8, 42, 34), mode: "fill" },
    gear12: { d: gearD(12, 42, 36), mode: "stroke", sw: 3.5 },
  };
  const ids = [
    "star4", "star5", "star6", "star7", "star8", "star9", "star10", "star12", "star15",
    "star3f", "star4f", "star5f", "star6f", "star8f", "star10f", "star12f",
    "sharp3", "sharp5", "sharp8", "fat5", "fat8", "cross", "sparkle", "hexagram", "david",
    "burst4", "burst6", "burst8", "burst12", "burst16", "tri", "sq", "penta", "hexa", "octa", "deca",
    "dot", "circle", "ring", "ringdot", "gear6", "gear8", "gear12",
  ];
  return ids.map((id) => map[id]);
})();

const easeOutBack = (t: number) => {
  const c1 = 1.70158;
  const c3 = c1 + 1;
  return 1 + c3 * (t - 1) ** 3 + c1 * (t - 1) ** 2;
};

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
}

/** The morphing star SVG driven by rAF on the DOM node (never re-renders with parent state). */
export function BloraStar({
  size = 24,
  active = true,
  className,
}: {
  size?: number;
  active?: boolean;
  className?: string;
}) {
  const svgRef = useRef<SVGSVGElement>(null);
  const pathRef = useRef<SVGPathElement>(null);

  useEffect(() => {
    const svg = svgRef.current;
    const path = pathRef.current;
    if (!svg || !path) return;
    const applyShape = (idx: number) => {
      const s = BA_LOADER_SHAPES[idx];
      path.setAttribute("d", s.d);
      if (s.mode === "fill") {
        path.setAttribute("fill", "currentColor");
        path.setAttribute("stroke", "none");
        path.removeAttribute("stroke-width");
        path.removeAttribute("stroke-linejoin");
        path.removeAttribute("stroke-linecap");
        if (s.fillRule) path.setAttribute("fill-rule", s.fillRule);
        else path.removeAttribute("fill-rule");
      } else {
        path.setAttribute("fill", "none");
        path.setAttribute("stroke", "currentColor");
        path.setAttribute("stroke-width", String(s.sw ?? 5));
        path.setAttribute("stroke-linejoin", "round");
        path.setAttribute("stroke-linecap", "round");
        path.removeAttribute("fill-rule");
        if (s.dash) path.setAttribute("stroke-dasharray", `${s.dash[0]} ${s.dash[1]}`);
        else path.removeAttribute("stroke-dasharray");
      }
    };

    applyShape(0);
    if (!active || prefersReducedMotion()) {
      svg.style.transform = "scale(1)";
      svg.style.opacity = "1";
      return;
    }

    let raf = 0;
    let idx = 0;
    let phase = 0;
    let lastNow = 0;
    const enterEnd = BA_LOADER_INTERVAL * 0.473;
    const holdEnd = enterEnd + BA_LOADER_INTERVAL * 0.255;
    const tick = (now: number) => {
      if (!svg.isConnected) return;
      if (!lastNow) lastNow = now;
      const dt = Math.min(64, now - lastNow);
      lastNow = now;
      phase += dt / BA_LOADER_INTERVAL;
      while (phase >= 1) {
        phase -= 1;
        idx = (idx + 1) % BA_LOADER_SHAPES.length;
        applyShape(idx);
      }
      const local = phase * BA_LOADER_INTERVAL;
      let scale: number;
      let op: number;
      if (local < enterEnd) {
        const p = local / enterEnd;
        scale = easeOutBack(p);
        op = Math.min(1, p * 3);
      } else if (local < holdEnd) {
        scale = 1;
        op = 1;
      } else {
        const e = (local - holdEnd) / (BA_LOADER_INTERVAL - holdEnd);
        scale = 1 - e * e * e;
        op = 1 - e * e;
      }
      svg.style.transform = `scale(${scale.toFixed(4)})`;
      svg.style.opacity = op.toFixed(3);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [active]);

  return (
    <svg ref={svgRef} className={`blora-star${className ? ` ${className}` : ""}`} viewBox="0 0 100 100" width={size} height={size} aria-hidden="true" style={{ width: size, height: size }}>
      <path ref={pathRef} d={BA_LOADER_SHAPES[0].d} fill="currentColor" />
    </svg>
  );
}

/**
 * Blora's glass loader pill (`#baLoader`), with Blora's pop-in mount and scale-out exit.
 */
export function BloraLoader({
  text = "正在加载…",
  size = 24,
  compact = false,
  staticOnly = false,
}: {
  text?: string;
  size?: number;
  compact?: boolean;
  staticOnly?: boolean;
}) {
  return (
    <div className={`blora-loader-pill${compact ? " is-compact" : ""}${staticOnly ? " is-leaving" : ""}`} role="status" aria-live="polite">
      <BloraStar size={size} active={!staticOnly} />
      <span className="blora-loader-text">{text}</span>
    </div>
  );
}

/** Blora's `.ba-work-status` inline status row (compact star + label). */
export function BloraWorkStatus({ text = "Blora 正在思考…" }: { text?: string }) {
  return (
    <div className="blora-work-status" role="status" aria-live="polite">
      <BloraStar size={18} />
      <span className="blora-work-status-text">{text}</span>
    </div>
  );
}

/** Full-area loading stage with soft halo and staggered reveal. */
export function BloraPageLoader({ text = "正在加载…", inFocus = false }: { text?: string; inFocus?: boolean }) {
  return (
    <div className={`blora-loader-stage${inFocus ? " in-focus" : ""}`}>
      <div className="blora-loader-halo" />
      <BloraLoader text={text} size={26} />
    </div>
  );
}
