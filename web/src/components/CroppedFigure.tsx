import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { withBasePath } from "../api";
import { IconClose, IconCrop } from "../icons";

const imageCache = new Map<string, Promise<HTMLImageElement>>();

function loadImage(src: string): Promise<HTMLImageElement> {
  const resolved = withBasePath(src);
  let cached = imageCache.get(resolved);
  if (!cached) {
    cached = new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => resolve(img);
      img.onerror = () => {
        imageCache.delete(resolved);
        reject(new Error("原图加载失败"));
      };
      img.src = resolved;
    });
    imageCache.set(resolved, cached);
    // Bound cache to ~16 originals so long review sessions do not accumulate tens of full-res photos.
    if (imageCache.size > 16) {
      const firstKey = imageCache.keys().next().value;
      if (firstKey) imageCache.delete(firstKey);
    }
  }
  return cached;
}

function drawCrop(canvas: HTMLCanvasElement, img: HTMLImageElement, bbox: number[], padRatio = 0.015) {
  const iw = img.naturalWidth || img.width;
  const ih = img.naturalHeight || img.height;
  if (!iw || !ih || bbox.length < 4) return { w: 1, h: 1 };
  const padX = (bbox[2] - bbox[0]) * padRatio * 10;
  const padY = (bbox[3] - bbox[1]) * padRatio * 10;
  const x0 = Math.max(0, ((bbox[0] - padX) / 1000) * iw);
  const y0 = Math.max(0, ((bbox[1] - padY) / 1000) * ih);
  const x1 = Math.min(iw, ((bbox[2] + padX) / 1000) * iw);
  const y1 = Math.min(ih, ((bbox[3] + padY) / 1000) * ih);
  const sw = Math.max(1, x1 - x0);
  const sh = Math.max(1, y1 - y0);
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const cw = Math.min(1800, Math.max(64, Math.round(sw * dpr)));
  const ch = Math.max(32, Math.round((cw * sh) / sw));
  if (canvas.width !== cw || canvas.height !== ch) {
    canvas.width = cw;
    canvas.height = ch;
  }
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, x0, y0, sw, sh, 0, 0, cw, ch);
  }
  return { w: cw, h: ch };
}

/**
 * High-resolution 1:1 crop rendered from the original photo via <canvas>.
 * Works for JPEG/PNG/WebP and preserves pen marks (accepted by user). Click to zoom.
 */
export function CroppedFigure({
  sourceUrl,
  bbox,
  label,
  maxHeight = 240,
  zoomable = true,
  className,
}: {
  sourceUrl: string;
  bbox: number[];
  label?: string;
  maxHeight?: number;
  zoomable?: boolean;
  className?: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [aspect, setAspect] = useState<number>(2.4);
  const [error, setError] = useState<string | null>(null);
  const [zoomOpen, setZoomOpen] = useState(false);
  const zoomCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [imgReady, setImgReady] = useState<HTMLImageElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    if (!sourceUrl || bbox.length < 4) {
      setError("缺少原图定位");
      return;
    }
    loadImage(sourceUrl)
      .then((img) => {
        if (cancelled) return;
        setImgReady(img);
        if (canvasRef.current) {
          const { w, h } = drawCrop(canvasRef.current, img, bbox);
          setAspect(w / h);
        }
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : "图片加载失败");
      });
    return () => { cancelled = true; };
  }, [sourceUrl, JSON.stringify(bbox)]);

  useEffect(() => {
    if (!zoomOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setZoomOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [zoomOpen]);

  useEffect(() => {
    if (zoomOpen && imgReady && zoomCanvasRef.current) {
      drawCrop(zoomCanvasRef.current, imgReady, bbox, 0.01);
    }
  }, [zoomOpen, imgReady, JSON.stringify(bbox)]);

  void aspect;
  const boxStyle: React.CSSProperties = {
    maxHeight: `${maxHeight}px`,
    width: "100%",
    textAlign: "center",
    background: "rgba(0,0,0,0.03)",
    borderRadius: 10,
  };

  return (
    <figure className={`cropped-figure${className ? ` ${className}` : ""}`} style={{ margin: 0 }}>
      {error ? (
        <div className="cropped-figure-fallback muted small" style={{ height: 72 }}>{error}</div>
      ) : (
        <div
          className={`cropped-figure-canvas-wrap${zoomable ? " is-zoomable" : ""}`}
          style={boxStyle}
          onClick={() => { if (zoomable) setZoomOpen(true); }}
          role={zoomable ? "button" : undefined}
          tabIndex={zoomable ? 0 : undefined}
          onKeyDown={(e) => { if (zoomable && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); setZoomOpen(true); } }}
          title={zoomable ? "点击放大原图局部（含手写与红笔痕迹）" : undefined}
        >
          <canvas ref={canvasRef} style={{ maxWidth: "100%", maxHeight: `${maxHeight}px`, width: "auto", height: "auto", display: "block", margin: "0 auto", borderRadius: 10 }} />
        </div>
      )}
      {(label || zoomable) && (
        <figcaption className="cropped-figure-cap small muted">
          {zoomable && <IconCrop width={13} height={13} />}
          <span>{label || (zoomable ? "原图局部 · 点击放大" : "")}</span>
        </figcaption>
      )}
      {zoomOpen &&
        typeof document !== "undefined" &&
        createPortal(
          <div className="cropped-figure-modal" role="dialog" aria-modal="true" onClick={() => setZoomOpen(false)}>
            <div className="cropped-figure-modal-inner" onClick={(e) => e.stopPropagation()}>
              <div className="cropped-figure-modal-head">
                <strong>{label || "原图局部放大"}</strong>
                <button type="button" className="icon-btn" onClick={() => setZoomOpen(false)} aria-label="关闭放大图">
                  <IconClose width={18} height={18} />
                </button>
              </div>
              <div className="cropped-figure-modal-body">
                <canvas ref={zoomCanvasRef} style={{ maxWidth: "100%", height: "auto", display: "block", margin: "0 auto" }} />
              </div>
            </div>
          </div>,
          document.body,
        )}
    </figure>
  );
}

export interface QuestionFigureItem {
  label?: string;
  bbox: number[];
  sourceUrl: string;
}

export function QuestionFigures({ figures, maxHeight = 260 }: { figures?: QuestionFigureItem[] | null; maxHeight?: number }) {
  if (!figures || !figures.length) return null;
  const valid = figures.filter((f) => f.sourceUrl && Array.isArray(f.bbox) && f.bbox.length >= 4);
  if (!valid.length) return null;
  return (
    <div className="question-figures">
      {valid.map((f, i) => (
        <CroppedFigure key={`${f.sourceUrl}-${i}`} sourceUrl={f.sourceUrl} bbox={f.bbox} label={f.label || `配图 ${i + 1}`} maxHeight={maxHeight} />
      ))}
    </div>
  );
}
