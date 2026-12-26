import type { ReactNode } from "react";
import { IconArrowLeft } from "../../icons";

export function FocusBar({
  title,
  onExit,
  meta,
  children,
}: {
  title: string;
  onExit: () => void;
  /** Secondary line under the title: progress, timer, status pills. */
  meta?: ReactNode;
  /** Right-hand actions (答题卡 / 问 Blora). */
  children?: ReactNode;
}) {
  return (
    <header className="focus-bar glass">
      <button className="btn ghost focus-back-btn" onClick={onExit} aria-label="退出">
        <IconArrowLeft width={16} height={16} />
        <span className="focus-back-label">退出</span>
      </button>
      <div className="focus-bar-main">
        <div className="focus-title">{title}</div>
        {meta != null && <div className="focus-bar-meta">{meta}</div>}
      </div>
      <div className="focus-bar-right">{children}</div>
    </header>
  );
}
