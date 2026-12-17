import "./analytics.js";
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
      // Some browsers paint nothing until the video has been started once. Pause
      // in the same task: waiting for play() to resolve let Safari run a visible
      // stretch of the clip, which the scrub then cut back ("restarts").
      vid.play()?.catch(() => {});
      vid.pause();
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

/* ---------- Footer: the raccoon falls asleep as the page reaches its end ----------
   The footer is the last screen and has no scroll run of its own: the clip follows
   how much of it is on screen, starting once a third is visible and ending just
   before the bottom of the page, so nothing is left to scroll for. */
const foot = document.querySelector(".foot");
const footProgress = (r) => clamp(((innerHeight - r.top) / r.height - 0.35) / 0.55);
whileNear(foot, scrubber(foot, document.querySelector(".foot__raccoon"), 1, footProgress));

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

/* ---------- Contact form ----------
   POST /api/contact (worker/routes/contact.ts). The form is shown only with JS and
   only while GET /api/contact/config says it is enabled; otherwise the card keeps the
   direct address. Config and the Turnstile script load once the section is about a
   screen away, so a visit that never gets there costs neither. */
const contact = document.querySelector(".contact");
if (contact) {
  const MAILTO = "hello@naykit.com";
  const TURNSTILE_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
  const form = contact.querySelector(".contact__form");
  const off = contact.querySelector(".contact__off");
  const done = contact.querySelector(".contact__done");
  const status = contact.querySelector(".contact__status");
  const send = contact.querySelector(".contact__send");
  const tsBox = contact.querySelector(".contact__turnstile");
  const fields = {
    email: form.querySelector("#contact-email"),
    message: form.querySelector("#contact-message"),
    name: form.querySelector("#contact-name"),
  };
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  let siteKey = null;
  let token = null;
  let widget = null;
  let sending = false;

  // With JS the form replaces the fallback; a disabled config puts the fallback back.
  form.hidden = false;
  off.hidden = true;
  const showFallback = () => {
    form.hidden = true;
    done.hidden = true;
    off.hidden = false;
  };

  function say(text, { error = false, mailto = false } = {}) {
    status.textContent = text;
    status.classList.toggle("is-error", error);
    if (mailto) {
      const a = document.createElement("a");
      a.href = `mailto:${MAILTO}`;
      a.textContent = MAILTO;
      status.append(" Write to ", a, " instead.");
    }
  }

  function loadTurnstile() {
    if (window.turnstile) return Promise.resolve(window.turnstile);
    return new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = TURNSTILE_SRC;
      s.async = true;
      s.addEventListener("load", () => (window.turnstile ? resolve(window.turnstile) : reject(new Error("no turnstile"))));
      s.addEventListener("error", () => reject(new Error("turnstile failed to load")));
      document.head.append(s);
    });
  }

  function resetTurnstile() {
    token = null;
    if (widget !== null) window.turnstile?.reset(widget);
  }

  async function start() {
    let config;
    try {
      const r = await fetch("/api/contact/config", { headers: { accept: "application/json" } });
      config = r.ok ? await r.json() : null;
    } catch {
      config = null;
    }
    if (!config?.enabled) return showFallback();
    siteKey = config.turnstile_site_key || null;
    if (!siteKey) return;
    tsBox.hidden = false;
    try {
      const ts = await loadTurnstile();
      widget = ts.render(tsBox, {
        sitekey: siteKey,
        action: "contact",
        theme: "light",
        size: "flexible",
        callback: (t) => (token = t),
        "expired-callback": () => (token = null),
        "error-callback": () => (token = null),
      });
    } catch {
      say("The spam check could not load.", { error: true, mailto: true });
    }
  }

  new IntersectionObserver(
    ([e], obs) => {
      if (!e.isIntersecting) return;
      obs.disconnect();
      start();
    },
    { rootMargin: "100% 0px" },
  ).observe(contact);

  function invalid(field, text) {
    field.setAttribute("aria-invalid", "true");
    field.focus();
    say(text, { error: true });
    return false;
  }

  // The server's rules (it checks again): a valid address, 10 to 5000 characters, a short name.
  function check() {
    for (const f of Object.values(fields)) f.removeAttribute("aria-invalid");
    const email = fields.email.value.trim();
    const message = fields.message.value.trim();
    if (!email) return invalid(fields.email, "Please enter your email address.");
    if (email.length > 254 || !EMAIL_RE.test(email)) return invalid(fields.email, "Please enter a valid email address.");
    if (message.length < 10) return invalid(fields.message, "Please write a little more (at least 10 characters).");
    if (message.length > 5000) return invalid(fields.message, "The message is too long (at most 5000 characters).");
    if (fields.name.value.trim().length > 80) return invalid(fields.name, "The name is too long (at most 80 characters).");
    return true;
  }

  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    if (sending || !check()) return;
    if (siteKey && !token) {
      say("One moment: the spam check above the button is not finished yet.", { error: true });
      return;
    }
    sending = true;
    send.disabled = true;
    form.setAttribute("aria-busy", "true");
    say("Sending…");
    const email = fields.email.value.trim();
    const body = {
      email,
      message: fields.message.value,
      name: fields.name.value.trim() || undefined,
      turnstile_token: token || undefined,
    };
    try {
      const r = await fetch("/api/contact", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body),
      });
      const data = await r.json().catch(() => ({}));
      if (r.ok) {
        form.reset();
        say("");
        contact.querySelector(".contact__to").textContent = email;
        form.hidden = true;
        done.hidden = false;
        contact.querySelector(".contact__thanks").focus();
        window.dispatchEvent(new Event("naykit:contact-sent"));
      } else if (r.status === 400) {
        const msg = data.error || "Please check the form.";
        const field = /email/i.test(msg) ? fields.email : /message|more/i.test(msg) ? fields.message : /name/i.test(msg) ? fields.name : null;
        if (field) invalid(field, msg);
        else say(msg, { error: true });
      } else if (r.status === 429) {
        say(data.error || "Too many messages. Please wait a minute and try again.", { error: true, mailto: true });
      } else {
        say("The form cannot send right now.", { error: true, mailto: true });
      }
    } catch {
      say("Could not send: check your connection.", { error: true, mailto: true });
    } finally {
      sending = false;
      send.disabled = false;
      form.removeAttribute("aria-busy");
      // A token works once: get a fresh one for the next try.
      resetTurnstile();
    }
  });

  contact.querySelector(".contact__again").addEventListener("click", () => {
    done.hidden = true;
    form.hidden = false;
    fields.email.focus();
  });
}

/* ---------- Magnetic CTA buttons ---------- */
// Subtle cursor attraction on pointer-fine devices only (never on touch or reduced motion).
if (!reduced && matchMedia("(hover: hover) and (pointer: fine)").matches) {
  const STRENGTH = 0.22;
  const MAX_PULL = 8;
  for (const btn of document.querySelectorAll(".cta")) {
    const reset = () => {
      btn.classList.remove("is-magnetic");
      btn.style.setProperty("--mag-x", "0px");
      btn.style.setProperty("--mag-y", "0px");
    };
    btn.addEventListener("pointermove", (e) => {
      const r = btn.getBoundingClientRect();
      const dx = clamp((e.clientX - (r.left + r.width / 2)) * STRENGTH, -MAX_PULL, MAX_PULL);
      const dy = clamp((e.clientY - (r.top + r.height / 2)) * STRENGTH, -MAX_PULL, MAX_PULL);
      btn.classList.add("is-magnetic");
      btn.style.setProperty("--mag-x", `${dx.toFixed(2)}px`);
      btn.style.setProperty("--mag-y", `${dy.toFixed(2)}px`);
    });
    btn.addEventListener("pointerleave", reset);
    btn.addEventListener("pointercancel", reset);
  }
}
