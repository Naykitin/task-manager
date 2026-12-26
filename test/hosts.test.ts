import { authConfig } from "../worker/routes/auth.ts";
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { hosts, routeByHost } from "../worker/hosts.ts";
import type { Env } from "../worker/env.ts";
import { api } from "./helpers.ts";

const APP = "app.naykit.test";
const SITE = "naykit.test";
const OTHER = "task-manager.example.workers.dev";

const PAGE = '<html><head><meta name="robots" content="noindex" /><meta property="og:image" content="/landing/og.jpg" /></head><body><a href="/">Sign in</a><a href="/landing/">Back</a><a href="#x">x</a></body></html>';

/** ASSETS stand-in: records what was asked for; HTML for pages, CSS for files. */
function fakeAssets() {
  const seen: string[] = [];
  const fetcher = {
    async fetch(input: RequestInfo | URL): Promise<Response> {
      const url = new URL(input instanceof Request ? input.url : String(input));
      seen.push(url.pathname + url.search);
      const isFile = /\.[a-z0-9]+$/i.test(url.pathname);
      return isFile
        ? new Response("body{}", { headers: { "content-type": "text/css" } })
        : new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
    },
  };
  return { fetcher, seen };
}

function makeEnv(vars: { APP_HOST?: string; SITE_HOST?: string; NOINDEX?: string; GA_MEASUREMENT_ID?: string }) {
  const { fetcher, seen } = fakeAssets();
  const e = { ...env, APP_HOST: vars.APP_HOST, SITE_HOST: vars.SITE_HOST, NOINDEX: vars.NOINDEX, GA_MEASUREMENT_ID: vars.GA_MEASUREMENT_ID, ASSETS: fetcher } as unknown as Env;
  return { env: e, seen };
}

function isApiPath(path: string): boolean {
  return path.startsWith("/api/") || path === "/mcp" || path.startsWith("/oauth/") || path.startsWith("/.well-known/");
}

async function route(e: Env, href: string, method = "GET") {
  const req = new Request(href, { method, redirect: "manual" });
  const url = new URL(req.url);
  return routeByHost(req, e, url, isApiPath(url.pathname));
}

function expectRedirect(res: Response | null, status: number, location: string) {
  expect(res).not.toBeNull();
  expect(res!.status).toBe(status);
  expect(res!.headers.get("location")).toBe(location);
  expect(res!.headers.get("cache-control")).toBe("no-store");
}

describe("hosts()", () => {
  it("trims, lower-cases and treats blank values as unset", () => {
    expect(hosts({ APP_HOST: "  App.Naykit.TEST ", SITE_HOST: " NAYKIT.test" } as Env)).toEqual({ app: APP, site: SITE });
    expect(hosts({ APP_HOST: "   ", SITE_HOST: SITE } as Env)).toEqual({ app: null, site: null });
    expect(hosts({ APP_HOST: APP, SITE_HOST: "  " } as Env)).toEqual({ app: APP, site: null });
    expect(hosts({ SITE_HOST: SITE } as Env)).toEqual({ app: null, site: null });
  });
});

describe("routeByHost: split off", () => {
  it("no APP_HOST: null for pages and API on any host", async () => {
    const { env: e, seen } = makeEnv({});
    for (const href of [`https://${OTHER}/`, `https://${OTHER}/api/health`, `https://${SITE}/legal/terms`, `https://${APP}/mcp`]) {
      expect(await route(e, href)).toBeNull();
    }
    expect(seen).toEqual([]);
  });

  it("SITE_HOST alone does nothing", async () => {
    const { env: e } = makeEnv({ SITE_HOST: SITE });
    expect(await route(e, `https://${SITE}/`)).toBeNull();
    expect(await route(e, `https://${SITE}/api/health`)).toBeNull();
    expect(await route(e, `https://${OTHER}/board/1`)).toBeNull();
  });

  it("blank APP_HOST is off", async () => {
    const { env: e } = makeEnv({ APP_HOST: "  ", SITE_HOST: SITE });
    expect(await route(e, `https://${SITE}/`)).toBeNull();
    expect(await route(e, `https://${OTHER}/board/1`)).toBeNull();
  });
});

