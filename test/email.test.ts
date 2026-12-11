// Password reset and email verification (worker/routes/email.ts, EMAIL_FLOWS).
// Emails go to the "test" provider's in-memory capture (vitest.config.ts EMAIL_PROVIDER).
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { capturedEmails, type EmailMessage } from "../worker/lib/email.ts";
import { hashToken } from "../worker/routes/email.ts";
import { addMember, api, createApiKey, login, mcp, ok, PASSWORD, register, type Session } from "./helpers.ts";

const NEW_PASSWORD = "a brand new passphrase 42";

/** Every console line the Worker writes during this file, to prove no link leaks into logs. */
const logged: string[] = [];
/** Every token this file read from an email. */
const seenTokens = new Set<string>();

beforeAll(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("outbound fetch is not allowed in email tests");
  });
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    const original = console[level];
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : String(a))).join(" "));
      void original;
    });
  }
});

afterAll(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  capturedEmails().length = 0;
});

async function waitFor<T>(check: () => T | undefined | null | false, what: string): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const v = check();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Lets background work (ctx.waitUntil) finish. */
const settle = () => new Promise((r) => setTimeout(r, 150));

function linkIn(msg: EmailMessage, kind: "reset" | "verify"): string {
  const m = new RegExp(`https?://[^\\s/]+/${kind}#([A-Za-z0-9_-]+)`).exec(msg.text);
  if (!m) throw new Error(`no ${kind} link in the email`);
  seenTokens.add(m[1]);
  return m[1];
}

const emailsTo = (to: string) => capturedEmails().filter((m) => m.to === to);

async function requestReset(email: string) {
  return api("/api/auth/password-reset/request", { method: "POST", body: { email } });
}

const resetEmailsTo = (to: string) => emailsTo(to).filter((m) => m.subject.startsWith("Reset"));

/** Asks for a reset and returns the token from the (new) email. */
async function resetToken(email: string): Promise<string> {
  const before = resetEmailsTo(email).length;
  const r = await requestReset(email);
  expect(r.status, r.text).toBe(200);
  await waitFor(() => resetEmailsTo(email).length > before, `reset email to ${email}`);
  return linkIn(resetEmailsTo(email).at(-1)!, "reset");
}

/** Moves the login's links of the last minute two minutes back: past the cooldown, inside the day. */
async function pastCooldown(userId: string): Promise<void> {
  const twoMinutesAgo = new Date(Date.now() - 2 * 60 * 1000).toISOString();
  await env.DB.prepare("UPDATE email_tokens SET created_at = ?1 WHERE user_id = ?2 AND created_at > ?1")
    .bind(twoMinutesAgo, userId)
    .run();
}

async function confirmReset(token: string, password = NEW_PASSWORD) {
  return api("/api/auth/password-reset/confirm", { method: "POST", body: { token, password } });
}

