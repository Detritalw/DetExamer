import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { IconCheck, IconChevronDown } from "../icons";

export interface SelectOption<T extends string = string> {
  value: T;
  label: string;
}

interface RefLike {
  current: HTMLElement | null;
}

function usePopoverPosition(
  open: boolean,
  triggerRef: RefLike,
  width: number,
  estimatedHeight: number,
): { left: number; top?: number; bottom?: number; width: number } {
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number; width: number }>({
    left: 0,
    top: 0,
    width,
  });
  useLayoutEffect(() => {
    if (!open) return;
    const update = () => {
      const el = triggerRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      const w = Math.max(width, r.width);
      const left = Math.min(Math.max(8, r.left), Math.max(8, window.innerWidth - w - 8));
      const spaceBelow = window.innerHeight - r.bottom;
      if (spaceBelow < estimatedHeight && r.top > spaceBelow) {
        setPos({ left, bottom: window.innerHeight - r.top + 6, width: w });
      } else {
        setPos({ left, top: r.bottom + 6, width: w });
      }
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [open, triggerRef, width, estimatedHeight]);
  return pos;
}

function useDismiss(open: boolean, onClose: () => void, ...refs: RefLike[]): void {
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (refs.some((r) => r.current?.contains(target))) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
    // refs are stable ref objects
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, onClose]);
}

