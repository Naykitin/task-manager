import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { useDndContext } from "@dnd-kit/core";

/**
 * The card being dragged hangs from the point it was grabbed: pulling it sideways
 * makes it lag and swing, then settle (a damped spring on the pointer's speed).
 * Pure CSSOM (no inline <style>), off with prefers-reduced-motion.
 */
export function SwingOverlay({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const s = useRef({ x: 0, lastX: 0, lever: 0, angle: 0, vel: 0, raf: 0 });
  // The overlay mounts after the drag has started, so read the grab point from
  // the context instead of waiting for a start event we would have missed.
  const { activatorEvent, activeNodeRect } = useDndContext();

  useLayoutEffect(() => {
    const el = ref.current;
    const ev = activatorEvent as PointerEvent | null;
    if (!el || !ev || !activeNodeRect || typeof ev.clientY !== "number") return;
    const gx = Math.min(Math.max(ev.clientX - activeNodeRect.left, 0), activeNodeRect.width);
    const gy = Math.min(Math.max(ev.clientY - activeNodeRect.top, 0), activeNodeRect.height);
    // Grab near the top: the card hangs below the pivot and swings freely;
    // grab near the bottom and it tips the other way.
    const lever = (activeNodeRect.height / 2 - gy) / Math.max(activeNodeRect.height / 2, 1);
    // Never fully still, even when grabbed dead centre.
    s.current.lever = lever < 0 ? Math.min(lever, -0.35) : Math.max(lever, 0.35);
    s.current.x = s.current.lastX = ev.clientX;
    el.style.transformOrigin = `${gx}px ${gy}px`;
    // Only the first render of this drag matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      s.current.x = e.clientX;
    };
    window.addEventListener("pointermove", onMove);
    return () => window.removeEventListener("pointermove", onMove);
  }, []);

  useEffect(() => {
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    const st = s.current;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = Math.min((now - last) / 1000, 0.05);
      last = now;
      const vx = dt > 0 ? (st.x - st.lastX) / dt : 0; // px/s
      st.lastX = st.x;
      // The pivot's speed pushes the card; a spring pulls it back to upright.
      const target = Math.max(-9, Math.min(9, vx * 0.01 * st.lever));
      st.vel += ((target - st.angle) * 180 - st.vel * 14) * dt;
      st.angle += st.vel * dt;
      if (ref.current) {
        ref.current.style.transform = reduce.matches ? "" : `rotate(${st.angle.toFixed(2)}deg)`;
      }
      st.raf = requestAnimationFrame(tick);
    };
    st.raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(st.raf);
  }, []);

  return (
    <div ref={ref} className="card drag-overlay">
      {children}
    </div>
  );
}
