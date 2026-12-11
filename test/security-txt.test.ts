import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { routeByHost } from "../worker/hosts.ts";
import { SECURITY_TXT_EXPIRES } from "../worker/securityTxt.ts";
import type { Env } from "../worker/env.ts";
import { api, BASE } from "./helpers.ts";

const APP = "app.naykit.test";
const SITE = "naykit.test";
const OTHER = "task-manager.example.workers.dev";
const PATH = "/.well-known/security.txt";

function makeEnv(vars: { APP_HOST?: string; SITE_HOST?: string }): { env: Env; seen: string[] } {
  const seen: string[] = [];
  const ASSETS = {
    async fetch(input: RequestInfo | URL): Promise<Response> {
      seen.push(new URL(input instanceof Request ? input.url : String(input)).pathname);
      return new Response("asset");
    },
  };
  return { env: { ...env, APP_HOST: vars.APP_HOST, SITE_HOST: vars.SITE_HOST, ASSETS } as unknown as Env, seen };
}

async function route(e: Env, href: string, method = "GET") {
  const req = new Request(href, { method, redirect: "manual" });
  const url = new URL(req.url);
  return routeByHost(req, e, url, true);
}

function canonicals(body: string): string[] {
  return body.split("\n").filter((l) => l.startsWith("Canonical: ")).map((l) => l.slice("Canonical: ".length));
}

describe("security.txt", () => {
  it("Expires is more than 30 days away (renew SECURITY_TXT_EXPIRES in worker/securityTxt.ts)", () => {
    const expires = Date.parse(SECURITY_TXT_EXPIRES);
    expect(Number.isNaN(expires)).toBe(false);
    expect(expires - Date.now()).toBeGreaterThan(30 * 24 * 3600 * 1000);
    // RFC 9116 recommends less than a year ahead; keep it within ~13 months.
    expect(expires - Date.now()).toBeLessThan(400 * 24 * 3600 * 1000);
  });

  it("the whole Worker serves it with content, type and headers", async () => {
    const r = await api(PATH);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(r.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(r.headers.get("strict-transport-security")).toBe("max-age=31536000; includeSubDomains");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("content-security-policy")).toBe("default-src 'none'; frame-ancestors 'none'");
    expect(r.headers.get("x-frame-options")).toBe("DENY");
    expect(r.text).toBe(
      [
        "Contact: mailto:security@naykit.com",
        `Expires: ${SECURITY_TXT_EXPIRES}`,
        "Preferred-Languages: en, es, ru",
        `Canonical: ${BASE}${PATH}`,
        "",
      ].join("\n"),
    );
    expect(r.text).not.toMatch(/^Policy:/m);
  });

  it("HEAD answers with the headers and no body", async () => {
    const r = await api(PATH, { method: "HEAD" });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(r.text).toBe("");
  });

  it("no hosts configured: the request's origin is canonical", async () => {
    const { env: e } = makeEnv({});
    const res = (await route(e, `https://${OTHER}${PATH}`))!;
    expect(res.status).toBe(200);
    expect(canonicals(await res.text())).toEqual([`https://${OTHER}${PATH}`]);
  });

  it("app and site: answers directly on every host, site listed first", async () => {
    const { env: e, seen } = makeEnv({ APP_HOST: APP, SITE_HOST: SITE });
    for (const host of [SITE, APP, OTHER]) {
      const res = await route(e, `https://${host}${PATH}`);
      expect(res, host).not.toBeNull();
      expect(res!.status, host).toBe(200);
      expect(res!.headers.get("location"), host).toBeNull();
      expect(canonicals(await res!.text()), host).toEqual([`https://${SITE}${PATH}`, `https://${APP}${PATH}`]);
    }
    expect(seen).toEqual([]);
  });

  it("app host alone: only the app is canonical", async () => {
    const { env: e } = makeEnv({ APP_HOST: APP });
    for (const host of [SITE, APP, OTHER]) {
      const res = (await route(e, `https://${host}${PATH}`))!;
      expect(res.status, host).toBe(200);
      expect(canonicals(await res.text()), host).toEqual([`https://${APP}${PATH}`]);
    }
  });

  it("OAuth discovery and other /.well-known paths on the site host still go to the app (308)", async () => {
    const { env: e } = makeEnv({ APP_HOST: APP, SITE_HOST: SITE });
    for (const p of [
      "/.well-known/oauth-authorization-server",
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/unknown.txt",
      "/.well-known/security.txt.bak",
    ]) {
      const res = (await route(e, `https://${SITE}${p}`))!;
      expect(res.status, p).toBe(308);
      expect(res.headers.get("location"), p).toBe(`https://${APP}${p}`);
    }
    // Other methods are not ours either.
    const post = (await route(e, `https://${SITE}${PATH}`, "POST"))!;
    expect(post.status).toBe(308);
  });

  it("OAuth discovery is unchanged in the whole Worker", async () => {
    const r = await api("/.well-known/oauth-authorization-server");
    expect(r.status).toBe(200);
    expect(r.body.issuer).toBe(BASE);
  });
});
