// Google Analytics 4 on the landing, only with the visitor's consent (LSSI-CE art. 22.2,
// ePrivacy art. 5(3); legal register row 29).
//
// - The Worker puts the measurement id in <meta name="naykit-ga"> on SITE_HOST only
//   (worker/hosts.ts withAnalytics). No id: no banner, nothing happens.
// - Nothing is loaded from Google and no cookie is set until "Accept". "Reject" is just
//   as easy, and "Cookie settings" in the footer changes the choice at any time.
// - Consent Mode v2: ads signals stay denied; Google signals and ad personalisation off;
//   cookies are asked to be host-only, but Google's tag may still write them on the
//   parent domain (see clearCookies); the app never reads them.
// - Events carry no page text and no personal data: which section, tab or question number.
// Module script from 'self' (CSP: no inline scripts); the banner is styled in landing.css.

const KEY = "naykit_consent";
const VERSION = 1;
/** Ask again after a year (the AEPD allows at most 24 months). */
const MAX_AGE_MS = 365 * 24 * 60 * 60 * 1000;

const id = document.querySelector('meta[name="naykit-ga"]')?.getAttribute("content") ?? "";
const enabled = /^G-[A-Z0-9]{4,16}$/.test(id);

function readChoice() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || "null");
    if (!v || v.v !== VERSION || typeof v.analytics !== "boolean") return null;
    if (!(Date.now() - Date.parse(v.at) < MAX_AGE_MS)) return null;
    return v.analytics;
  } catch {
    return null;
  }
}

function saveChoice(analytics) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ v: VERSION, analytics, at: new Date().toISOString() }));
  } catch {
    /* private mode: the banner simply comes back next time */
  }
}

let loaded = false;
window.dataLayer = window.dataLayer || [];
function gtag() {
  window.dataLayer.push(arguments);
}

function load() {
  if (loaded) return;
  loaded = true;
  gtag("consent", "default", {
    ad_storage: "denied",
    ad_user_data: "denied",
    ad_personalization: "denied",
    analytics_storage: "granted",
  });
  gtag("js", new Date());
  // Cookie settings go through "set" as well as "config": the Google tag applies
  // tag-wide settings from "set", and a check on staging showed the config-only
  // version still wrote Domain=.<parent> for 400 days.
  gtag("set", { cookie_domain: "none", cookie_expires: 365 * 24 * 60 * 60, cookie_update: false });
  gtag("config", id, {
    // "none": host-only cookies (an explicit host name would add Domain= and reach
    // the app's subdomain); they expire with the consent record after a year.
    cookie_domain: "none",
    cookie_expires: 365 * 24 * 60 * 60,
    allow_google_signals: false,
    allow_ad_personalization_signals: false,
  });
  const s = document.createElement("script");
  s.async = true;
  s.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(id)}`;
  document.head.appendChild(s);
}

/** Drops Google Analytics cookies (_ga, _ga_<id>) after consent is withdrawn. */
function clearCookies() {
  // Google's tag may ignore cookie_domain "none" and write Domain=.<site> (seen on
  // staging, 2026-12-12), so delete on every level up to the registrable domain.
  const host = location.hostname;
  const labels = host.split(".");
  const domains = [""];
  for (let i = 0; i <= labels.length - 2; i++) domains.push(`; domain=${labels.slice(i).join(".")}`);
  for (const part of document.cookie.split(";")) {
    const name = part.split("=")[0].trim();
    if (name !== "_ga" && !name.startsWith("_ga_")) continue;
    for (const domain of domains) {
      document.cookie = `${name}=; Max-Age=0; path=/${domain}`;
    }
  }
}

function track(name, params) {
  if (loaded) gtag("event", name, params);
}

// ---- banner ----------------------------------------------------------------------

let banner = null;

function showBanner() {
  if (banner) {
    banner.hidden = false;
    banner.querySelector("button").focus();
    return;
  }
  banner = document.createElement("section");
  banner.className = "consent";
  banner.setAttribute("role", "dialog");
  banner.setAttribute("aria-label", "Cookies");
  const p = document.createElement("p");
  p.append("May we use Google Analytics (third-party) cookies to see which parts of this page help? Only with your OK; the app itself never uses them. ");
  const more = document.createElement("a");
  more.href = "/legal/cookies";
  more.textContent = "Cookie Policy";
  p.append(more);
  const row = document.createElement("div");
  row.className = "consent__row";
  const reject = document.createElement("button");
  reject.type = "button";
  reject.className = "consent__btn";
  reject.textContent = "Reject";
  const accept = document.createElement("button");
  accept.type = "button";
  accept.className = "consent__btn";
  accept.textContent = "Accept";
  row.append(reject, accept);
  banner.append(p, row);
  document.body.append(banner);
  reject.focus({ preventScroll: true });

  reject.addEventListener("click", () => {
    const wasOn = loaded;
    saveChoice(false);
    clearCookies();
    banner.hidden = true;
    // gtag cannot be unloaded: a reload makes sure nothing more is sent.
    if (wasOn) location.reload();
  });
  accept.addEventListener("click", () => {
    saveChoice(true);
    banner.hidden = true;
    load();
  });
}

if (enabled) {
  const settings = document.querySelector("[data-cookie-settings]");
  if (settings) {
    settings.hidden = false;
    settings.addEventListener("click", showBanner);
  }
  const choice = readChoice();
  if (choice === true) load();
  else {
    // Rejected, never asked, or the consent expired (a year): no Google cookie may
    // outlive it (gtag renews _ga on every visit while it runs).
    clearCookies();
    if (choice === null) showBanner();
  }
  // /legal/cookies links here ("/#cookie-settings") to change the choice.
  if (location.hash === "#cookie-settings" && choice !== null) showBanner();

  // ---- events (no personal data) ----
  document.addEventListener("click", (e) => {
    const el = e.target instanceof Element ? e.target : null;
    if (!el) return;
    const a = el.closest("a[href]");
    if (a) {
      const href = a.getAttribute("href") || "";
      const where = a.closest("section, header, footer, nav, article")?.getAttribute("aria-label") || a.closest("[id]")?.id || "page";
      if (/^https:\/\/app[.-]/.test(href) || href === "/") {
        track("cta_click", { location: where });
      } else if (href.startsWith("#")) {
        track("nav_click", { target: href.slice(1, 40) });
      } else if (href.startsWith("/legal/")) {
        track("legal_open", { page: href.slice(7, 20) });
      }
      return;
    }
    const tab = el.closest(".tour__tab");
    if (tab) track("tour_tab", { tab: tab.id.replace("tour-tab-", "") });
  });
  document.querySelectorAll(".faq details").forEach((d, i) => {
    d.addEventListener("toggle", () => {
      if (d.open) track("faq_open", { question: i + 1 });
    });
  });
  const pricing = document.querySelector("#pricing");
  if (pricing && "IntersectionObserver" in window) {
    const io = new IntersectionObserver((entries) => {
      if (entries.some((x) => x.isIntersecting)) {
        track("pricing_view", {});
        io.disconnect();
      }
    }, { threshold: 0.4 });
    io.observe(pricing);
  }
  window.addEventListener("naykit:contact-sent", () => track("contact_sent", {}));
}
