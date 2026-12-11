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

/** Asks for a reset and returns the token from the email. */
async function resetToken(email: string): Promise<string> {
  const r = await requestReset(email);
  expect(r.status, r.text).toBe(200);
  const msg = await waitFor(() => emailsTo(email).filter((m) => m.subject.startsWith("Reset")).at(-1), `reset email to ${email}`);
  return linkIn(msg, "reset");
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
    const s = await register("verify-new@example.test");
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
    const s = await register("verify-once@example.test");
    const token = linkIn(emailsTo(s.email).at(-1)!, "verify");
    // Anyone holding the link may use it: no sign-in needed (another browser).
    expect((await api("/api/auth/verify-email", { method: "POST", body: { token } })).status).toBe(200);
    expect((await ok("/api/auth/me", { as: s })).user.email_verified).toBe(true);
    const again = await api("/api/auth/verify-email", { method: "POST", body: { token } });
    expect(again.status).toBe(400);
    expect(await tokenCount(s.id)).toBe(0);
  });

  it("stores only a hash of the token", async () => {
    const s = await register("verify-hash@example.test");
    const token = linkIn(emailsTo(s.email).at(-1)!, "verify");
    const row = await env.DB.prepare("SELECT token_hash FROM email_tokens WHERE user_id = ?").bind(s.id).first<{ token_hash: string }>();
    expect(row!.token_hash).not.toBe(token);
    expect(row!.token_hash).toBe(await hashToken(token));
  });

  it("resend: a new link for the signed-in login, with a cooldown", async () => {
    const s = await register("verify-resend@example.test");
    const first = linkIn(emailsTo(s.email).at(-1)!, "verify");
    // Just sent at registration: wait a minute.
    expect((await api("/api/account/verify-email/resend", { method: "POST", as: s })).status).toBe(429);
    // A minute later (moved back in time) a new link replaces the old one.
    await env.DB.prepare("UPDATE email_tokens SET created_at = '2020-01-01T00:00:00.000Z' WHERE user_id = ?").bind(s.id).run();
    expect((await ok("/api/account/verify-email/resend", { method: "POST", as: s })).email_verified).toBe(false);
    const second = linkIn(emailsTo(s.email).at(-1)!, "verify");
    expect(second).not.toBe(first);
    expect((await api("/api/auth/verify-email", { method: "POST", body: { token: first } })).status).toBe(400);
    expect((await api("/api/auth/verify-email", { method: "POST", body: { token: second } })).status).toBe(200);
    // Verified: nothing more is sent.
    const count = capturedEmails().length;
    expect((await ok("/api/account/verify-email/resend", { method: "POST", as: s })).email_verified).toBe(true);
    expect(capturedEmails().length).toBe(count);
  });

  it("resend needs a sign-in", async () => {
    expect((await api("/api/account/verify-email/resend", { method: "POST" })).status).toBe(401);
  });

  it("an expired link is refused and used up", async () => {
    const s = await register("verify-expired@example.test");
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
    const s = await register("reset-flow@example.test");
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
    const s = await register("reset-purpose@example.test");
    const verify = linkIn(emailsTo(s.email).at(-1)!, "verify");
    const reset = await resetToken(s.email);
    expect((await api("/api/auth/password-reset/confirm", { method: "POST", body: { token: verify, password: NEW_PASSWORD } })).status).toBe(400);
    expect((await api("/api/auth/verify-email", { method: "POST", body: { token: reset } })).status).toBe(400);
    // Neither was used up by the wrong route.
    expect(await tokenCount(s.id, "verify")).toBe(1);
    expect(await tokenCount(s.id, "reset")).toBe(1);
    await login(s.email);
  });

  it("only the newest link works, and one email a minute per login", async () => {
    const s = await register("reset-newest@example.test");
    const first = await resetToken(s.email);
    capturedEmails().length = 0;
    await requestReset(s.email); // within the minute: no new email, the first link stays
    await settle();
    expect(emailsTo(s.email)).toEqual([]);
    await env.DB.prepare("UPDATE email_tokens SET created_at = '2020-01-01T00:00:00.000Z' WHERE user_id = ?").bind(s.id).run();
    const second = await resetToken(s.email);
    expect((await api("/api/auth/password-reset/confirm", { method: "POST", body: { token: first, password: NEW_PASSWORD } })).status).toBe(400);
    await ok("/api/auth/password-reset/confirm", { method: "POST", body: { token: second, password: NEW_PASSWORD } });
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
