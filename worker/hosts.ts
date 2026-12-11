// Which host serves what, once the app has its own domain.
//
//   SITE_HOST (naykit.com)      the landing at "/", the legal texts at /legal/*
//   APP_HOST  (app.naykit.com)  the app, /api, /mcp, /oauth (everything else)
//   any other host (workers.dev) pages redirect to APP_HOST; /api, /mcp, /oauth
//                                and /.well-known keep answering there, so MCP
//                                clients and OAuth grants made on it still work
//   /api, /mcp, /oauth, /.well-known on SITE_HOST redirect (308) to APP_HOST: one
//   place for sessions, OAuth issuer and MCP
//
// Both unset (local dev, tests, staging before its domain): nothing changes,
// every host serves everything as before. APP_HOST alone: the landing is not
// public yet, so a SITE_HOST request is just "another host" and goes to the app.
//
// Pages reach the Worker through assets.run_worker_first in wrangler.jsonc
// ("/*" minus the big static folders).
import type { Env } from "./env.ts";

/**
 * The only paths the site host serves (an allowlist: with the SPA fallback any
 * other path would come back as the app's index.html on the site origin).
 * /fonts, /icons, /landing/media and /landing/shots never reach the Worker
 * (run_worker_first exclusions) and are served on every host as they are.
 */
const SITE_LEGAL = /^\/legal\/(terms|privacy|cookies|notice|dpa)$/;
const SITE_FILES = new Set(["/landing/landing.css", "/landing/landing.js", "/landing/legal.css", "/landing/og.jpg", "/favicon.svg"]);

/** Added to the Worker's own answers here (redirects, robots.txt, 404); pages from the assets get public/_headers. */
const BASE_HEADERS = {
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
};

/** robots.txt for a host that must stay out of search engines (the app, staging). */
const ROBOTS_NONE = ["User-agent: *", "Disallow: /", ""].join("\n");

/** The configured host names, lower case, or null when unset/blank. */
export function hosts(env: Env): { app: string | null; site: string | null } {
  const clean = (v: string | undefined) => (v && v.trim() ? v.trim().toLowerCase() : null);
  const app = clean(env.APP_HOST);
  // The site split only exists together with an app host to send people to.
  return { app, site: app ? clean(env.SITE_HOST) : null };
}

/**
 * The response chosen by host, or null to go on as before: the API routes for an
 * `api` path (/api, /mcp, /oauth, /.well-known), the static assets otherwise.
 */
export async function routeByHost(req: Request, env: Env, url: URL, api: boolean): Promise<Response | null> {
  const { app, site } = hosts(env);
  const host = url.hostname.toLowerCase();
  const path = url.pathname;

  // Search engines: only the public site is indexed, never the app (its pages are
  // sign-in screens) or a NOINDEX deployment such as staging.
  if (!api && path === "/robots.txt" && (env.NOINDEX === "1" || (app && host === app))) {
    return new Response(ROBOTS_NONE, { headers: { ...BASE_HEADERS, "content-type": "text/plain; charset=utf-8" } });
  }
  if (!app) return null;

  if (api) return site && host === site ? redirect(`https://${app}${path}${url.search}`, 308) : null;

  // www.<site> is only an alias of the site.
  if (site && host === `www.${site}`) return redirect(`https://${site}${path}${url.search}`, 301);

  if (host === app) {
    // The landing and the legal texts live on the site; the app links to /legal/terms.
    if (site && (path === "/landing" || path.startsWith("/landing/") || path === "/legal" || path.startsWith("/legal/"))) {
      return redirect(`https://${site}${sitePath(path)}${url.search}`, 301);
    }
    return null;
  }

  if (site && host === site) {
    if (path === "/" || path === "/index.html") return landing(req, env, url, app);
    if (path === "/robots.txt") return env.ASSETS.fetch(req);
    if (path === "/landing" || path === "/landing/" || path === "/landing/index.html") {
      return redirect(`https://${site}/${url.search}`, 301);
    }
    if (SITE_LEGAL.test(path)) return rewriteLinks(await env.ASSETS.fetch(req), app);
    if (SITE_FILES.has(path)) return env.ASSETS.fetch(req);
    // Other site paths that are not the app's (a mistyped legal page, a landing file
    // that does not exist): a plain 404, never the app's shell.
    if (path === "/legal" || path.startsWith("/legal/") || path.startsWith("/landing/")) return notFound();
    // Anything else (the app's own routes, its JS, /share, /sw.js): the app host.
    return redirect(`https://${app}${path}${url.search}`, 308);
  }

  // workers.dev, or the site host while the landing is not public.
  return redirect(`https://${app}${path}${url.search}`, req.method === "GET" || req.method === "HEAD" ? 301 : 308);
}

/** /landing/ -> /, everything else unchanged. */
function sitePath(path: string): string {
  if (path === "/landing" || path === "/landing/" || path === "/landing/index.html") return "/";
  return path;
}

async function landing(req: Request, env: Env, url: URL, app: string): Promise<Response> {
  const res = await env.ASSETS.fetch(new Request(new URL("/landing/", url), req));
  return rewriteLinks(res, app);
}

/**
 * The landing and legal pages are host-agnostic in the source (href="/" opens the
 * app, href="/landing/" goes back to the landing). On the site host "/" is the
 * landing itself, so point those links at the right hosts.
 */
function rewriteLinks(res: Response, app: string): Response {
  if (!(res.headers.get("content-type") ?? "").includes("text/html")) return res;
  return new HTMLRewriter()
    .on('a[href="/"]', {
      element(el) {
        el.setAttribute("href", `https://${app}/`);
      },
    })
    .on('a[href="/landing/"]', {
      element(el) {
        el.setAttribute("href", "/");
      },
    })
    .transform(res);
}

function redirect(location: string, status: 301 | 308): Response {
  return new Response(null, { status, headers: { ...BASE_HEADERS, location } });
}

function notFound(): Response {
  return new Response("Not found", { status: 404, headers: { ...BASE_HEADERS, "content-type": "text/plain; charset=utf-8" } });
}