async function tokenCount(userId: string, purpose?: string): Promise<number> {
  const r = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM email_tokens WHERE user_id = ?${purpose ? " AND purpose = ?" : ""}`,
  )
    .bind(...(purpose ? [userId, purpose] : [userId]))
    .first<{ n: number }>();
  return r?.n ?? 0;
}

describe("config and me", () => {
  it("tells the sign-in form that email flows are on", async () => {
    expect((await ok("/api/auth/config")).email_flows).toBe(true);
  });

  it("sends a verification link at registration and shows email_verified: false", async () => {
    const s = await register("verify-new@example.test", { verified: false });
    const msg = emailsTo(s.email).at(-1)!;
    expect(msg.subject).toBe("Confirm your email for Naykit");
    expect(msg.subject).not.toContain(s.email);
    expect(msg.html).toBeUndefined();
    linkIn(msg, "verify");
    expect((await ok("/api/auth/me", { as: s })).user.email_verified).toBe(false);
  });
});

describe("email verification", () => {
  it("a verify link marks the login verified, once", async () => {
    const s = await register("verify-once@example.test", { verified: false });
    const token = linkIn(emailsTo(s.email).at(-1)!, "verify");
    // Anyone holding the link may use it: no sign-in needed (another browser).
    expect((await api("/api/auth/verify-email", { method: "POST", body: { token } })).status).toBe(200);
    expect((await ok("/api/auth/me", { as: s })).user.email_verified).toBe(true);
    const again = await api("/api/auth/verify-email", { method: "POST", body: { token } });
    expect(again.status).toBe(400);
    expect(await tokenCount(s.id)).toBe(0);
  });

  it("stores only a hash of the token", async () => {
    const s = await register("verify-hash@example.test", { verified: false });
    const token = linkIn(emailsTo(s.email).at(-1)!, "verify");
    const row = await env.DB.prepare("SELECT token_hash FROM email_tokens WHERE user_id = ?").bind(s.id).first<{ token_hash: string }>();
    expect(row!.token_hash).not.toBe(token);
    expect(row!.token_hash).toBe(await hashToken(token));
  });

  it("resend: a new link for the signed-in login, with a cooldown; a verify ends every link", async () => {
    const s = await register("verify-resend@example.test", { verified: false });
    const first = linkIn(emailsTo(s.email).at(-1)!, "verify");
    // Just sent at registration: wait a minute.
    expect((await api("/api/account/verify-email/resend", { method: "POST", as: s })).status).toBe(429);
    // A minute later a new link is sent; the first one keeps working.
    await pastCooldown(s.id);
    expect((await ok("/api/account/verify-email/resend", { method: "POST", as: s })).email_verified).toBe(false);
    const second = linkIn(emailsTo(s.email).at(-1)!, "verify");
    expect(second).not.toBe(first);
    expect((await api("/api/auth/verify-email", { method: "POST", body: { token: first } })).status).toBe(200);
    // Verified: the other outstanding link is gone.
    expect((await api("/api/auth/verify-email", { method: "POST", body: { token: second } })).status).toBe(400);
    expect(await tokenCount(s.id, "verify")).toBe(0);
    // Verified: nothing more is sent.
    const count = capturedEmails().length;
    expect((await ok("/api/account/verify-email/resend", { method: "POST", as: s })).email_verified).toBe(true);
    expect(capturedEmails().length).toBe(count);
  });

  it("resend: at most 5 links a day", async () => {
    const s = await register("verify-cap@example.test", { verified: false });
    // 1 at registration + 4 resends = 5 in the last day.
    for (let i = 0; i < 4; i++) {
      await pastCooldown(s.id);
      await ok("/api/account/verify-email/resend", { method: "POST", as: s });
    }
    expect(emailsTo(s.email)).toHaveLength(5);
    await pastCooldown(s.id);
    expect((await api("/api/account/verify-email/resend", { method: "POST", as: s })).status).toBe(429);
    expect(emailsTo(s.email)).toHaveLength(5);
    // A day later the old rows drop out of the count.
    await env.DB.prepare("UPDATE email_tokens SET created_at = '2020-01-01T00:00:00.000Z' WHERE user_id = ?").bind(s.id).run();
    await ok("/api/account/verify-email/resend", { method: "POST", as: s });
    expect(emailsTo(s.email)).toHaveLength(6);
    expect(await tokenCount(s.id, "verify")).toBe(1);
  });

  it("resend needs a sign-in", async () => {
    expect((await api("/api/account/verify-email/resend", { method: "POST" })).status).toBe(401);
  });

  it("an expired link is refused and used up", async () => {
    const s = await register("verify-expired@example.test", { verified: false });
    const token = linkIn(emailsTo(s.email).at(-1)!, "verify");
    await env.DB.prepare("UPDATE email_tokens SET expires_at = '2020-01-01T00:00:00.000Z' WHERE user_id = ?").bind(s.id).run();
    expect((await api("/api/auth/verify-email", { method: "POST", body: { token } })).status).toBe(400);
    expect((await ok("/api/auth/me", { as: s })).user.email_verified).toBe(false);
    expect(await tokenCount(s.id)).toBe(0);
  });

  it("refuses malformed tokens", async () => {
    for (const token of [undefined, "", "short", "x".repeat(500), "has spaces in it, not base64url!!"]) {
      expect((await api("/api/auth/verify-email", { method: "POST", body: { token } })).status).toBe(400);
    }
  });
});

describe("password reset", () => {
  it("answers the same for an unknown address and sends nothing", async () => {
    const known = await register("reset-known@example.test");
    capturedEmails().length = 0;
    const unknown = await requestReset("nobody-here@example.test");
    const real = await requestReset(known.email);
    expect(unknown.status).toBe(200);
    expect(real.status).toBe(200);
    expect(unknown.text).toBe(real.text);
    await waitFor(() => emailsTo(known.email).length > 0, "reset email");
    await settle();
    expect(capturedEmails().map((m) => m.to)).toEqual([known.email]);
    expect(capturedEmails()[0].subject).toBe("Reset your Naykit password");
  });

  it("sets the password, signs out everywhere, and works once", async () => {
    const s = await register("reset-flow@example.test", { verified: false });
    const other = await login(s.email); // a second device
    const key = await createApiKey(s);
    const token = await resetToken(s.email);

    const r = await api("/api/auth/password-reset/confirm", { method: "POST", body: { token, password: NEW_PASSWORD } });
    expect(r.status, r.text).toBe(200);
    expect(r.headers.get("set-cookie")).toBeNull();

    // Every session and (by default) API key is gone.
    for (const who of [s, other]) expect((await api("/api/auth/me", { as: who })).status).toBe(401);
    await expect(mcp(key, "tools/list")).rejects.toThrow(/401/);
    const revoked = await env.DB.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND revoked_at IS NULL").bind(s.id).first<{ n: number }>();
    expect(revoked!.n).toBe(0);

    // The old password no longer works, the new one does; the email counts as verified.
    await expect(login(s.email)).rejects.toThrow(/401/);
    const fresh = await api("/api/auth/login", { method: "POST", body: { email: s.email, password: NEW_PASSWORD } });
    expect(fresh.status).toBe(200);
    expect(fresh.body.user.email_verified).toBe(true);

    // Single use.
    const again = await api("/api/auth/password-reset/confirm", { method: "POST", body: { token, password: "yet another passphrase" } });
    expect(again.status).toBe(400);
    expect(await tokenCount(s.id, "reset")).toBe(0);
  });

  it("can keep API keys when asked", async () => {
    const s = await register("reset-keep-keys@example.test");
    const key = await createApiKey(s);
    const token = await resetToken(s.email);
    await ok("/api/auth/password-reset/confirm", { method: "POST", body: { token, password: NEW_PASSWORD, revoke_api_keys: false } });
    await mcp(key, "tools/list");
  });

  it("enforces the password rules without using up the token", async () => {
    const s = await register("reset-rules@example.test");
    const token = await resetToken(s.email);
    for (const password of [undefined, "", "short", "x".repeat(201)]) {
      const r = await api("/api/auth/password-reset/confirm", { method: "POST", body: { token, password } });
      expect(r.status, String(password)).toBe(400);
    }
    expect(await tokenCount(s.id, "reset")).toBe(1);
    await ok("/api/auth/password-reset/confirm", { method: "POST", body: { token, password: NEW_PASSWORD } });
  });

  it("refuses an expired link", async () => {
    const s = await register("reset-expired@example.test");
    const token = await resetToken(s.email);
    await env.DB.prepare("UPDATE email_tokens SET expires_at = '2020-01-01T00:00:00.000Z' WHERE user_id = ? AND purpose = 'reset'").bind(s.id).run();
    const r = await api("/api/auth/password-reset/confirm", { method: "POST", body: { token, password: NEW_PASSWORD } });
    expect(r.status).toBe(400);
    await login(s.email); // password unchanged
  });

  it("expires in 30 minutes", async () => {
    const s = await register("reset-ttl@example.test");
    await resetToken(s.email);
    const row = await env.DB.prepare("SELECT created_at, expires_at FROM email_tokens WHERE user_id = ? AND purpose = 'reset'")
      .bind(s.id)
      .first<{ created_at: string; expires_at: string }>();
    expect(Date.parse(row!.expires_at) - Date.parse(row!.created_at)).toBe(30 * 60 * 1000);
  });

  it("a token works only for its own purpose", async () => {
    const s = await register("reset-purpose@example.test", { verified: false });
    const verify = linkIn(emailsTo(s.email).at(-1)!, "verify");
    const reset = await resetToken(s.email);
    expect((await api("/api/auth/password-reset/confirm", { method: "POST", body: { token: verify, password: NEW_PASSWORD } })).status).toBe(400);
    expect((await api("/api/auth/verify-email", { method: "POST", body: { token: reset } })).status).toBe(400);
    // Neither was used up by the wrong route.
    expect(await tokenCount(s.id, "verify")).toBe(1);
    expect(await tokenCount(s.id, "reset")).toBe(1);
    await login(s.email);
  });

  it("a new request does not end an older link; one email a minute", async () => {
    const s = await register("reset-older@example.test");
    const first = await resetToken(s.email);
    await requestReset(s.email); // within the minute: no new email
    await settle();
    expect(resetEmailsTo(s.email)).toHaveLength(1);
    await pastCooldown(s.id);
    const second = await resetToken(s.email);
    expect(second).not.toBe(first);
    // The older link still works (someone may be about to use it).
    expect((await confirmReset(first)).status).toBe(200);
  });

  it("after a reset every other outstanding link is dead", async () => {
    const s = await register("reset-others@example.test");
    const tokens = [await resetToken(s.email)];
    for (let i = 0; i < 2; i++) {
      await pastCooldown(s.id);
      tokens.push(await resetToken(s.email));
    }
    expect((await confirmReset(tokens[1])).status).toBe(200);
    for (const t of [tokens[0], tokens[2]]) expect((await confirmReset(t, "yet another passphrase")).status).toBe(400);
    expect(await tokenCount(s.id, "reset")).toBe(0);
  });

  it("the 6th request in a day sends nothing and answers the same", async () => {
    const s = await register("reset-cap@example.test");
    const tokens: string[] = [];
    for (let i = 0; i < 5; i++) {
      await pastCooldown(s.id);
      tokens.push(await resetToken(s.email));
    }
    await pastCooldown(s.id);
    const sixth = await requestReset(s.email);
    const unknown = await requestReset("nobody-cap@example.test");
    expect(sixth.status).toBe(200);
    expect(sixth.text).toBe(unknown.text);
    await settle();
    expect(resetEmailsTo(s.email)).toHaveLength(5);
    expect(await tokenCount(s.id, "reset")).toBe(5);
    // Expired reset links (30 min) still count for the day, so waiting does not help.
    await env.DB.prepare("UPDATE email_tokens SET expires_at = '2020-01-01T00:00:00.000Z' WHERE user_id = ? AND purpose = 'reset'")
      .bind(s.id)
      .run();
    await requestReset(s.email);
    await settle();
    expect(resetEmailsTo(s.email)).toHaveLength(5);
  });

  it("is rate limited per address, whatever the IP", async () => {
    const email = "reset-limit@example.test";
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await requestReset(email)).status);
    expect(statuses.slice(0, 10).every((s) => s === 200)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });

  it("members reset their own password too", async () => {
    const owner = await register("reset-owner@example.test");
    const member: Session = await addMember(owner, "reset-member@example.test", "member");
    const token = await resetToken(member.email);
    await ok("/api/auth/password-reset/confirm", { method: "POST", body: { token, password: NEW_PASSWORD } });
    expect((await api("/api/auth/me", { as: member })).status).toBe(401);
    expect((await api("/api/auth/me", { as: owner })).status).toBe(200);
    const r = await api("/api/auth/login", { method: "POST", body: { email: member.email, password: NEW_PASSWORD } });
    expect(r.status).toBe(200);
    expect(r.body.user.role).toBe("member");
  });

  it("refuses a malformed address", async () => {
    expect((await requestReset("not-an-email")).status).toBe(400);
    expect((await api("/api/auth/password-reset/request", { method: "POST", body: {} })).status).toBe(400);
  });
});

describe("adding people needs a confirmed email", () => {
  it("an owner with an unconfirmed email cannot add members", async () => {
    const owner = await register("squat-owner@example.test", { verified: false });
    const r = await api("/api/account/members", {
      method: "POST",
      as: owner,
      body: { email: "squat-member@example.test", password: PASSWORD, role: "member" },
    });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe("email_unverified");
    expect(r.body.error).toMatch(/confirm your email/i);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE account_id = ?").bind(owner.id).first<{ n: number }>();
    expect(n!.n).toBe(0);

    // Once confirmed, it works.
    const token = linkIn(emailsTo(owner.email).at(-1)!, "verify");
    await ok("/api/auth/verify-email", { method: "POST", body: { token } });
    await ok("/api/account/members", {
      method: "POST",
      as: owner,
      body: { email: "squat-member@example.test", password: PASSWORD, role: "member" },
    });
  });

  it("is not required while email flows are off", async () => {
    const owner = await register("squat-off@example.test", { verified: false });
    const saved = env.EMAIL_FLOWS;
    (env as { EMAIL_FLOWS?: string }).EMAIL_FLOWS = undefined;
    try {
      await ok("/api/account/members", {
        method: "POST",
        as: owner,
        body: { email: "squat-off-member@example.test", password: PASSWORD, role: "viewer" },
      });
    } finally {
      (env as { EMAIL_FLOWS?: string }).EMAIL_FLOWS = saved;
    }
  });
});

describe("account deletion", () => {
  it("removes the login's tokens", async () => {
    const owner = await register("reset-delete@example.test");
    const member = await addMember(owner, "reset-delete-member@example.test", "member");
    await resetToken(owner.email);
    await resetToken(member.email);
    expect(await tokenCount(owner.id)).toBeGreaterThan(0);
    await ok("/api/account/delete", { method: "POST", as: owner, body: { password: PASSWORD, confirm: "DELETE" } });
    expect(await tokenCount(owner.id)).toBe(0);
    expect(await tokenCount(member.id)).toBe(0);
  });

  it("a member leaving removes their tokens", async () => {
    const owner = await register("reset-leave@example.test");
    const member = await addMember(owner, "reset-leave-member@example.test", "member");
    await resetToken(member.email);
    await ok("/api/account/delete", { method: "POST", as: member, body: { password: PASSWORD, confirm: "DELETE" } });
    expect(await tokenCount(member.id)).toBe(0);
  });
});

describe("sending off (EMAIL_PROVIDER unset)", () => {
  it("answers the same and sends nothing; the warning carries no link", async () => {
    const s = await register("reset-noprovider@example.test");
    const saved = env.EMAIL_PROVIDER;
    (env as { EMAIL_PROVIDER?: string }).EMAIL_PROVIDER = undefined;
    try {
      capturedEmails().length = 0;
      const start = logged.length;
      expect((await requestReset(s.email)).status).toBe(200);
      await waitFor(() => logged.slice(start).some((l) => l.includes("EMAIL_PROVIDER is not set")), "warning");
      expect(capturedEmails()).toEqual([]);
      const lines = logged.slice(start).join("\n");
      expect(lines).not.toContain("/reset#");
      expect(lines).not.toContain(s.email);
    } finally {
      (env as { EMAIL_PROVIDER?: string }).EMAIL_PROVIDER = saved;
    }
  });
});

describe("hardening", () => {
  /** Runs `fn` with some env values replaced. */
  async function withEnv(values: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
    const e = env as unknown as Record<string, string | undefined>;
    const saved = Object.fromEntries(Object.keys(values).map((k) => [k, e[k]]));
    Object.assign(e, values);
    try {
      await fn();
    } finally {
      Object.assign(e, saved);
    }
  }

  it("a real provider without APP_HOST sends nothing (no links from the request origin)", async () => {
    const s = await register("harden-nohost@example.test", { verified: false });
    const fetchSpy = vi.mocked(globalThis.fetch);
    const calls = fetchSpy.mock.calls.length;
    await withEnv({ EMAIL_PROVIDER: "scaleway", EMAIL_API_KEY: "k", EMAIL_PROJECT_ID: "p", EMAIL_FROM: "Naykit <no-reply@naykit.test>", APP_HOST: "" }, async () => {
      const start = logged.length;
      expect((await requestReset(s.email)).status).toBe(200);
      await settle();
      expect(fetchSpy.mock.calls.length).toBe(calls);
      expect(await tokenCount(s.id, "reset")).toBe(0);
      const lines = logged.slice(start).join("\n");
      expect(lines).toMatch(/APP_HOST is not set/);
      expect(lines).not.toContain(s.email);
      await pastCooldown(s.id);
      expect((await api("/api/account/verify-email/resend", { method: "POST", as: s })).status).toBe(503);
    });
  });

  it("with APP_HOST the link points at the app host", async () => {
    const s = await register("harden-apphost@example.test");
    await withEnv({ APP_HOST: "app.naykit.test" }, async () => {
      // The API answers on this host too (only pages redirect), so call it directly.
      const token = await resetToken(s.email);
      expect(resetEmailsTo(s.email).at(-1)!.text).toContain(`https://app.naykit.test/reset#${token}`);
    });
  });

  it('"test" without EMAIL_TEST_CAPTURE counts as no provider', async () => {
    const s = await register("harden-capture@example.test");
    capturedEmails().length = 0;
    await withEnv({ EMAIL_TEST_CAPTURE: undefined }, async () => {
      const start = logged.length;
      expect((await requestReset(s.email)).status).toBe(200);
      await waitFor(() => logged.slice(start).some((l) => l.includes("EMAIL_PROVIDER is not set")), "warning");
      expect(capturedEmails()).toEqual([]);
    });
  });
});

