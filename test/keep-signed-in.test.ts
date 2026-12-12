// "Keep me signed in" (legal self-check, AEPD cookie guide / WP194 3.2): the session
// cookie is a browser-session cookie (no Max-Age, no Expires) unless the person ticked the
// box (`remember: true`, strictly), and every cookie re-issued for that session keeps the
// choice (sessions.persistent, migration 0038). Google: test/google.test.ts.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { SESSION_TTL_SECONDS } from "../worker/auth.ts";
import { api, PASSWORD, register, TERMS, type Session } from "./helpers.ts";

const SESSION = "__Host-tm_session";
const unique = (tag: string) => `${tag}-${crypto.randomUUID().slice(0, 8)}@keep.test`;

/** The full Set-Cookie of the session cookie in a response. */
function sessionSetCookie(headers: Headers): string {
  const c = headers.getSetCookie().find((s) => s.startsWith(`${SESSION}=`));
  if (!c) throw new Error("no session cookie in response");
  return c;
}

function expectBrowserSession(cookie: string) {
  expect(cookie).not.toMatch(/Max-Age/i);
  expect(cookie).not.toMatch(/Expires/i);
  for (const flag of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/"]) expect(cookie).toContain(flag);
}

function expectThirtyDays(cookie: string) {
  expect(cookie).toContain(`Max-Age=${SESSION_TTL_SECONDS}`);
  expect(SESSION_TTL_SECONDS).toBe(60 * 60 * 24 * 30);
}

async function persistentOf(userId: string): Promise<number[]> {
  const { results } = await env.DB.prepare("SELECT persistent FROM sessions WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at")
    .bind(userId)
    .all<{ persistent: number }>();
  return results.map((r) => r.persistent);
}

async function loginWith(email: string, extra: Record<string, unknown>) {
  const r = await api("/api/auth/login", { method: "POST", body: { email, password: PASSWORD, ...extra } });
  expect(r.status, r.text).toBe(200);
  const cookie = sessionSetCookie(r.headers);
  const session: Session = { id: r.body.user.id, email, cookie: cookie.split(";")[0] };
  return { cookie, session };
}

describe("login", () => {
  it("gives a browser-session cookie by default (no Max-Age, no Expires)", async () => {
    const me = await register(unique("default"));
    await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(me.id).run();
    const { cookie, session } = await loginWith(me.email, {});
    expectBrowserSession(cookie);
    expect(await persistentOf(me.id)).toEqual([0]);
    // It is a working session all the same.
    expect((await api("/api/auth/me", { as: session })).status).toBe(200);
  });

  it("gives a 30-day cookie with remember: true", async () => {
    const me = await register(unique("remember"));
    await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(me.id).run();
    const { cookie } = await loginWith(me.email, { remember: true });
    expectThirtyDays(cookie);
    expect(await persistentOf(me.id)).toEqual([1]);
  });

  it.each([["yes"], [1], ["true"], [{}], [[true]], [null]])("treats remember: %j as false", async (value) => {
    const me = await register(unique("strict"));
    await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(me.id).run();
    const { cookie } = await loginWith(me.email, { remember: value });
    expectBrowserSession(cookie);
    expect(await persistentOf(me.id)).toEqual([0]);
  });
});

describe("register", () => {
  const signUp = async (extra: Record<string, unknown>) => {
    const email = unique("signup");
    const r = await api("/api/auth/register", { method: "POST", body: { email, password: PASSWORD, terms_version: TERMS, ...extra } });
    expect(r.status, r.text).toBe(201);
    return { cookie: sessionSetCookie(r.headers), id: r.body.user.id as string };
  };

  it("gives a browser-session cookie by default", async () => {
    const { cookie, id } = await signUp({});
    expectBrowserSession(cookie);
    expect(await persistentOf(id)).toEqual([0]);
  });

  it("gives a 30-day cookie with remember: true, and not with remember: 1", async () => {
    const kept = await signUp({ remember: true });
    expectThirtyDays(kept.cookie);
    expect(await persistentOf(kept.id)).toEqual([1]);
    const loose = await signUp({ remember: 1 });
    expectBrowserSession(loose.cookie);
  });
});

describe("a re-issued cookie keeps the choice", () => {
  it("password change: 30 days stays 30 days, a browser session stays one", async () => {
    for (const remember of [true, false]) {
      const me = await register(unique(`pw-${remember}`));
      const { session } = await loginWith(me.email, remember ? { remember: true } : {});
      const r = await api("/api/account/password", {
        method: "POST",
        as: session,
        body: { current_password: PASSWORD, new_password: "a different long password 42" },
      });
      expect(r.status, r.text).toBe(200);
      const cookie = sessionSetCookie(r.headers);
      if (remember) expectThirtyDays(cookie);
      else expectBrowserSession(cookie);
      // The old sessions are revoked; the one left is this device's new one.
      expect(await persistentOf(me.id)).toEqual([remember ? 1 : 0]);
    }
  });

  it("sign out everywhere: the same", async () => {
    for (const remember of [true, false]) {
      const me = await register(unique(`soe-${remember}`));
      const { session } = await loginWith(me.email, remember ? { remember: true } : {});
      const r = await api("/api/account/sign-out-everywhere", { method: "POST", as: session, body: {} });
      expect(r.status, r.text).toBe(200);
      const cookie = sessionSetCookie(r.headers);
      if (remember) expectThirtyDays(cookie);
      else expectBrowserSession(cookie);
      expect(await persistentOf(me.id)).toEqual([remember ? 1 : 0]);
    }
  });
});

describe("schema", () => {
  it("a session row written without the column is not persistent (fails closed)", async () => {
    const me = await register(unique("schema"));
    const sid = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO sessions (id, user_id) VALUES (?, ?)").bind(sid, me.id).run();
    const row = await env.DB.prepare("SELECT persistent FROM sessions WHERE id = ?").bind(sid).first<{ persistent: number }>();
    expect(row?.persistent).toBe(0);
  });
});
