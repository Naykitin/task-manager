// The pay page (/pay, pay.html + public/landing/pay.js): opens Paddle's checkout for a
// transaction the server made (routes/billing.ts). It loads Paddle's script, so it lives
// on the site host, away from the app's origin, its session cookie and its API; the app
// itself keeps the strict public/_headers policy.
import type { Env } from "./env.ts";
import { paddleConfig } from "./lib/paddle.ts";

export const PAY_PATHS = new Set(["/pay", "/pay/", "/pay.html"]);

/** Paddle's hosts as used by paddle.js v2 (checked 2026-12-30). Its Retain script is left out on purpose. */
function payCsp(sandbox: boolean): string {
  const p = sandbox ? "sandbox-" : "";
  return [
    "default-src 'none'",
    "script-src 'self' https://cdn.paddle.com",
    // paddle.js places its window with style attributes and <style> elements. Styles only, on a page with no user data.
    `style-src 'self' 'unsafe-inline' https://${p}cdn.paddle.com`,
    `img-src 'self' data: https://${p}cdn.paddle.com`,
    "font-src 'self'",
    `connect-src 'self' https://${p}api.paddle.com`,
    `frame-src https://${p}buy.paddle.com`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/** The page, or null when billing is not set up here. `app`: where to go back to. */
export async function payPage(env: Env, url: URL, app: string): Promise<Response | null> {
  const cfg = paddleConfig(env);
  if (!cfg) return null;
  const page = await env.ASSETS.fetch(new Request(new URL("/pay", url)));
  const res = new Response(page.body, page);
  const buy = `https://${cfg.sandbox ? "sandbox-" : ""}buy.paddle.com`;
  res.headers.set("content-security-policy", payCsp(cfg.sandbox));
  res.headers.set("permissions-policy", `camera=(), geolocation=(), usb=(), microphone=(), payment=(self "${buy}")`);
  // A bank or wallet may open in its own window and report back.
  res.headers.set("cross-origin-opener-policy", "same-origin-allow-popups");
  res.headers.set("cache-control", "no-store");
  res.headers.set("x-robots-tag", "noindex, nofollow");
  return new HTMLRewriter()
    .on("body", {
      element(el) {
        el.setAttribute("data-token", cfg.clientToken);
        el.setAttribute("data-env", cfg.sandbox ? "sandbox" : "live");
        el.setAttribute("data-app", app);
      },
    })
    .on("a[data-back]", {
      element(el) {
        el.setAttribute("href", `${app}/settings/plan`);
      },
    })
    .transform(res);
}
