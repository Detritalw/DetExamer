import type { CSSProperties } from "react";

/**
 * Blora Agent's identity mark: always use Blora's brand avatar image instead of
 * a Fluent icon wherever the agent is represented in the UI.
 */
export function BloraAvatar({
  size = 20,
  className,
  style,
}: {
  size?: number;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <img
      src="/brand/avatar.jpg"
      alt=""
      width={size}
      height={size}
      className={`blora-avatar${className ? ` ${className}` : ""}`}
      style={{ width: size, height: size, ...style }}
      draggable={false}
    />
  );
}

/** Icon-slot compatible wrapper (accepts width/height like the Fluent icon components). */
export function BloraMark({
  width = 16,
  className,
  style,
}: {
  width?: number | string;
  height?: number | string;
  className?: string;
  style?: CSSProperties;
}) {
  const size = typeof width === "number" ? width : Number(width) || 16;
  return <BloraAvatar size={size} className={className} style={style} />;
}
