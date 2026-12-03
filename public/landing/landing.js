// Naykit landing (draft): the pill menu, the scroll-scrubbed scenes, the mosaic entrance.
// Module script from 'self' only (CSP): no inline handlers, styles set through the CSSOM.

const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;

/* ---------- Pill menu ---------- */
const chrome = document.querySelector(".chrome");
const brand = document.querySelector(".brand");
const burger = document.querySelector(".brand__menu");
const menu = document.querySelector(".menu");
const links = Array.from(menu.querySelectorAll("a"));

// Measured on the next frame, not while the script runs (no forced layout).
const fitPill = () => requestAnimationFrame(() => menu.style.setProperty("--pill-w", `${brand.offsetWidth}px`));
fitPill();
addEventListener("resize", fitPill);
document.fonts?.ready.then(fitPill);
links.forEach((a) => (a.tabIndex = -1));

function toggle(open) {
  chrome.classList.toggle("is-menu-open", open);
  burger.setAttribute("aria-expanded", String(open));
  burger.setAttribute("aria-label", open ? "Close menu" : "Open menu");
  links.forEach((a) => (a.tabIndex = open ? 0 : -1));
}
burger.addEventListener("click", () => toggle(!chrome.classList.contains("is-menu-open")));
document.querySelector("[data-close]").addEventListener("click", () => toggle(false));
links.forEach((a) => a.addEventListener("click", () => toggle(false)));
addEventListener("keydown", (e) => e.key === "Escape" && toggle(false));

/* ---------- Story: the video follows the scroll ---------- */
// The clip is encoded with every frame a keyframe, so seeking either way is cheap.
// A playhead eases toward the scroll position and the video is seeked to it.
const story = document.querySelector(".story");
const video = document.querySelector(".scene__video");
const wordmark = document.querySelector(".wordmark");
const intro = document.querySelector(".intro");
const panels = Array.from(document.querySelectorAll(".panel"));
const dashes = document.querySelector(".dashes");
const fills = Array.from(dashes.querySelectorAll("b"));

const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
// Panel windows in story progress: fade in over [in, in+f], out over [out, out+f].
const WINDOWS = [
  { in: 0.14, out: 0.36 },
  { in: 0.42, out: 0.64 },
  { in: 0.7, out: 2 },
];
const F = 0.06;

/* A section whose sticky video follows the scroll. Returns a function that
   advances the eased playhead and gives the section progress (0..1); the
   last frame is reached at `endAt` and held. */
// Progress of a tall section with a sticky inside: 0 when it reaches the top,
// 1 when its end reaches the bottom of the screen.
const stickyProgress = (r) => {
  const run = r.height - innerHeight;
  return run > 0 ? clamp(-r.top / run) : 0;
};
// Progress of an element near the end of the page: 0 once 45% of it is on the
// screen (so the action starts in view), 1 when the page is at the very end.
const endProgress = (r) => {
  const start = innerHeight - r.height * 0.45;
  const fromEnd = document.documentElement.scrollHeight - (r.top + scrollY); // its top, from the page end
  const end = innerHeight - fromEnd; // where its top sits when the page is at the end
  return start > end ? clamp((start - r.top) / (start - end)) : 1;
};

/* ---------- Video loading ----------
   Each clip has a full and a phone version (data-src / data-src-m). The hero
   starts loading once the page has painted (its poster is the first screen) or
   at the first scroll or touch, whichever comes first; the others only when they
   are about a screen away, so a visit that never scrolls costs one clip. */
const small = matchMedia("(max-width: 720px)").matches || navigator.connection?.saveData === true;
// The clip is fetched whole and played from a blob: URL. Workers static assets
// answer Range requests with a plain 200, and a video served that way cannot be
// seeked (Chrome) or may not play at all (Safari); from memory it always can.
// (CSP: connect-src 'self' covers the fetch, media-src allows blob:.)
function loadVideo(vid) {
  if (vid.dataset.loaded) return;
  vid.dataset.loaded = "1";
  const url = (small && vid.dataset.srcM) || vid.dataset.src;
  fetch(url)
    .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(String(r.status)))))
    .then((blob) => {
      vid.preload = "auto";
      vid.src = URL.createObjectURL(blob);
      // Some browsers paint nothing until the video has played once.
      vid.play().then(() => vid.pause()).catch(() => {});
    })
    .catch(() => {
      // The poster stays in place of the clip; nothing else depends on it.
    });
}
const nearScreen = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      loadVideo(e.target);
      nearScreen.unobserve(e.target);
    }
  },
  { rootMargin: "100% 0px" },
);
for (const vid of document.querySelectorAll("video[data-src]")) {
  if (vid.dataset.load !== "first") {
    nearScreen.observe(vid);
    continue;
  }
  const go = () => {
    loadVideo(vid);
    for (const ev of ["scroll", "wheel", "touchstart", "keydown"]) removeEventListener(ev, go);
  };
  for (const ev of ["scroll", "wheel", "touchstart", "keydown"]) addEventListener(ev, go, { passive: true, once: true });
  const afterPaint = () => (window.requestIdleCallback ? requestIdleCallback(go, { timeout: 1200 }) : setTimeout(go, 300));
  if (document.readyState === "complete") afterPaint();
  else addEventListener("load", afterPaint, { once: true });
}