/* ---------------- Custom glass select ---------------- */
export function GlassSelect<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  placeholder = "请选择",
  disabled,
  className = "",
  style,
}: {
  value: T | "";
  options: SelectOption<T>[];
  onChange: (value: T) => void;
  ariaLabel?: string;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  style?: CSSProperties;
}) {
  const [open, setOpen] = useState(false);
  const [cursor, setCursor] = useState(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const pos = usePopoverPosition(open, triggerRef, 180, Math.min(options.length * 36 + 16, 300));
  const selectedIndex = Math.max(
    0,
    options.findIndex((o) => o.value === value),
  );
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, close, triggerRef, popRef);

  useEffect(() => {
    if (!open) return;
    setCursor(selectedIndex);
    requestAnimationFrame(() => {
      popRef.current?.querySelector<HTMLElement>(".ui-option.on, .ui-option.cursor")?.scrollIntoView({ block: "nearest" });
    });
  }, [open, selectedIndex]);

  useEffect(() => {
    if (!open || options.length === 0) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setCursor((c) => (c + 1) % options.length);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setCursor((c) => (c - 1 + options.length) % options.length);
      } else if (e.key === "Enter") {
        e.preventDefault();
        const o = options[cursor];
        if (o) {
          onChange(o.value);
          close();
          triggerRef.current?.focus();
        }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, cursor, options, onChange, close]);

  const selected = options.find((o) => o.value === value);

  return (
    <>
      <button
        type="button"
        ref={triggerRef}
        className={`ui-select-trigger ${open ? "open" : ""} ${className}`}
        style={style}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        <span className={`ui-select-value ${selected ? "" : "placeholder"}`}>{selected ? selected.label : placeholder}</span>
        <span className="ui-select-caret" aria-hidden="true">
          <IconChevronDown width={14} height={14} />
        </span>
      </button>
      {open &&
        createPortal(
          <div
            ref={popRef}
            className="ui-popover ui-select-pop"
            role="listbox"
            aria-label={ariaLabel}
            style={{
              position: "fixed",
              left: pos.left,
              width: pos.width,
              ...(pos.top != null ? { top: pos.top } : { bottom: pos.bottom }),
            }}
          >
            {options.map((o, i) => (
              <button
                key={o.value}
                type="button"
                role="option"
                aria-selected={o.value === value}
                className={`ui-option ${o.value === value ? "on" : ""} ${i === cursor ? "cursor" : ""}`}
                onMouseEnter={() => setCursor(i)}
                onClick={() => {
                  onChange(o.value);
                  close();
                  triggerRef.current?.focus();
                }}
              >
                <span>{o.label}</span>
                {o.value === value && <span className="ui-option-check"><IconCheck width={13} height={13} /></span>}
              </button>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}

/* ---------------- Glass switch ---------------- */
export function GlassSwitch({
  checked,
  onChange,
  disabled,
  ariaLabel,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  ariaLabel?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      className={`ui-switch ${checked ? "on" : ""}`}
      onClick={() => onChange(!checked)}
    >
      <span className="ui-switch-knob" />
    </button>
  );
}

/* ---------------- Confirm dialog ---------------- */
export interface ConfirmOptions {
  title?: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
}

const ConfirmContext = createContext<(options: ConfirmOptions) => Promise<boolean>>(async () => false);

export function useConfirm() {
  return useContext(ConfirmContext);
}

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<{ options: ConfirmOptions; resolve: (v: boolean) => void } | null>(null);
  const confirm = useCallback(
    (options: ConfirmOptions) => new Promise<boolean>((resolve) => setState({ options, resolve })),
    [],
  );
  const finish = useCallback(
    (value: boolean) => {
      setState((cur) => {
        cur?.resolve(value);
        return null;
      });
    },
    [],
  );
  useEffect(() => {
    if (!state) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        finish(false);
      } else if (e.key === "Enter") {
        e.preventDefault();
        finish(true);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [state, finish]);

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      {state &&
        createPortal(
          <div
            className="ui-modal-backdrop"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) finish(false);
            }}
          >
            <div className="confirm-dialog" role="alertdialog" aria-modal="true" aria-label={state.options.title ?? "请确认"}>
              <h3>{state.options.title ?? "请确认"}</h3>
              <p className="confirm-message">{state.options.message}</p>
              <div className="confirm-actions">
                <button type="button" className="btn ghost" onClick={() => finish(false)}>
                  {state.options.cancelText ?? "取消"}
                </button>
                <button
                  type="button"
                  className={`btn ${state.options.danger ? "danger-solid" : "primary"}`}
                  onClick={() => finish(true)}
                  autoFocus
                >
                  {state.options.confirmText ?? "确定"}
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </ConfirmContext.Provider>
  );
}

/* ---------------- Date picker ---------------- */
function parseISODate(value: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(d.getTime()) ? null : d;
}
function toISODate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function formatDateDisplay(value: string): string {
  const d = parseISODate(value);
  return d ? `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日` : "";
}

export function DatePicker({
  value,
  onChange,
  placeholder = "选择日期",
  ariaLabel,
  style,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  ariaLabel?: string;
  style?: CSSProperties;
}) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState(() => {
    const d = parseISODate(value) ?? new Date();
    return { y: d.getFullYear(), m: d.getMonth() };
  });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const pos = usePopoverPosition(open, triggerRef, 288, 336);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, close, triggerRef, popRef);

  const openPicker = () => {
    const d = parseISODate(value) ?? new Date();
    setView({ y: d.getFullYear(), m: d.getMonth() });
    setOpen((o) => !o);
  };
  const shiftMonth = (delta: number) => {
    setView((v) => {
      const d = new Date(v.y, v.m + delta, 1);
      return { y: d.getFullYear(), m: d.getMonth() };
    });
  };

  const first = new Date(view.y, view.m, 1);
  const offset = (first.getDay() + 6) % 7; // Monday-first
  const todayIso = toISODate(new Date());
  const cells: Array<{ date: Date; iso: string; inMonth: boolean }> = [];
  for (let i = 0; i < 42; i++) {
    const date = new Date(view.y, view.m, 1 - offset + i);
    cells.push({ date, iso: toISODate(date), inMonth: date.getMonth() === view.m });
  }

  return (
    <>
      <button
        type="button"
        ref={triggerRef}
        className={`ui-select-trigger ui-date-trigger ${open ? "open" : ""}`}
        style={style}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={ariaLabel ?? "选择日期"}
        onClick={openPicker}
      >
        <span className={`ui-select-value ${value ? "" : "placeholder"}`}>{value ? formatDateDisplay(value) : placeholder}</span>
        <span className="ui-select-caret" aria-hidden="true">
          <IconChevronDown width={14} height={14} />
        </span>
      </button>
      {open &&
        createPortal(
          <div
            ref={popRef}
            className="ui-popover ui-calendar"
            role="dialog"
            aria-label={ariaLabel ?? "选择日期"}
            style={{
              position: "fixed",
              left: pos.left,
              width: pos.width,
              ...(pos.top != null ? { top: pos.top } : { bottom: pos.bottom }),
            }}
          >
            <div className="ui-cal-head">
              <button type="button" className="ui-cal-nav" onClick={() => shiftMonth(-1)} aria-label="上个月">
                ‹
              </button>
              <strong>
                {view.y}年{view.m + 1}月
              </strong>
              <button type="button" className="ui-cal-nav" onClick={() => shiftMonth(1)} aria-label="下个月">
                ›
              </button>
            </div>
            <div className="ui-cal-week">
              {["一", "二", "三", "四", "五", "六", "日"].map((w) => (
                <span key={w}>{w}</span>
              ))}
            </div>
            <div className="ui-cal-grid">
              {cells.map((c) => (
                <button
                  key={c.iso}
                  type="button"
                  className={`ui-cal-day ${c.inMonth ? "" : "dim"} ${c.iso === value ? "on" : ""} ${c.iso === todayIso ? "today" : ""}`}
                  onClick={() => {
                    onChange(c.iso);
                    close();
                    triggerRef.current?.focus();
                  }}
                >
                  {c.date.getDate()}
                </button>
              ))}
            </div>
            <div className="ui-cal-foot">
              <button
                type="button"
                className="ui-cal-action"
                onClick={() => {
                  onChange(todayIso);
                  close();
                  triggerRef.current?.focus();
                }}
              >
                今天
              </button>
              <button
                type="button"
                className="ui-cal-action"
                onClick={() => {
                  onChange("");
                  close();
                  triggerRef.current?.focus();
                }}
              >
                清除
              </button>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

/* ---------------- Time picker ---------------- */
export function TimePicker({
  value,
  onChange,
  ariaLabel,
}: {
  value: string | null;
  onChange: (value: string | null) => void;
  ariaLabel?: string;
}) {
  const hour = value ? value.slice(0, 2) : "";
  const minute = value ? value.slice(3, 5) : "";
  const hours: SelectOption[] = Array.from({ length: 24 }, (_, i) => {
    const v = String(i).padStart(2, "0");
    return { value: v, label: `${v} 时` };
  });
  const minuteSet = new Set(Array.from({ length: 12 }, (_, i) => String(i * 5).padStart(2, "0")));
  if (minute) minuteSet.add(minute);
  const minutes: SelectOption[] = Array.from(minuteSet)
    .sort()
    .map((m) => ({ value: m, label: `${m} 分` }));
  return (
    <div className="ui-time" aria-label={ariaLabel}>
      <GlassSelect
        value={hour}
        options={hours}
        placeholder="时"
        ariaLabel={`${ariaLabel ?? "时间"}小时`}
        onChange={(h) => onChange(`${h}:${minute || "00"}`)}
      />
      <GlassSelect
        value={minute}
        options={minutes}
        placeholder="分"
        ariaLabel={`${ariaLabel ?? "时间"}分钟`}
        onChange={(m) => onChange(`${hour || "08"}:${m}`)}
      />
      {value && (
        <button type="button" className="btn ghost" style={{ height: 36 }} onClick={() => onChange(null)}>
          清除
        </button>
      )}
    </div>
  );
}

/* ---------------- Number stepper ---------------- */
export function NumberStepper({
  value,
  min,
  max,
  step = 1,
  onChange,
  ariaLabel,
  style,
}: {
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (value: number) => void;
  ariaLabel?: string;
  style?: CSSProperties;
}) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const clamp = (n: number) => Math.min(max, Math.max(min, n));
  const commit = (raw: string) => {
    const n = Number(raw);
    if (raw.trim() !== "" && Number.isFinite(n)) {
      const next = clamp(Math.round(n));
      onChange(next);
      setText(String(next));
    } else {
      setText(String(value));
    }
  };
  return (
    <div className="ui-stepper" style={style}>
      <button
        type="button"
        className="ui-step-btn"
        disabled={value <= min}
        onClick={() => onChange(clamp(value - step))}
        aria-label="减少"
      >
        −
      </button>
      <input
        className="ui-step-input"
        inputMode="numeric"
        aria-label={ariaLabel}
        value={text}
        onChange={(e) => setText(e.target.value.replace(/[^\d]/g, ""))}
        onBlur={(e) => commit(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          if (e.key === "ArrowUp") {
            e.preventDefault();
            onChange(clamp(value + step));
          }
          if (e.key === "ArrowDown") {
            e.preventDefault();
            onChange(clamp(value - step));
          }
        }}
      />
      <button
        type="button"
        className="ui-step-btn"
        disabled={value >= max}
        onClick={() => onChange(clamp(value + step))}
        aria-label="增加"
      >
        +
      </button>
    </div>
  );
}