describe("routeByHost: app host", () => {
  const { env: e, seen } = makeEnv({ APP_HOST: APP, SITE_HOST: SITE });

  it("serves the app's pages and API as before", async () => {
    // (/assets/*, /fonts/*, /icons/*, /landing/media|shots/* never reach the Worker:
    // run_worker_first exclusions in wrangler.jsonc.)
    for (const p of ["/", "/board/123", "/share", "/sw.js", "/api/health", "/mcp", "/oauth/authorize"]) {
      expect(await route(e, `https://${APP}${p}`)).toBeNull();
    }
    expect(seen).toEqual([]);
  });

  it("sends the legal texts and the landing to the site, keeping the query", async () => {
    expectRedirect(await route(e, `https://${APP}/legal/terms`), 301, `https://${SITE}/legal/terms`);
    expectRedirect(await route(e, `https://${APP}/legal/terms?lang=es`), 301, `https://${SITE}/legal/terms?lang=es`);
    expectRedirect(await route(e, `https://${APP}/landing/`), 301, `https://${SITE}/`);
    expectRedirect(await route(e, `https://${APP}/landing?ref=x`), 301, `https://${SITE}/?ref=x`);
    expectRedirect(await route(e, `https://${APP}/landing/index.html`), 301, `https://${SITE}/`);
  });

  it("without SITE_HOST the legal texts and landing stay on the app", async () => {
    const { env: noSite } = makeEnv({ APP_HOST: APP });
    expect(await route(noSite, `https://${APP}/legal/terms`)).toBeNull();
    expect(await route(noSite, `https://${APP}/landing/`)).toBeNull();
  });

  it("matches the host case-insensitively", async () => {
    const { env: upper } = makeEnv({ APP_HOST: " APP.Naykit.Test ", SITE_HOST: "Naykit.TEST" });
    expect(await route(upper, `https://APP.NAYKIT.TEST/board/1`)).toBeNull();
    expectRedirect(await route(upper, `https://App.Naykit.Test/legal/terms`), 301, `https://${SITE}/legal/terms`);
  });
});