/* Runs fn on every animation frame, but only while el is within half a screen
   of the viewport: three scenes would otherwise redraw 60 times a second
   forever, even far off screen. */
function whileNear(el, fn) {
  let on = false;
  const frame = () => {
    if (!on) return;
    fn();
    requestAnimationFrame(frame);
  };
  new IntersectionObserver(
    ([e]) => {
      const was = on;
      on = e.isIntersecting;
      if (on && !was) requestAnimationFrame(frame);
    },
    { rootMargin: "50% 0px" },
  ).observe(el);
}

function scrubber(section, vid, endAt, progressOf = stickyProgress) {
  let dur = 0;
  let head = 0;
  let last = performance.now();
  const meta = () => (dur = vid.duration || 0);
  vid.addEventListener("loadedmetadata", meta);
  if (vid.readyState >= 1) meta();
  return () => {
    const now = performance.now();
    const dt = Math.min(64, now - last);
    last = now;
    const r = section.getBoundingClientRect();
    const p = progressOf(r);
    // Seek only while the section is on or near the screen.
    if (dur && r.bottom > -innerHeight && r.top < innerHeight * 2) {
      const target = clamp(p / endAt) * (dur - 0.04);
      const k = reduced ? 1 : 1 - Math.pow(1 - 0.18, dt / 16.7);
      head += (target - head) * k;
      if (Math.abs(target - head) < 0.004) head = target;
      if (!vid.seeking && Math.abs(vid.currentTime - head) > 0.02) vid.currentTime = head;
    }
    return p;
  };
}
const storyScrub = scrubber(story, video, 0.92);

function tick() {
  const p = storyScrub();

  // Intro: lifts and fades as the story starts.
  const out = clamp((p - 0.03) / 0.08);
  intro.style.opacity = String(1 - out);
  intro.style.transform = `translateY(${-out * 40}px)`;
  wordmark.style.setProperty("--wm-y", `${-p * 0.35 * innerHeight}px`);
  wordmark.style.opacity = String(1 - clamp((p - 0.1) / 0.2) * 0.85);

  // Panels.
  let best = 0;
  panels.forEach((el, i) => {
    const w = WINDOWS[i];
    const a = clamp((p - w.in) / F) * (1 - clamp((p - w.out) / F));
    best = Math.max(best, a);
    const e = reduced ? (a > 0.5 ? 1 : 0) : ease(a);
    el.style.opacity = String(reduced ? e : a);
    el.classList.toggle("is-on", a > 0.001);
    el.style.setProperty("--ty", `${(1 - e) * 105}%`);
    el.style.setProperty("--py", `${(1 - e) * 24}px`);
    el.style.setProperty("--lx", `${(1 - e) * (el.dataset.side === "right" ? -16 : 16)}px`);
    fills[i].style.setProperty("--f", String(clamp((p - w.in) / (Math.min(w.out, 1) - w.in))));
  });
  dashes.style.setProperty("--dash-o", String(best));
}
whileNear(story, tick);

/* ---------- Night: the raccoon crosses the fence with the scroll ---------- */
const nightSec = document.querySelector(".night");
const beats = Array.from(document.querySelectorAll(".beat"));
const ticks = Array.from(document.querySelectorAll(".night__ticks i"));
const nightScrub = scrubber(nightSec, document.querySelector(".night__video"), 0.96);
function nightTick() {
  const p = nightScrub();
  // Four equal beats: each fades in over the first 30% of its slot and out over
  // the last 15% (the first is there from the start, the last one stays).
  const n = beats.length;
  beats.forEach((el, i) => {
    const s0 = i / n;
    const s1 = (i + 1) / n;
    const fin = i === 0 ? 1 : clamp((p - s0) / (0.3 / n));
    const fout = i === n - 1 ? 0 : clamp((p - (s1 - 0.15 / n)) / (0.15 / n));
    const a = fin * (1 - fout);
    const e = reduced ? (a > 0.5 ? 1 : 0) : ease(a);
    el.style.opacity = String(reduced ? e : a);
    el.classList.toggle("is-on", a > 0.001);
    el.style.setProperty("--ty", `${(1 - e) * 105}%`);
    el.style.setProperty("--py", `${(1 - e) * 20}px`);
    ticks[i].classList.toggle("is-on", p >= s0);
  });
}
whileNear(nightSec, nightTick);

/* ---------- Footer: the raccoon falls asleep as the page reaches its end ---------- */
const footRaccoon = document.querySelector(".foot__raccoon");
whileNear(footRaccoon, scrubber(footRaccoon, footRaccoon, 0.95, endProgress));

/* ---------- Tour: tabs (arrow keys move between them, as in a tablist) ---------- */
const tourTabs = Array.from(document.querySelectorAll(".tour__tab"));
function selectTab(tab, focus = false) {
  for (const t of tourTabs) {
    const on = t === tab;
    t.setAttribute("aria-selected", String(on));
    t.tabIndex = on ? 0 : -1;
    document.getElementById(t.getAttribute("aria-controls")).hidden = !on;
  }
  if (focus) tab.focus();
  tab.scrollIntoView({ block: "nearest", inline: "nearest" });
}
tourTabs.forEach((t, i) => {
  t.addEventListener("click", () => selectTab(t));
  t.addEventListener("keydown", (e) => {
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    selectTab(tourTabs[(i + step + tourTabs.length) % tourTabs.length], true);
  });
});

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
