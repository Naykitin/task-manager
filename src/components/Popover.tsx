import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { IconKebab } from "./Icons.tsx";

interface PopoverProps {
  anchorRef: RefObject<HTMLElement>;
  onClose: () => void;
  children: ReactNode;
  /** Which edge of the anchor the popover lines up with. */
  align?: "start" | "end";
  /** Open beside the anchor (to its right) instead of below it: for a vertical rail. */
  side?: boolean;
  className?: string;
  id?: string;
  role?: string;
  label?: string;
}

/**
 * Small floating panel anchored to a button, rendered in a portal so card and
 * column overflow never clips it. Closes on Esc (focus returns to the anchor),
 * on a click outside, and when the page scrolls or resizes.
 */
export function Popover({
  anchorRef,
  onClose,
  children,
  align = "end",
  side = false,
  className,
  id,
  role = "menu",
  label,
}: PopoverProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{
    top: number;
    left: number;
    origin: "side-left" | "top-start" | "top-end" | "bottom-start" | "bottom-end";
  } | null>(null);

  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    const el = ref.current;
    if (!anchor || !el) return;
    const a = anchor.getBoundingClientRect();
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const margin = 8;
    let left = side ? a.right + 6 : align === "end" ? a.right - w : a.left;
    left = Math.max(margin, Math.min(left, window.innerWidth - w - margin));
    let top = side ? a.top : a.bottom + 6;
    let openedUp = false;
    // Not enough room below: open upward when that fits better.
    if (side) {
      top = Math.max(margin, Math.min(top, window.innerHeight - h - margin));
    } else if (top + h > window.innerHeight - margin && a.top - 6 - h >= margin) {
      top = a.top - 6 - h;
      openedUp = true;
    }
    const origin = side
      ? "side-left"
      : openedUp
        ? align === "end"
          ? "bottom-end"
          : "bottom-start"
        : align === "end"
          ? "top-end"
          : "top-start";
    setPos({ top, left, origin });
  }, [anchorRef, align, side]);

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (ref.current?.contains(t) || anchorRef.current?.contains(t)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        anchorRef.current?.focus();
        onClose();
      }
    };
    const onMove = (e: Event) => {
      if (ref.current?.contains(e.target as Node)) return;
      onClose();
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    // A resize (rotation, fold, window drag) closes the menu; if the focus was
    // inside it, hand the focus back to the button instead of dropping it.
    const onResize = () => {
      const a = document.activeElement;
      if (!a || a === document.body || ref.current?.contains(a)) anchorRef.current?.focus();
      onClose();
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onMove, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onMove, true);
    };
  }, [anchorRef, onClose]);

  // Move focus in so the keyboard can drive the menu straight away.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    (el.querySelector<HTMLElement>('[role^="menuitem"], button, [tabindex]') ?? el).focus();
  }, []);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (role !== "menu") return;
    const items = Array.from(
      ref.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)') ?? [],
    );
    if (items.length === 0) return;
    const i = items.indexOf(document.activeElement as HTMLElement);
    let next = -1;
    if (e.key === "ArrowDown") next = (i + 1) % items.length;
    else if (e.key === "ArrowUp") next = (i - 1 + items.length) % items.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = items.length - 1;
    else if (e.key === "Tab") {
      onClose();
      return;
    }
    if (next >= 0) {
      e.preventDefault();
      items[next].focus();
    }
  };

  return createPortal(
    <div
      ref={ref}
      id={id}
      role={role}
      aria-label={label}
      tabIndex={-1}
      className={`popover ${className ?? ""}`}
      data-origin={pos?.origin}
      style={{
        top: pos?.top ?? 0,
        left: pos?.left ?? 0,
        visibility: pos ? "visible" : "hidden",
      }}
      onKeyDown={onKeyDown}
    >
      {children}
    </div>,
    document.body,
  );
}

export interface MenuEntry {
  label: string;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
}

interface KebabProps {
  /** Accessible name, e.g. "Task actions: Fix login". */
  label: string;
  items: MenuEntry[];
  className?: string;
  /** Quiet note above the items (not focusable). */
  header?: ReactNode;
  /** Extra class for the popover itself. */
  popoverClassName?: string;
}

/** A "⋯" button that opens a menu of actions. */
export function KebabMenu({ label, items, className, header, popoverClassName }: KebabProps) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const close = () => setOpen(false);

  return (
    <>
      <button
        ref={ref}
        type="button"
        className={`icon-btn kebab ${className ?? ""}`}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((v) => !v)}
      >
        <IconKebab />
      </button>
      {open && (
        <Popover anchorRef={ref} onClose={close} id={menuId} label={label} className={popoverClassName}>
          {header}
          {items.map((it) => (
            <button
              key={it.label}
              type="button"
              role="menuitem"
              className={it.danger ? "menu-item danger" : "menu-item"}
              disabled={it.disabled}
              onClick={() => {
                close();
                it.onSelect();
              }}
            >
              <span className="ellipsis" title={it.label}>{it.label}</span>
            </button>
          ))}
        </Popover>
      )}
    </>
  );
}