describe("routeByHost: site host", () => {
  it('serves the landing at "/" with links pointed at the right hosts', async () => {
    const { env: e, seen } = makeEnv({ APP_HOST: APP, SITE_HOST: SITE });
    const res = await route(e, `https://${SITE}/`);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(200);
    expect(seen).toEqual(["/landing/"]);
    const html = await res!.text();
    expect(html).toContain(`<a href="https://${APP}/">Sign in</a>`);
    expect(html).toContain('<a href="/">Back</a>');
    expect(html).toContain('<a href="#x">x</a>');
    expect(html).not.toContain('href="/landing/"');
  });

  it("/index.html is the landing too", async () => {
    const { env: e, seen } = makeEnv({ APP_HOST: APP, SITE_HOST: SITE });
    const res = await route(e, `https://${SITE}/index.html`);
    expect(res!.status).toBe(200);
    expect(seen).toEqual(["/landing/"]);
  });

  it("/landing/ moves to /", async () => {
    const { env: e } = makeEnv({ APP_HOST: APP, SITE_HOST: SITE });
    expectRedirect(await route(e, `https://${SITE}/landing/`), 301, `https://${SITE}/`);
    expectRedirect(await route(e, `https://${SITE}/landing?a=1`), 301, `https://${SITE}/?a=1`);
    expectRedirect(await route(e, `https://${SITE}/landing/index.html`), 301, `https://${SITE}/`);
  });

  it("serves the legal texts from the assets with rewritten links", async () => {
    const { env: e, seen } = makeEnv({ APP_HOST: APP, SITE_HOST: SITE });
    const res = await route(e, `https://${SITE}/legal/privacy`);
    expect(res!.status).toBe(200);
    expect(seen).toEqual(["/legal/privacy"]);
    const html = await res!.text();
    expect(html).toContain(`href="https://${APP}/"`);
    expect(html).toContain('<a href="/">Back</a>');
    expect(html).toContain('href="#x"');
    expect((await route(e, `https://${SITE}/legal/es/privacy`))!.status).toBe(200);
    expect(seen).toEqual(["/legal/privacy", "/legal/es/privacy"]);
  });

  it("serves the landing's own files unchanged (an allowlist)", async () => {
    const { env: e, seen } = makeEnv({ APP_HOST: APP, SITE_HOST: SITE });
    const files = ["/landing/landing.css", "/landing/landing.js", "/landing/legal.css", "/landing/og.jpg", "/favicon.svg"];
    for (const p of files) {
      const res = await route(e, `https://${SITE}${p}`);
      expect(res, p).not.toBeNull();
      expect(res!.status, p).toBe(200);
      expect(res!.headers.get("content-type"), p).toBe("text/css");
      expect(await res!.text(), p).toBe("body{}");
    }
    expect(seen).toEqual(files);
  });

  it("sends the app's routes to the app host (308, query kept)", async () => {
    const { env: e, seen } = makeEnv({ APP_HOST: APP, SITE_HOST: SITE });
    expectRedirect(await route(e, `https://${SITE}/board/123?x=1`), 308, `https://${APP}/board/123?x=1`);
    expectRedirect(await route(e, `https://${SITE}/sw.js`), 308, `https://${APP}/sw.js`);
    expectRedirect(await route(e, `https://${SITE}/share`), 308, `https://${APP}/share`);
    expectRedirect(await route(e, `https://${SITE}/manifest.webmanifest`), 308, `https://${APP}/manifest.webmanifest`);
    expect(seen).toEqual([]);
  });

  it("never serves the app's shell on the site: unknown legal or landing paths are a 404", async () => {
    const { env: e, seen } = makeEnv({ APP_HOST: APP, SITE_HOST: SITE });
    for (const p of ["/legal/x", "/legal", "/legal/", "/legal/terms.html", "/legal/terms/", "/legal/es", "/legal/es/", "/legal/es/x", "/legal/fr/terms", "/landing/foo.html", "/landing/x"]) {
      const res = await route(e, `https://${SITE}${p}`);
      expect(res, p).not.toBeNull();
      expect(res!.status, p).toBe(404);
      expect(res!.headers.get("content-type"), p).toBe("text/plain; charset=utf-8");
      expect(res!.headers.get("strict-transport-security"), p).toMatch(/max-age=/);
    }
    expect(seen).toEqual([]);
  });

  it("its own answers carry HSTS and nosniff", async () => {
    const { env: e } = makeEnv({ APP_HOST: APP, SITE_HOST: SITE });
    for (const href of [`https://${OTHER}/`, `https://www.${SITE}/`, `https://${SITE}/board/1`, `https://${APP}/robots.txt`]) {
      const res = (await route(e, href))!;
      expect(res.headers.get("strict-transport-security"), href).toBe("max-age=31536000; includeSubDomains");
      expect(res.headers.get("x-content-type-options"), href).toBe("nosniff");
    }
  });

  it("sends API, MCP, OAuth and discovery to the app host (308)", async () => {
    const { env: e } = makeEnv({ APP_HOST: APP, SITE_HOST: SITE });
    for (const p of ["/api/health", "/mcp", "/oauth/authorize?client_id=c", "/.well-known/oauth-authorization-server"]) {
      expectRedirect(await route(e, `https://${SITE}${p}`), 308, `https://${APP}${p}`);
    }
    expectRedirect(await route(e, `https://${SITE}/api/tasks`, "POST"), 308, `https://${APP}/api/tasks`);
  });

  it("answers the landing's contact form itself (SITE_API), and nothing next to it", async () => {
    const { env: e, seen } = makeEnv({ APP_HOST: APP, SITE_HOST: SITE });
    expect(await route(e, `https://${SITE}/api/contact`, "POST")).toBeNull();
    expect(await route(e, `https://${SITE}/api/contact/config`)).toBeNull();
    // Only those exact paths: anything else under /api still goes to the app host.
    for (const p of ["/api/contact/", "/api/contact/x", "/api/contacts", "/api/contact/config/x", "/api/auth/config"]) {
      expectRedirect(await route(e, `https://${SITE}${p}`, "POST"), 308, `https://${APP}${p}`);
    }
    // On the app host and other hosts they answer as any API path.
    expect(await route(e, `https://${APP}/api/contact`, "POST")).toBeNull();
    expect(await route(e, `https://${OTHER}/api/contact/config`)).toBeNull();
    expect(seen).toEqual([]);
  });

  it("matches the site host case-insensitively", async () => {
    const { env: e, seen } = makeEnv({ APP_HOST: APP, SITE_HOST: "NAYKIT.Test" });
    const res = await route(e, `https://NayKit.TEST/`);
    expect(res!.status).toBe(200);
    expect(seen).toEqual(["/landing/"]);
  });

  it("without SITE_HOST the site host is just another host", async () => {
    const { env: e } = makeEnv({ APP_HOST: APP });
    expectRedirect(await route(e, `https://${SITE}/`), 301, `https://${APP}/`);
    expect(await route(e, `https://${SITE}/api/health`)).toBeNull();
  });
});

