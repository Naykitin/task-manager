import { useEffect, useRef, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";

interface Props {
  title: string;
  onClose: () => void;
  /** The button that opened the sheet; focus goes back to it on close. */
  returnFocusRef?: RefObject<HTMLElement>;
  children: ReactNode;
}

/** Phone-style sheet sliding up from the bottom. Esc or a tap outside closes it. */
export function BottomSheet({ title, onClose, returnFocusRef, children }: Props) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const returnTo = returnFocusRef?.current ?? null;
    const el = ref.current;
    (el?.querySelector<HTMLElement>('[aria-current="true"], button') ?? el)?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      returnTo?.focus();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return createPortal(
    <div className="sheet-backdrop" onPointerDown={onClose}>
      <div
        ref={ref}
        className="sheet"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <div className="sheet-grab" aria-hidden="true" />
        <div className="sheet-title">{title}</div>
        <div className="sheet-body">{children}</div>
      </div>
    </div>,
    document.body,
  );
}