describe("switched off (EMAIL_FLOWS unset, as in production)", () => {
  it("the routes do not exist and nothing is sent", async () => {
    const s = await register("flows-off@example.test");
    const saved = env.EMAIL_FLOWS;
    (env as { EMAIL_FLOWS?: string }).EMAIL_FLOWS = undefined;
    try {
      capturedEmails().length = 0;
      const calls: [string, unknown, Session | null][] = [
        ["/api/auth/password-reset/request", { email: s.email }, null],
        ["/api/auth/password-reset/confirm", { token: "a".repeat(43), password: NEW_PASSWORD }, null],
        ["/api/auth/verify-email", { token: "a".repeat(43) }, null],
        ["/api/account/verify-email/resend", {}, s],
      ];
      for (const [path, body, as] of calls) {
        const r = await api(path, { method: "POST", body, as });
        expect(r.status, path).toBe(404);
        expect(r.body, path).toEqual({ error: "Not found" });
      }
      expect((await ok("/api/auth/config")).email_flows).toBe(false);
      expect("email_verified" in (await ok("/api/auth/me", { as: s })).user).toBe(false);
      const later = await register("flows-off-new@example.test");
      await settle();
      expect(capturedEmails()).toEqual([]);
      expect(await tokenCount(later.id)).toBe(0);
    } finally {
      (env as { EMAIL_FLOWS?: string }).EMAIL_FLOWS = saved;
    }
  });
});

describe("logs", () => {
  it("never contain a token or a link from any email of this file", async () => {
    await settle();
    const all = logged.join("\n");
    expect(seenTokens.size).toBeGreaterThan(10);
    expect(all).not.toMatch(/\/(reset|verify)#/);
    for (const token of seenTokens) expect(all.includes(token)).toBe(false);
  });
});