describe("routeByHost: other hosts (workers.dev)", () => {
  const { env: e, seen } = makeEnv({ APP_HOST: APP, SITE_HOST: SITE });

  it("pages move to the app host: 301 for GET/HEAD, 308 otherwise", async () => {
    expectRedirect(await route(e, `https://${OTHER}/board/1?x=2`), 301, `https://${APP}/board/1?x=2`);
    expectRedirect(await route(e, `https://${OTHER}/`, "HEAD"), 301, `https://${APP}/`);
    expectRedirect(await route(e, `https://${OTHER}/share`, "POST"), 308, `https://${APP}/share`);
    expectRedirect(await route(e, `https://${OTHER}/legal/terms`), 301, `https://${APP}/legal/terms`);
    expect(seen).toEqual([]);
  });

  it("API, MCP, OAuth and discovery keep answering there", async () => {
    for (const p of ["/api/health", "/mcp", "/oauth/token", "/.well-known/oauth-authorization-server"]) {
      expect(await route(e, `https://${OTHER}${p}`), p).toBeNull();
      expect(await route(e, `https://${OTHER}${p}`, "POST"), p).toBeNull();
    }
  });
});

describe("routeByHost: www and robots.txt", () => {
  it("www.<site> redirects to the site, keeping path and query", async () => {
    const { env: e } = makeEnv({ APP_HOST: APP, SITE_HOST: SITE });
    expectRedirect(await route(e, `https://www.${SITE}/legal/terms?a=1`), 301, `https://${SITE}/legal/terms?a=1`);
    expectRedirect(await route(e, `https://WWW.${SITE}/`), 301, `https://${SITE}/`);
  });

  it("www without a public site goes to the app like any other host", async () => {
    const { env: e } = makeEnv({ APP_HOST: APP });
    expectRedirect(await route(e, `https://www.${SITE}/`), 301, `https://${APP}/`);
  });

  const NONE = "User-agent: *\nDisallow: /\n";

  async function robots(e: Env, host: string) {
    const res = await route(e, `https://${host}/robots.txt`);
    return res ? { status: res.status, type: res.headers.get("content-type"), text: await res.text() } : null;
  }

  it("the app host disallows everything; the site points to its sitemap", async () => {
    const { env: e, seen } = makeEnv({ APP_HOST: APP, SITE_HOST: SITE });
    expect(await robots(e, APP)).toEqual({ status: 200, type: "text/plain; charset=utf-8", text: NONE });
    const site = (await robots(e, SITE))!;
    expect(site.type).toBe("text/plain; charset=utf-8");
    expect(site.text).toContain("Disallow: /api/\n");
    expect(site.text).not.toMatch(/Disallow: \/\n/);
    expect(site.text).toContain(`Sitemap: https://${SITE}/sitemap.xml`);
    const map = (await route(e, `https://${SITE}/sitemap.xml`))!;
    expect(map.headers.get("content-type")).toBe("application/xml; charset=utf-8");
    expect(await map.text()).toContain(`<loc>https://${SITE}/</loc>`);
    expect(seen).toEqual([]);
  });

  it("the published landing is indexable with canonical and absolute share image", async () => {
    const { env: e } = makeEnv({ APP_HOST: APP, SITE_HOST: SITE });
    const html = await (await route(e, `https://${SITE}/`))!.text();
    expect(html).not.toContain('name="robots"');
    expect(html).toContain(`<link rel="canonical" href="https://${SITE}/" />`);
    expect(html).toContain(`<meta property="og:url" content="https://${SITE}/" />`);
    expect(html).toContain(`content="https://${SITE}/landing/og.jpg"`);
  });

  it("on a NOINDEX deployment the landing keeps its noindex and gets no canonical", async () => {
    const { env: e } = makeEnv({ APP_HOST: APP, SITE_HOST: SITE, NOINDEX: "1" });
    const html = await (await route(e, `https://${SITE}/`))!.text();
    expect(html).toContain('<meta name="robots" content="noindex" />');
    expect(html).not.toContain("canonical");
    expect(html).toContain(`href="https://${APP}/"`);
  });

  it("NOINDEX disallows everything on every host, with or without APP_HOST", async () => {
    for (const vars of [{ NOINDEX: "1" }, { NOINDEX: "1", APP_HOST: APP, SITE_HOST: SITE }]) {
      const { env: e, seen } = makeEnv(vars);
      for (const host of [OTHER, SITE, APP]) expect((await robots(e, host))!.text).toBe(NONE);
      expect(seen).toEqual([]);
    }
  });

  it("without NOINDEX or APP_HOST robots.txt is the asset as before", async () => {
    const { env: e } = makeEnv({});
    expect(await route(e, `https://${OTHER}/robots.txt`)).toBeNull();
  });
});

