// Liquid Glass refraction (Chromium only): the edges of a few big panes bend what is
// behind them. An SVG filter (feImage displacement map + feDisplacementMap) is wired
// into `backdrop-filter` through the --lg-refract variable. Everywhere else the plain
// CSS glass stays. No inline <style>; the map is a data: image (img-src allows it).

const SELECTOR = ".topbar:not(.topbar-phone), .rail, .bottom-nav, .modal, .sheet";
const SVG_NS = "http://www.w3.org/2000/svg";
const MAX_MAP_PIXELS = 300_000;

interface Entry {
  filter: SVGFilterElement;
  image: SVGFEImageElement;
  displace: SVGFEDisplacementMapElement;
  ro: ResizeObserver;
  timer: number;
}

let defs: SVGSVGElement | null = null;
let mo: MutationObserver | null = null;
let raf = 0;
let counter = 0;
const entries = new Map<Element, Entry>();

function supported(): boolean {
  const brands = (navigator as Navigator & { userAgentData?: { brands: { brand: string }[] } })
    .userAgentData?.brands;
  const chromium = brands?.some((b) => b.brand === "Chromium") ?? false;
  return (
    chromium &&
    !window.matchMedia("(pointer: coarse)").matches && // keep phones on the cheap CSS glass
    !window.matchMedia("(prefers-reduced-transparency: reduce)").matches
  );
}

/**
 * Displacement map for a rounded rectangle: neutral (128) in the middle, pushing the
 * sample toward the centre along the rim, strongest at the very edge (t squared).
 */
function makeMap(w: number, h: number, r: number, bezel: number): string {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d");
  if (!ctx) return "";
  const img = ctx.createImageData(w, h);
  const hw = w / 2;
  const hh = h / 2;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const px = x + 0.5 - hw;
      const py = y + 0.5 - hh;
      const qx = Math.abs(px) - (hw - r);
      const qy = Math.abs(py) - (hh - r);
      const sx = px < 0 ? -1 : 1;
      const sy = py < 0 ? -1 : 1;
      let nx: number;
      let ny: number;
      let sdf: number;
      if (qx > 0 && qy > 0) {
        const len = Math.hypot(qx, qy);
        nx = (qx / len) * sx;
        ny = (qy / len) * sy;
        sdf = len - r;
      } else if (qx > qy) {
        nx = sx;
        ny = 0;
        sdf = qx - r;
      } else {
        nx = 0;
        ny = sy;
        sdf = qy - r;
      }
      const inset = -sdf;
      let dx = 0;
      let dy = 0;
      if (inset >= 0 && inset <= bezel) {
        const t = 1 - inset / bezel;
        const k = t * t;
        dx = -nx * k;
        dy = -ny * k;
      }
      const i = (y * w + x) * 4;
      img.data[i] = 128 + dx * 127;
      img.data[i + 1] = 128 + dy * 127;
      img.data[i + 2] = 128;
      img.data[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return c.toDataURL();
}

function radiusOf(el: Element): number {
  const v = parseFloat(getComputedStyle(el).borderTopLeftRadius);
  return Number.isFinite(v) ? v : 0;
}

function update(el: Element, e: Entry): void {
  const { width, height } = el.getBoundingClientRect();
  if (width < 8 || height < 8) return;
  const s = Math.min(1, Math.sqrt(MAX_MAP_PIXELS / (width * height)));
  const mw = Math.max(8, Math.round(width * s));
  const mh = Math.max(8, Math.round(height * s));
  const r = Math.min(radiusOf(el), Math.min(width, height) / 2);
  const bezel = Math.min(24, Math.min(width, height) * 0.3);
  const href = makeMap(mw, mh, r * s, bezel * s);
  if (!href) return;
  e.image.setAttribute("width", String(Math.round(width)));
  e.image.setAttribute("height", String(Math.round(height)));
  e.image.setAttribute("href", href);
  e.displace.setAttribute("scale", String(Math.round(Math.min(40, bezel * 1.6))));
}

function attach(el: Element): void {
  if (!defs || entries.has(el)) return;
  const id = `lg-refract-${++counter}`;
  const filter = document.createElementNS(SVG_NS, "filter");
  filter.setAttribute("id", id);
  filter.setAttribute("x", "0");
  filter.setAttribute("y", "0");
  filter.setAttribute("width", "100%");
  filter.setAttribute("height", "100%");
  filter.setAttribute("color-interpolation-filters", "sRGB");
  const image = document.createElementNS(SVG_NS, "feImage");
  image.setAttribute("x", "0");
  image.setAttribute("y", "0");
  image.setAttribute("preserveAspectRatio", "none");
  image.setAttribute("result", "map");
  const displace = document.createElementNS(SVG_NS, "feDisplacementMap");
  displace.setAttribute("in", "SourceGraphic");
  displace.setAttribute("in2", "map");
  displace.setAttribute("xChannelSelector", "R");
  displace.setAttribute("yChannelSelector", "G");
  filter.append(image, displace);
  defs.append(filter);

  const entry: Entry = {
    filter,
    image,
    displace,
    timer: 0,
    ro: new ResizeObserver(() => {
      window.clearTimeout(entry.timer);
      entry.timer = window.setTimeout(() => update(el, entry), 120); // debounced
    }),
  };
  entries.set(el, entry);
  update(el, entry);
  (el as HTMLElement).style.setProperty("--lg-refract", `url(#${id})`);
  el.classList.add("is-refracting");
  entry.ro.observe(el);
}

function detach(el: Element, e: Entry): void {
  window.clearTimeout(e.timer);
  e.ro.disconnect();
  e.filter.remove();
  el.classList.remove("is-refracting");
  (el as HTMLElement).style.removeProperty("--lg-refract");
  entries.delete(el);
}

function scan(): void {
  raf = 0;
  for (const [el, e] of entries) if (!el.isConnected) detach(el, e);
  document.querySelectorAll(SELECTOR).forEach(attach);
}

function schedule(): void {
  if (!raf) raf = requestAnimationFrame(scan);
}

export function syncGlassRefraction(skin: string): void {
  if (skin === "glass" && supported()) {
    if (!defs) {
      defs = document.createElementNS(SVG_NS, "svg");
      defs.setAttribute("class", "glass-defs");
      defs.setAttribute("aria-hidden", "true");
      document.body.append(defs);
    }
    if (!mo) {
      mo = new MutationObserver(schedule);
      mo.observe(document.body, { childList: true, subtree: true });
    }
    schedule();
  } else {
    mo?.disconnect();
    mo = null;
    for (const [el, e] of entries) detach(el, e);
    defs?.remove();
    defs = null;
  }
}
