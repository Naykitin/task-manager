import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";

export interface SegOption<T extends string> {
  id: T;
  label: string;
  icon?: ReactNode;
  ariaLabel?: string;
  title?: string;
}

interface Props<T extends string> {
  options: SegOption<T>[];
  /** null: none active (e.g. another page is open); the thumb collapses. */
  value: T | null;
  onChange: (id: T) => void;
  label: string;
  /**
   * "nav": switches the page (aria-current). "radio": picks one value.
   * "tabs": tablist for panels with ids `${idPrefix}-panel-${id}`; arrow keys move between tabs.
   */
  kind?: "nav" | "radio" | "tabs";
  idPrefix?: string;
  /** Extra classes on the container / on every button (the old nav styles keep working). */
  className?: string;
  itemClassName?: string;
  /** No pill chrome: the thumb is the only decoration (side lists, rail, dock). */
  bare?: boolean;
}

/**
 * A pill with a sliding thumb under the active option. The thumb is measured from
 * the active button and moved with two CSS variables (set through CSSOM, so no
 * inline <style>); it does not animate on first paint or with reduced motion.
 */
export function Segmented<T extends string>({ options, value, onChange, label, kind = "radio", idPrefix, className, itemClassName, bare }: Props<T>) {
  const root = useRef<HTMLDivElement>(null);

  const place = () => {
    const el = root.current;
    const btn = el?.querySelector<HTMLElement>(".seg-btn.active");
    if (!el) return;
    if (!btn) {
      el.style.setProperty("--seg-w", "0px");
      el.style.setProperty("--seg-h", "0px");
      return;
    }
    el.style.setProperty("--seg-x", `${btn.offsetLeft}px`);
    el.style.setProperty("--seg-y", `${btn.offsetTop}px`);
    el.style.setProperty("--seg-w", `${btn.offsetWidth}px`);
    el.style.setProperty("--seg-h", `${btn.offsetHeight}px`);
  };

  useLayoutEffect(place, [value, options]);

  // In a list that scrolls sideways (Settings sections on a phone), bring the active
  // item into view; only the list scrolls, never the page.
  useEffect(() => {
    const el = root.current;
    const btn = el?.querySelector<HTMLElement>(".seg-btn.active");
    if (!el || !btn || el.scrollWidth <= el.clientWidth) return;
    el.scrollTo({ left: btn.offsetLeft - (el.clientWidth - btn.offsetWidth) / 2, behavior: "smooth" });
  }, [value]);

  useEffect(() => {
    const el = root.current;
    if (!el) return;
    // Animate only after the first placement, and keep the thumb right on resize / font load.
    const raf = requestAnimationFrame(() => el.setAttribute("data-ready", ""));
    const ro = new ResizeObserver(place);
    ro.observe(el);
    void document.fonts?.ready.then(place);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, []);

  function onKeyDown(e: React.KeyboardEvent, index: number) {
    if (kind !== "tabs") return;
    const last = options.length - 1;
    let next = index;
    if (e.key === "ArrowRight") next = index === last ? 0 : index + 1;
    else if (e.key === "ArrowLeft") next = index === 0 ? last : index - 1;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = last;
    else return;
    e.preventDefault();
    onChange(options[next].id);
    root.current?.querySelectorAll<HTMLElement>(".seg-btn")[next]?.focus();
  }

  const Tag = kind === "nav" ? "nav" : "div";
  return (
    <Tag
      ref={root as never}
      className={[
        "seg",
        kind === "tabs" && "seg-scroll",
        bare && "seg-bare",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
      aria-label={label}
      role={kind === "radio" ? "radiogroup" : kind === "tabs" ? "tablist" : undefined}
    >
      <span className="seg-thumb" aria-hidden="true" />
      {options.map((o, i) => {
        const active = o.id === value;
        return (
          <button
            key={o.id}
            type="button"
            className={["seg-btn", active && "active", itemClassName].filter(Boolean).join(" ")}
            aria-label={o.ariaLabel}
            title={o.title}
            {...(kind === "nav"
              ? { "aria-current": active ? ("page" as const) : undefined }
              : kind === "tabs"
                ? {
                    role: "tab",
                    id: `${idPrefix}-tab-${o.id}`,
                    "aria-selected": active,
                    "aria-controls": `${idPrefix}-panel-${o.id}`,
                    tabIndex: active ? 0 : -1,
                  }
                : { role: "radio", "aria-checked": active })}
            onClick={() => onChange(o.id)}
            onKeyDown={(e) => onKeyDown(e, i)}
          >
            {o.icon}
            {o.icon ? <span>{o.label}</span> : o.label}
          </button>
        );
      })}
    </Tag>
  );
}
