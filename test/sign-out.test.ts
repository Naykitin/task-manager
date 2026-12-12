// Changing the password or "sign out everywhere" ends every other way in: older sessions,
// AI apps connected over OAuth and (unless kept) API keys. Someone who learned the password
// could have created a key or connected an app; the change must cut that too.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createSessionToken } from "../worker/auth.ts";
import { api, createApiKey, mcp, ok, PASSWORD, register, type Session } from "./helpers.ts";

const future = new Date(Date.now() + 30 * 86_400_000).toISOString();

async function connectApp(me: Session): Promise<string> {
  const clientId = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO oauth_clients (client_id, client_name, redirect_uris) VALUES (?, 'App', '[]')").bind(clientId).run();
  const id = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO oauth_tokens (id, access_hash, refresh_hash, client_id, user_id, scopes, access_expires_at, refresh_expires_at) VALUES (?, ?, ?, ?, ?, 'read', ?, ?)",
  )
    .bind(id, `a-${id}`, `r-${id}`, clientId, me.id, future, future)
    .run();
  return id;
}

const tokenRevoked = async (id: string) =>
  (await env.DB.prepare("SELECT revoked_at FROM oauth_tokens WHERE id = ?").bind(id).first<{ revoked_at: string | null }>())!.revoked_at !== null;
const keyWorks = async (key: string) => {
  try {
    return !(await mcp(key, "tools/list")).error;
  } catch {
    return false; // 401: the key no longer works
  }
};
const cookieOf = (r: { headers: Headers }) => r.headers.get("set-cookie")!.split(";")[0];

describe("changing the password", () => {
  it("revokes OAuth apps and API keys by default, signs out other sessions, keeps this one", async () => {
    const me = await register("signout-password@example.test");
    const key = await createApiKey(me);
    const token = await connectApp(me);
    expect(await keyWorks(key)).toBe(true);
    // An app approved a moment ago, its code not yet exchanged.
    const pendingClient = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO oauth_clients (client_id, client_name, redirect_uris) VALUES (?, 'Pending', '[]')").bind(pendingClient).run();
    await env.DB.prepare(
      "INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, scopes, expires_at) VALUES (?, ?, ?, 'https://x.example/cb', 'x', 'read', ?)",
    )
      .bind(`h-${pendingClient}`, pendingClient, me.id, future)
      .run();

    const r = await api("/api/account/password", {
      method: "POST",
      as: me,
      body: { current_password: PASSWORD, new_password: "a brand new password" },
    });
    expect(r.status).toBe(200);
    expect(r.body.revoked).toEqual({ oauth_tokens: 1, api_keys: 1, google: 0 });
    expect(await tokenRevoked(token)).toBe(true);
    expect(await keyWorks(key)).toBe(false);
    const codes = await env.DB.prepare("SELECT COUNT(*) n FROM oauth_codes WHERE user_id = ?").bind(me.id).first<{ n: number }>();
    expect(codes?.n).toBe(0);
    // The old cookie is cut, the fresh one works.
    expect((await api("/api/auth/me", { as: me })).status).toBe(401);
    expect((await api("/api/auth/me", { as: { ...me, cookie: cookieOf(r) } })).status).toBe(200);
  });

  it("keeps API keys when asked to; OAuth apps are revoked anyway", async () => {
    const me = await register("signout-keep-keys@example.test");
    const key = await createApiKey(me);
    const token = await connectApp(me);
    const r = await ok("/api/account/password", {
      method: "POST",
      as: me,
      body: { current_password: PASSWORD, new_password: "a brand new password", revoke_api_keys: false },
    });
    expect(r.revoked).toEqual({ oauth_tokens: 1, api_keys: 0, google: 0 });
    expect(await tokenRevoked(token)).toBe(true);
    expect(await keyWorks(key)).toBe(true);
  });
});

describe("sign out everywhere", () => {
  it("does the same, with or without a body", async () => {
    const me = await register("signout-everywhere@example.test");
    const key = await createApiKey(me);
    const token = await connectApp(me);
    const kept = await ok("/api/account/sign-out-everywhere", { method: "POST", as: me, body: { revoke_api_keys: false } });
    expect(kept.revoked.oauth_tokens).toBe(1);
    expect(await keyWorks(key)).toBe(true);
    expect(await tokenRevoked(token)).toBe(true);

    const fresh = await login2(me);
    const all = await ok("/api/account/sign-out-everywhere", { method: "POST", as: fresh });
    expect(all.revoked.api_keys).toBe(1);
    expect(await keyWorks(key)).toBe(false);
  });
});

describe("a session issued in the same second as the cut", () => {
  it("is cut too", async () => {
    const me = await register("signout-same-second@example.test");
    const now = Date.now();
    const sameSecond = await createSessionToken(me.id, env as never, { issuedAt: Math.floor(now / 1000) });
    await env.DB.prepare("UPDATE users SET sessions_valid_after = ? WHERE id = ?").bind(new Date(now).toISOString(), me.id).run();
    expect((await api("/api/auth/me", { as: { ...me, cookie: `__Host-tm_session=${sameSecond}` } })).status).toBe(401);
    const after = await createSessionToken(me.id, env as never, { issuedAt: Math.floor(now / 1000) + 1 });
    expect((await api("/api/auth/me", { as: { ...me, cookie: `__Host-tm_session=${after}` } })).status).toBe(200);
  });
});

async function login2(me: Session): Promise<Session> {
  // A fresh session after the first sign-out (dated after the cut).
  await new Promise((r) => setTimeout(r, 1100));
  const r = await api("/api/auth/login", { method: "POST", body: { email: me.email, password: PASSWORD } });
  return { ...me, cookie: cookieOf(r) };
}

describe("sessions as rows", () => {
  it("signing out ends the session itself, not only the cookie", async () => {
    const me = await register("sessions-logout@example.test");
    const copied = me.cookie; // e.g. stolen before the sign-out
    expect((await api("/api/auth/logout", { method: "POST", as: me })).status).toBe(200);
    expect((await api("/api/auth/me", { as: { ...me, cookie: copied } })).status).toBe(401);
  });

  it("lists this login's devices and signs one out", async () => {
    const me = await register("sessions-list@example.test");
    const other = await login2(me); // a second device
    const { sessions } = await ok("/api/account/sessions", { as: me });
    expect(sessions).toHaveLength(2);
    const mine = sessions.find((s: { current: boolean }) => s.current);
    const theirs = sessions.find((s: { current: boolean }) => !s.current);
    expect(mine).toBeTruthy();
    expect(JSON.stringify(sessions)).not.toContain("tm_session");
    await ok(`/api/account/sessions/${theirs.id}`, { method: "DELETE", as: me });
    expect((await api("/api/auth/me", { as: other })).status).toBe(401);
    expect((await api("/api/auth/me", { as: me })).status).toBe(200);
    // Signing out the same device twice, or someone else's: 404.
    expect((await api(`/api/account/sessions/${theirs.id}`, { method: "DELETE", as: me })).status).toBe(404);
  });

  it("a token from before sessions were rows (no sid) is refused", async () => {
    const me = await register("sessions-legacy@example.test");
    const { SignJWT } = await import("jose");
    // A current audience, so it is the missing sid (not the audience) that refuses it.
    const legacy = await new SignJWT({ sub: me.id })
      .setProtectedHeader({ alg: "HS256" })
      .setAudience("tm-session")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode((env as unknown as { JWT_SECRET: string }).JWT_SECRET));
    expect((await api("/api/auth/me", { as: { ...me, cookie: `__Host-tm_session=${legacy}` } })).status).toBe(401);
  });
});
