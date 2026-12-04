import { useEffect, useRef } from "react";

// The mascot. The poses are layered SVGs in public/icons/raccoon-<pose>.svg: every
// moving part is a <g id="…" data-pivot="x y">. They are drawn inline (not <img>) so
// CSS can animate the parts and hide the light outline on the light theme.
//
// No innerHTML: the file is parsed with DOMParser and rebuilt element by element from
// an allowlist of tags and attributes. Ids become data-part (several raccoons can be on
// one page), and each pivot becomes a transform-origin set through the CSSOM, which the
// CSP (style-src 'self', no inline style attributes) allows.

export type RaccoonPose =
  | "wave"
  | "laptop"
  | "celebrate"
  | "bin"
  | "clock"
  | "alarm"
  | "jar"
  | "wash"
  | "focus"
  | "box"
  | "head"
  | "sit"
  | "peek"
  | "sleep"
  | "tools";

const NS = "http://www.w3.org/2000/svg";
const TAGS = new Set(["svg", "g", "path", "circle", "ellipse", "rect", "line", "polyline", "polygon"]);
const ATTRS = new Set([
  "viewBox", "d", "cx", "cy", "r", "rx", "ry", "x", "y", "x1", "y1", "x2", "y2", "width", "height",
  "points", "transform", "opacity", "fill", "fill-opacity", "fill-rule", "stroke", "stroke-width",
  "stroke-opacity", "stroke-linecap", "stroke-linejoin", "stroke-dasharray", "stroke-dashoffset",
]);

const cache = new Map<RaccoonPose, Promise<Element | null>>();

function load(pose: RaccoonPose): Promise<Element | null> {
  let p = cache.get(pose);
  if (!p) {
    p = fetch(`/icons/raccoon-${pose}.svg`)
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
      .then((text) => {
        const root = new DOMParser().parseFromString(text, "image/svg+xml").documentElement;
        return root.localName === "svg" ? root : null;
      })
      .catch(() => {
        cache.delete(pose); // try again on the next mount
        return null;
      });
    cache.set(pose, p);
  }
  return p;
}

function build(src: Element): SVGElement | null {
  if (!TAGS.has(src.localName)) return null;
  const el = document.createElementNS(NS, src.localName) as SVGElement;
  for (const a of Array.from(src.attributes)) {
    if (a.name === "id") {
      el.setAttribute("data-part", a.value);
    } else if (a.name === "data-pivot") {
      const [x, y] = a.value.trim().split(/\s+/).map(Number);
      if (Number.isFinite(x) && Number.isFinite(y)) {
        el.style.transformOrigin = `${x}px ${y}px`;
        el.style.transformBox = "view-box";
      }
    } else if (ATTRS.has(a.name) && (src.localName !== "svg" || a.name === "viewBox")) {
      el.setAttribute(a.name, a.value);
    }
  }
  for (const child of Array.from(src.children)) {
    const c = build(child);
    if (c) el.appendChild(c);
  }
  return el;
}

interface Props {
  pose: RaccoonPose;
  /** Width and height in px. */
  size?: number;
  /** Accessible name; without one the picture is decorative. */
  label?: string;
  className?: string;
}

export function Raccoon({ pose, size = 120, label, className }: Props) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    let live = true;
    void load(pose).then((root) => {
      const box = ref.current;
      if (!live || !root || !box) return;
      const svg = build(root);
      if (!svg) return;
      svg.setAttribute("focusable", "false");
      svg.setAttribute("aria-hidden", "true");
      box.replaceChildren(svg);
    });
    return () => {
      live = false;
    };
  }, [pose]);
  return (
    <span
      ref={ref}
      className={`raccoon raccoon-${pose}${className ? ` ${className}` : ""}`}
      style={{ width: size, height: size }}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    />
  );
}
