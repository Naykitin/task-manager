// OAuth races and consent details from the third audit (2026-12-05).
import { env, exports } from "cloudflare:workers";
import { SignJWT, decodeJwt } from "jose";
import { describe, expect, it } from "vitest";
import { createSessionToken } from "../worker/auth.ts";
import { api, BASE, PASSWORD, register } from "./helpers.ts";

const b64u = (buf: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

let ip = 1;
async function form(path: string, body: Record<string, string>, cookie?: string): Promise<Response> {
  const headers: Record<string, string> = {
    Origin: BASE,
    "content-type": "application/x-www-form-urlencoded",
    "cf-connecting-ip": `10.83.${Math.floor(ip / 250)}.${(ip++ % 250) + 1}`,
  };
  if (cookie) headers.cookie = cookie;
  return exports.default.fetch(new Request(`${BASE}${path}`, { method: "POST", headers, body: new URLSearchParams(body), redirect: "manual" }));
}

/** Registers a client and opens its consent page; returns what the next steps need. */
async function start(redirect: string, cookie?: string) {
  const reg = await api("/oauth/register", { method: "POST", body: { client_name: "Race agent", redirect_uris: [redirect] } });
  const clientId = reg.body.client_id as string;
  const verifier = b64u(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64u(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const q = new URLSearchParams({ client_id: clientId, redirect_uri: redirect, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state: "s" });
  const page = await exports.default.fetch(new Request(`${BASE}/oauth/authorize?${q}`, { headers: cookie ? { cookie } : {} }));
  const reqToken = /name="req" value="([^"]+)"/.exec(await page.text())![1];
  return { clientId, verifier, reqToken };
}

async function approve(redirect: string, cookie: string) {
  const s = await start(redirect, cookie);
  const res = await form("/oauth/authorize", { req: s.reqToken, decision: "approve", scope: "read" }, cookie);
  const code = new URL(res.headers.get("location")!).searchParams.get("code")!;
  return { ...s, code };
}

const liveTokens = async (clientId: string) =>
  (await env.DB.prepare("SELECT COUNT(*) n FROM oauth_tokens WHERE client_id = ? AND revoked_at IS NULL").bind(clientId).first<{ n: number }>())!.n;

describe("a disconnect landing while a grant is being exchanged", () => {
  // The trigger plays the disconnect (integrations.ts) at the moment the old credential is
  // spent. Before the fix the new token was written after that, in its own call, and
  // survived; now both happen in one transaction, so the disconnect catches the new token.
  it("leaves no live token after a code exchange", async () => {
    const me = await register("oauth-race-code@example.test");
    const { clientId, verifier, code } = await approve("https://agent.example/cb", me.cookie);
    await env.DB.prepare(
      `CREATE TRIGGER race_disconnect_code AFTER DELETE ON oauth_codes BEGIN
         UPDATE oauth_tokens SET revoked_at = 'x' WHERE client_id = OLD.client_id AND revoked_at IS NULL;
       END`,
    ).run();
    try {
      await form("/oauth/token", { grant_type: "authorization_code", code, redirect_uri: "https://agent.example/cb", client_id: clientId, code_verifier: verifier });
    } finally {
      await env.DB.prepare("DROP TRIGGER race_disconnect_code").run();
    }
    expect(await liveTokens(clientId)).toBe(0);
  });

  it("leaves no live token after a refresh", async () => {
    const me = await register("oauth-race-refresh@example.test");
    const { clientId, verifier, code } = await approve("https://agent.example/cb", me.cookie);
    const tok = await form("/oauth/token", { grant_type: "authorization_code", code, redirect_uri: "https://agent.example/cb", client_id: clientId, code_verifier: verifier });
    expect(tok.status).toBe(200);
    const { refresh_token } = (await tok.json()) as { refresh_token: string };
    await env.DB.prepare(
      `CREATE TRIGGER race_disconnect_refresh AFTER UPDATE OF revoked_at ON oauth_tokens WHEN OLD.revoked_at IS NULL BEGIN
         DELETE FROM oauth_tokens WHERE client_id = NEW.client_id AND revoked_at IS NULL;
       END`,
    ).run();
    try {
      await form("/oauth/token", { grant_type: "refresh_token", refresh_token, client_id: clientId });
    } finally {
      await env.DB.prepare("DROP TRIGGER race_disconnect_refresh").run();
    }
    expect(await liveTokens(clientId)).toBe(0);
  });

  it("a normal exchange and refresh still work, and a code is single-use", async () => {
    const me = await register("oauth-race-normal@example.test");
    const { clientId, verifier, code } = await approve("https://agent.example/cb", me.cookie);
    const body = { grant_type: "authorization_code", code, redirect_uri: "https://agent.example/cb", client_id: clientId, code_verifier: verifier };
    const [a, b] = await Promise.all([form("/oauth/token", body), form("/oauth/token", body)]);
    expect([a.status, b.status].sort()).toEqual([200, 400]);
    const { refresh_token } = (await (a.status === 200 ? a : b).json()) as { refresh_token: string };
    const r = await form("/oauth/token", { grant_type: "refresh_token", refresh_token, client_id: clientId });
    expect(r.status).toBe(200);
    expect(await liveTokens(clientId)).toBe(1);
  });
});

describe("the token endpoint", () => {
  it("wants exactly the redirect_uri of the authorization request, port included", async () => {
    const me = await register("oauth-race-loopback@example.test");
    const { clientId, verifier, code } = await approve("http://127.0.0.1:4100/cb", me.cookie);
    const res = await form("/oauth/token", { grant_type: "authorization_code", code, redirect_uri: "http://127.0.0.1:9999/cb", client_id: clientId, code_verifier: verifier });
    expect(res.status).toBe(400);
    // A failed attempt spends the code.
    const again = await form("/oauth/token", { grant_type: "authorization_code", code, redirect_uri: "http://127.0.0.1:4100/cb", client_id: clientId, code_verifier: verifier });
    expect(again.status).toBe(400);
  });
});

describe("a client with one registered redirect URI", () => {
  it("may leave redirect_uri out at authorize and then at the token step", async () => {
    const me = await register("oauth-race-no-uri@example.test");
    const reg = await api("/oauth/register", { method: "POST", body: { client_name: "One URI", redirect_uris: ["https://agent.example/one"] } });
    const clientId = reg.body.client_id as string;
    const verifier = b64u(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = b64u(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    const q = new URLSearchParams({ client_id: clientId, response_type: "code", code_challenge: challenge, code_challenge_method: "S256" });
    const page = await exports.default.fetch(new Request(`${BASE}/oauth/authorize?${q}`, { headers: { cookie: me.cookie } }));
    const reqToken = /name="req" value="([^"]+)"/.exec(await page.text())![1];
    const res = await form("/oauth/authorize", { req: reqToken, decision: "approve", scope: "read" }, me.cookie);
    const code = new URL(res.headers.get("location")!).searchParams.get("code")!;
    const tok = await form("/oauth/token", { grant_type: "authorization_code", code, client_id: clientId, code_verifier: verifier });
    expect(tok.status).toBe(200);
  });
});

describe("signing in on the consent page", () => {
  it("accepts the password with spaces around it, as the app's sign-in does", async () => {
    const me = await register("oauth-race-trim@example.test");
    const s = await start("https://agent.example/cb");
    const res = await form("/oauth/authorize", { req: s.reqToken, decision: "approve", scope: "read", email: me.email, password: `  ${PASSWORD} ` });
    expect(res.status).toBe(303);
    expect(new URL(res.headers.get("location")!).searchParams.get("code")).toBeTruthy();
  });

  it("leaves no signed-in device behind when the approval is refused", async () => {
    const me = await register("oauth-race-cap@example.test", { plan: "free" });
    // The Free cap of connected apps is reached.
    const future = new Date(Date.now() + 86_400_000).toISOString();
    for (let i = 0; i < 5; i++) {
      const c = (await api("/oauth/register", { method: "POST", body: { client_name: `App ${i}`, redirect_uris: ["https://agent.example/cb"] } })).body.client_id;
      await env.DB.prepare(
        "INSERT INTO oauth_tokens (id, access_hash, refresh_hash, client_id, user_id, scopes, access_expires_at, refresh_expires_at) VALUES (?, ?, ?, ?, ?, 'read', ?, ?)",
      )
        .bind(`cap-${i}`, `a-${i}`, `r-${i}`, c, me.id, future, future)
        .run();
    }
    const before = (await env.DB.prepare("SELECT COUNT(*) n FROM sessions WHERE user_id = ?").bind(me.id).first<{ n: number }>())!.n;
    const s = await start("https://agent.example/cb");
    const res = await form("/oauth/authorize", { req: s.reqToken, decision: "approve", scope: "read", email: me.email, password: PASSWORD });
    expect(res.status).toBe(200); // the page again, with the reason
    expect(res.headers.get("set-cookie")).toBeNull();
    const after = (await env.DB.prepare("SELECT COUNT(*) n FROM sessions WHERE user_id = ?").bind(me.id).first<{ n: number }>())!.n;
    expect(after).toBe(before);
  });
});

describe("session tokens", () => {
  it("are refused without the session audience, even when signed with the same secret", async () => {
    const me = await register("oauth-race-aud@example.test");
    const real = await createSessionToken(me.id, env as never);
    const { sub, sid } = decodeJwt(real);
    const forged = await new SignJWT({ sub, sid })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuedAt(Math.floor(Date.now() / 1000) + 5)
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode((env as unknown as { JWT_SECRET: string }).JWT_SECRET));
    expect((await api("/api/auth/me", { as: { id: me.id, email: me.email, cookie: `__Host-tm_session=${forged}` } })).status).toBe(401);
    expect((await api("/api/auth/me", { as: { id: me.id, email: me.email, cookie: `__Host-tm_session=${real}` } })).status).toBe(200);
  });
});

describe("guessing the password with a stolen session", () => {
  it("password change and account deletion share one budget of attempts", async () => {
    const me = await register("oauth-race-pwcheck@example.test");
    for (let i = 0; i < 10; i++) await (env as unknown as { AUTH_LIMITER: RateLimit }).AUTH_LIMITER.limit({ key: `pwcheck:${me.id}` });
    const res = await api("/api/account/delete", { method: "POST", as: me, body: { password: "wrong guess", confirm: "DELETE" } });
    expect(res.status).toBe(429);
  });
});
