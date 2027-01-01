import { useEffect, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useBodyScrollLock } from "../layout";

/**
 * Narrow-screen container for side panels (Blora assistant, paper source).
 * On wide screens it renders its children as a normal column (`className`).
 * On narrow screens it becomes a centered bottom sheet with a backdrop;
 * clicking the backdrop or pressing Escape closes it when `onClose` is
 * provided. The sheet is portaled to <body> so `position: fixed` is relative
 * to the viewport — `.shell` keeps a transform from its entrance animation,
 * which would otherwise become the containing block and push the sheet off
 * screen. All three Blora entry points (Library / PaperEditor / Practice)
 * share this behavior so panel placement stays consistent at every width.
 */
export function NarrowSheet({
  narrow,
  open,
  onClose,
  className,
  sheetClassName,
  layerClassName,
  backdropClassName,
  label,
  children,
}: {
  narrow: boolean;
  open: boolean;
  onClose?: () => void;
  className?: string;
  sheetClassName?: string;
  layerClassName?: string;
  backdropClassName?: string;
  label?: string;
  children: ReactNode;
}) {
  useBodyScrollLock(narrow && open);
  useEffect(() => {
    if (!narrow || !open || !onClose) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [narrow, open, onClose]);

  if (!open) return null;
  if (!narrow) {
    return <aside className={className}>{children}</aside>;
  }
  return createPortal(
    <div
      className={`blora-sheet-layer ${layerClassName ?? ""}`}
      role="dialog"
      aria-modal="true"
      aria-label={label}
    >
      <div className={`blora-sheet-backdrop ${backdropClassName ?? ""}`} onClick={onClose} />
      <aside className={`blora-sheet ${sheetClassName ?? ""} ${className ?? ""}`}>{children}</aside>
    </div>,
    document.body,
  );
}

/** Blora assistant panel wrapper (takes care of the shared .blora-panel context). */
export function BloraNarrowSheet(props: Omit<Parameters<typeof NarrowSheet>[0], "label">) {
  return <NarrowSheet {...props} label="Blora 助手" />;
}
