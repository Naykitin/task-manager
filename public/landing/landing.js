// NayFlow landing (draft): raccoon poses, the pill menu, hero motion, mosaic entrance.
// Module script from 'self' only (CSP): no inline handlers, styles set through the CSSOM.

const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;

/* ---------- Raccoons: inline SVG rebuilt from an allowlist (same as the app) ---------- */
const NS = "http://www.w3.org/2000/svg";
const TAGS = new Set(["svg", "g", "path", "circle", "ellipse", "rect", "line", "polyline", "polygon"]);
const ATTRS = new Set([
  "viewBox", "d", "cx", "cy", "r", "rx", "ry", "x", "y", "x1", "y1", "x2", "y2", "width", "height",
  "points", "transform", "opacity", "fill", "fill-opacity", "fill-rule", "stroke", "stroke-width",
  "stroke-opacity", "stroke-linecap", "stroke-linejoin", "stroke-dasharray", "stroke-dashoffset",
]);
const cache = new Map();

function load(pose) {
  if (!cache.has(pose)) {
    cache.set(
      pose,
      fetch(`/icons/raccoon-${pose}.svg`)
        .then((r) => (r.ok ? r.text() : null))
        .then((t) => (t ? new DOMParser().parseFromString(t, "image/svg+xml").documentElement : null))
        .catch(() => null),
    );
  }
  return cache.get(pose);
}

function build(src) {
  if (!TAGS.has(src.localName)) return null;
  const el = document.createElementNS(NS, src.localName);
  for (const a of Array.from(src.attributes)) {
    if (a.name === "id") el.setAttribute("data-part", a.value);
    else if (a.name === "data-pivot") {
      const [x, y] = a.value.trim().split(/\s+/).map(Number);
      if (Number.isFinite(x) && Number.isFinite(y)) {
        el.style.transformOrigin = `${x}px ${y}px`;
        el.style.transformBox = "view-box";
      }
    } else if (ATTRS.has(a.name) && (src.localName !== "svg" || a.name === "viewBox")) {
      el.setAttribute(a.name, a.value);
    }
  }
  for (const c of Array.from(src.children)) {
    const b = build(c);
    if (b) el.appendChild(b);
  }
  return el;
}

for (const box of document.querySelectorAll(".raccoon[data-pose]")) {
  load(box.dataset.pose).then((root) => {
    const svg = root && root.localName === "svg" ? build(root) : null;
    if (!svg) return;
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    box.replaceChildren(svg);
    box.closest(".hero__mascot")?.classList.add("is-ready");
  });
}

/* ---------- Pill menu ---------- */
const hero = document.querySelector(".hero");
const brand = document.querySelector(".brand");
const burger = document.querySelector(".brand__menu");
const menu = document.querySelector(".menu");
const links = Array.from(menu.querySelectorAll("a"));

const fitPill = () => menu.style.setProperty("--pill-w", `${brand.offsetWidth}px`);
fitPill();
addEventListener("resize", fitPill);
document.fonts?.ready.then(fitPill);
links.forEach((a) => (a.tabIndex = -1));

function toggle(open) {
  hero.classList.toggle("is-menu-open", open);
  burger.setAttribute("aria-expanded", String(open));
  burger.setAttribute("aria-label", open ? "Close menu" : "Open menu");
  links.forEach((a) => (a.tabIndex = open ? 0 : -1));
}
burger.addEventListener("click", () => toggle(!hero.classList.contains("is-menu-open")));
document.querySelector("[data-close]").addEventListener("click", () => toggle(false));
links.forEach((a) => a.addEventListener("click", () => toggle(false)));
addEventListener("keydown", (e) => e.key === "Escape" && toggle(false));

/* ---------- Hero raccoon: float + pointer parallax ---------- */
const mascot = document.querySelector(".hero__mascot");
const target = { x: 0, y: 0 };
const look = { x: 0, y: 0 };
addEventListener("pointermove", (e) => {
  target.x = (e.clientX / innerWidth) * 2 - 1;
  target.y = (e.clientY / innerHeight) * 2 - 1;
});
let heroVisible = true;
new IntersectionObserver(([e]) => (heroVisible = e.isIntersecting)).observe(hero);
function frame(ms) {
  if (heroVisible) {
    const t = ms / 1000;
    look.x += (target.x - look.x) * 0.04;
    look.y += (target.y - look.y) * 0.04;
    const bob = reduced ? 0 : Math.sin(t * 2.2) * 8;
    const tilt = reduced ? 0 : Math.sin(t * 2.2 + 0.6) * 1.4;
    mascot.style.setProperty("--mx", `${look.x * 14}px`);
    mascot.style.setProperty("--my", `${look.y * 8 + bob}px`);
    mascot.style.setProperty("--mr", `${look.x * 3 + tilt}deg`);
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

/* ---------- Video: no autoplay without the file, keep the gradient ---------- */
const video = document.querySelector(".hero__video");
video.addEventListener("error", () => video.remove(), true);
if (reduced) video.removeAttribute("autoplay"), video.pause();

/* ---------- Mosaic entrance ---------- */
const stage = document.querySelector(".stage");
new IntersectionObserver(
  ([e], obs) => {
    if (e.isIntersecting) {
      stage.classList.add("is-in");
      obs.disconnect();
    }
  },
  { threshold: 0.2 },
).observe(stage);