describe("landing analytics id (GA_MEASUREMENT_ID)", () => {
  const meta = (html: string) => html.match(/<meta name="naykit-ga" content="([^"]*)"/)?.[1] ?? null;

  it("the landing gets the id in a meta tag, also on a NOINDEX deployment", async () => {
    for (const NOINDEX of [undefined, "1"]) {
      const { env: e } = makeEnv({ APP_HOST: APP, SITE_HOST: SITE, NOINDEX, GA_MEASUREMENT_ID: " G-0CYXG3L77K " });
      const res = await route(e, `https://${SITE}/`);
      expect(meta(await res!.text())).toBe("G-0CYXG3L77K");
    }
  });

  it("no tag without the var, or with anything that is not a G- id", async () => {
    for (const GA_MEASUREMENT_ID of [undefined, "", "UA-123-1", 'G-ABC" onload="x', "g-abcdef"]) {
      const { env: e } = makeEnv({ APP_HOST: APP, SITE_HOST: SITE, GA_MEASUREMENT_ID });
      const html = await (await route(e, `https://${SITE}/`))!.text();
      expect(html).not.toContain("naykit-ga");
    }
  });

  it("only that page gets Google in its CSP; without an id it keeps the static policy", async () => {
    const { analyticsCsp } = await import("../worker/hosts.ts");
    const base = "default-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'";
    const out = analyticsCsp(base);
    expect(out).toContain("script-src 'self' https://www.googletagmanager.com");
    expect(out).toContain("connect-src 'self' https://*.google-analytics.com");
    expect(out).toContain("img-src 'self' data: https://*.google-analytics.com");
    expect(out.startsWith("default-src 'self';")).toBe(true);
  });

  it("legal pages never get it", async () => {
    const { env: e } = makeEnv({ APP_HOST: APP, SITE_HOST: SITE, GA_MEASUREMENT_ID: "G-0CYXG3L77K" });
    const html = await (await route(e, `https://${SITE}/legal/privacy`))!.text();
    expect(html).not.toContain("naykit-ga");
  });

  it("the analytics script is one of the site's files", async () => {
    const { env: e, seen } = makeEnv({ APP_HOST: APP, SITE_HOST: SITE });
    const res = await route(e, `https://${SITE}/landing/analytics.js`);
    expect(res!.status).toBe(200);
    expect(seen).toContain("/landing/analytics.js");
  });
});

describe("through the Worker", () => {
  it("with the default test env (no APP_HOST) the API answers as before", async () => {
    const r = await api("/api/health");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, db: "ok" });
  });
});

describe("authConfig: links to the public site", () => {
  it("no site: no site_url and no support address", async () => {
    const r = await (authConfig({ ...env, APP_HOST: "", SITE_HOST: "", EMAIL_REPLY_TO: "support@naykit.test" } as unknown as Env)).json<Record<string, unknown>>();
    expect(r.site_url).toBeNull();
    expect(r.support_email).toBeNull();
  });
  it("site served: its https URL and the support address, a header-unsafe address left out", async () => {
    const base = { ...env, APP_HOST: APP, SITE_HOST: " Naykit.TEST " } as unknown as Env;
    const r = await authConfig({ ...base, EMAIL_REPLY_TO: "support@naykit.test" } as Env).json<Record<string, unknown>>();
    expect(r.site_url).toBe("https://naykit.test");
    expect(r.support_email).toBe("support@naykit.test");
    const bad = await authConfig({ ...base, EMAIL_REPLY_TO: "x@naykit.test\r\nBcc: y@evil.test" } as Env).json<Record<string, unknown>>();
    expect(bad.support_email).toBeNull();
  });
});
