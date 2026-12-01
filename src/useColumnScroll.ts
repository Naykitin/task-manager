import { useCallback, useRef } from "react";

/**
 * Keeps the board's horizontal scroll meaningful when the layout resizes.
 * Column width changes with the layout (85vw on phones, 280px on tablets,
 * 300px on desktop), so a pixel scrollLeft would land on another column.
 * We remember the position in column units and put it back, but only when the
 * container is resized: user scrolling, scroll-snap and dnd-kit's drag
 * autoscroll are never touched.
 *
 * Use as a ref callback on the scrolling element.
 */
export function useColumnScroll(): (el: HTMLElement | null) => void {
  const cleanup = useRef<(() => void) | null>(null);

  return useCallback((el: HTMLElement | null) => {
    cleanup.current?.();
    cleanup.current = null;
    if (!el) return;

    const stepOf = () => {
      const col = el.querySelector<HTMLElement>(".column");
      if (!col) return 0;
      const gap = parseFloat(getComputedStyle(el).columnGap) || 0;
      return col.offsetWidth + gap;
    };

    let lastStep = stepOf();
    let lastWidth = el.clientWidth;
    let pos = lastStep > 0 ? el.scrollLeft / lastStep : 0; // scrollLeft in column units
    let settling = 0;

    const onScroll = () => {
      // Ignore scrolls caused by our own restore or by the browser clamping
      // after a layout change we have not handled yet.
      if (settling > 0 || stepOf() !== lastStep || el.clientWidth !== lastWidth) return;
      pos = lastStep > 0 ? el.scrollLeft / lastStep : 0;
    };

    const ro = new ResizeObserver(() => {
      const step = stepOf();
      const width = el.clientWidth;
      if (step === lastStep && width === lastWidth) return;
      lastStep = step;
      lastWidth = width;
      if (step <= 0) return;
      settling = 3;
      el.scrollTo({ left: pos * step, behavior: "instant" as ScrollBehavior });
      const release = () => {
        if (--settling > 0) requestAnimationFrame(release);
      };
      requestAnimationFrame(release);
    });

    el.addEventListener("scroll", onScroll, { passive: true });
    ro.observe(el);
    cleanup.current = () => {
      el.removeEventListener("scroll", onScroll);
      ro.disconnect();
    };
  }, []);
}
