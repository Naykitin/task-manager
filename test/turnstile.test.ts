// Turnstile bot check on registration and password logins (worker/lib/turnstile.ts).
// Off in the other tests (no TURNSTILE_SECRET); here it is switched on per test
// and Cloudflare's siteverify is mocked.
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requireTurnstile, turnstileSiteKey } from "../worker/lib/turnstile.ts";
import { api, BASE, register, TERMS } from "./helpers.ts";

const SITE_KEY = "0x-test-site-key";
const SECRET = "0x-test-secret-not-used-anywhere-else";
const HOST = new URL(BASE).hostname;
const PASSWORD = "correct horse battery staple";

type Verdict = { success: boolean; hostname?: string; action?: string };
let verdict: Verdict | Error;
let calls: { url: string; form: Record<string, string> }[];

beforeEach(() => {
  calls = [];
  verdict = { success: true, hostname: HOST, action: "login" };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://challenges.cloudflare.com/turnstile/v0/siteverify")) {
      throw new Error(`unexpected outbound fetch in tests: ${url}`);
    }
    const form: Record<string, string> = {};
    for (const [k, v] of (init!.body as FormData).entries()) form[k] = String(v);
    calls.push({ url, form });
    if (verdict instanceof Error) throw verdict;
    return Response.json(verdict);
  });
  env.TURNSTILE_SITE_KEY = SITE_KEY;
  env.TURNSTILE_SECRET = SECRET;
});

afterEach(() => {
  vi.restoreAllMocks();
  delete env.TURNSTILE_SITE_KEY;
  delete env.TURNSTILE_SECRET;
});

const req = (ip = "198.51.100.7") => new Request(`${BASE}/api/auth/login`, { headers: { "cf-connecting-ip": ip } });

describe("requireTurnstile", () => {
  it("is off unless both the site key and the secret are set", async () => {
    for (const off of [{ TURNSTILE_SECRET: undefined }, { TURNSTILE_SITE_KEY: undefined }]) {
      const e = { ...env, ...off };
      expect(turnstileSiteKey(e)).toBeNull();
      await requireTurnstile(e, req(), undefined, "login");
    }
    expect(calls).toEqual([]);
    expect(turnstileSiteKey(env)).toBe(SITE_KEY);
  });

  it("accepts a valid token for this host and action, sending the secret and IP", async () => {
    await requireTurnstile(env, req(), "tok-1", "login");
    expect(calls).toHaveLength(1);
    expect(calls[0].form).toEqual({ secret: SECRET, response: "tok-1", remoteip: "198.51.100.7" });
  });

  it("refuses a missing or oversized token without calling Cloudflare", async () => {
    for (const t of [undefined, "", 42, "x".repeat(2049)]) {
      await expect(requireTurnstile(env, req(), t, "login")).rejects.toMatchObject({ status: 400 });
    }
    expect(calls).toEqual([]);
  });

  it("refuses a failed check, another hostname, or another form's action", async () => {
    for (const v of [
      { success: false },
      { success: true, hostname: "evil.example", action: "login" },
      { success: true, hostname: HOST, action: "register" },
    ]) {
      verdict = v;
      await expect(requireTurnstile(env, req(), "tok", "login")).rejects.toMatchObject({ status: 400 });
    }
  });

  it("refuses a malformed answer and the test secret outside localhost", async () => {
    verdict = null as unknown as Verdict;
    await expect(requireTurnstile(env, req(), "tok", "login")).rejects.toMatchObject({ status: 400 });
    verdict = { success: true };
    const test = { ...env, TURNSTILE_SECRET: "1x0000000000000000000000000000000AA" };
    await expect(requireTurnstile(test, req(), "tok", "login")).rejects.toMatchObject({ status: 400 });
    await requireTurnstile(test, new Request("http://localhost:5173/api/auth/login"), "tok", "login");
  });

  it("fails closed when Cloudflare cannot be reached", async () => {
    verdict = new Error("network down");
    await expect(requireTurnstile(env, req(), "tok", "login")).rejects.toMatchObject({ status: 503 });
  });
});

describe("routes", () => {
  it("the sign-in config exposes the site key, never the secret", async () => {
    const r = await api("/api/auth/config");
    expect(r.body.turnstile_site_key).toBe(SITE_KEY);
    expect(r.text).not.toContain(SECRET);
  });

  it("registration needs a valid token; without one no user is created", async () => {
    const email = "ts-new@example.test";
    const bad = await api("/api/auth/register", { method: "POST", body: { email, password: PASSWORD, terms_version: TERMS } });
    expect(bad.status).toBe(400);
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE email = ?").bind(email).first<{ n: number }>();
    expect(row!.n).toBe(0);

    verdict = { success: true, hostname: HOST, action: "register" };
    const good = await api("/api/auth/register", {
      method: "POST",
      body: { email, password: PASSWORD, terms_version: TERMS, turnstile_token: "tok" },
    });
    expect(good.status).toBe(201);
  });

  it("login needs a valid token, checked before the password", async () => {
    delete env.TURNSTILE_SECRET;
    const s = await register("ts-login@example.test");
    env.TURNSTILE_SECRET = SECRET;

    // Right password, no token: refused.
    expect((await api("/api/auth/login", { method: "POST", body: { email: s.email, password: PASSWORD } })).status).toBe(400);
    // A token for the register form does not open the login.
    verdict = { success: true, hostname: HOST, action: "register" };
    expect(
      (await api("/api/auth/login", { method: "POST", body: { email: s.email, password: PASSWORD, turnstile_token: "t" } })).status,
    ).toBe(400);
    verdict = { success: true, hostname: HOST, action: "login" };
    const r = await api("/api/auth/login", { method: "POST", body: { email: s.email, password: PASSWORD, turnstile_token: "t" } });
    expect(r.status).toBe(200);
  });
});

describe("OAuth sign-in form (MCP clients)", () => {
  async function authorizePage() {
    const reg = await api("/oauth/register", {
      method: "POST",
      body: { client_name: "Test client", redirect_uris: ["https://client.example/cb"] },
    });
    expect(reg.status).toBe(201);
    const q = new URLSearchParams({
      client_id: reg.body.client_id,
      redirect_uri: "https://client.example/cb",
      response_type: "code",
      code_challenge: "a".repeat(43),
      code_challenge_method: "S256",
      state: "s",
    });
    return api(`/oauth/authorize?${q}`);
  }

  it("shows the widget and allows only Turnstile in its CSP", async () => {
    const page = await authorizePage();
    expect(page.status).toBe(200);
    expect(page.text).toContain(`class="cf-turnstile" data-sitekey="${SITE_KEY}" data-action="login"`);
    const csp = page.headers.get("content-security-policy")!;
    expect(csp).toContain("script-src https://challenges.cloudflare.com;");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("'unsafe-eval'");
  });

  it("refuses a password sign-in without a token", async () => {
    delete env.TURNSTILE_SECRET;
    const s = await register("ts-oauth@example.test");
    env.TURNSTILE_SECRET = SECRET;
    const page = await authorizePage();
    const reqToken = /name="req" value="([^"]+)"/.exec(page.text)![1];
    const form = new URLSearchParams({ req: reqToken, email: s.email, password: PASSWORD, decision: "approve", scope: "read" });
    const r = await exports.default.fetch(
      new Request(`${BASE}/oauth/authorize`, {
        method: "POST",
        headers: { Origin: BASE, "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "10.9.9.9" },
        body: form,
        redirect: "manual",
      }),
    );
    expect(r.status).toBe(200); // the form again, with an error; no redirect with a code
    expect(await r.text()).toContain("Verification failed");
  });
});
