// The global daily email cap (worker/lib/email.ts claimSendSlot, EMAIL_DAILY_LIMIT per
// kind of email). The "test" capture provider counts like a real one, so each test sets
// a small limit.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  capturedEmails,
  DEFAULT_EMAIL_DAILY_LIMIT,
  EmailCapReached,
  emailAlerts,
  emailDailyLimit,
  sendEmail,
  type EmailKind,
  type EmailMessage,
} from "../worker/lib/email.ts";
import { api, PASSWORD, register, TERMS } from "./helpers.ts";

const logged: string[] = [];

beforeAll(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("outbound fetch is not allowed in email cap tests");
  });
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : String(a))).join(" "));
    });
  }
});

afterAll(() => {
  vi.restoreAllMocks();
});

beforeEach(async () => {
  capturedEmails().length = 0;
  await env.DB.prepare("DELETE FROM email_send_counts").run();
});

/** Runs `fn` with some env values replaced. */
async function withEnv<T>(values: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const e = env as unknown as Record<string, string | undefined>;
  const saved = Object.fromEntries(Object.keys(values).map((k) => [k, e[k]]));
  Object.assign(e, values);
  try {
    return await fn();
  } finally {
    Object.assign(e, saved);
  }
}

const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

async function countFor(day: string, kind: EmailKind = "reset"): Promise<{ count: number; cap_reported: number } | null> {
  return env.DB.prepare("SELECT count, cap_reported FROM email_send_counts WHERE day = ? AND kind = ?")
    .bind(day, kind)
    .first<{ count: number; cap_reported: number }>();
}

async function setCount(day: string, kind: EmailKind, count: number): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO email_send_counts (day, kind, count) VALUES (?1, ?2, ?3)
     ON CONFLICT(day, kind) DO UPDATE SET count = ?3`,
  )
    .bind(day, kind, count)
    .run();
}

/** Moves today's rows to yesterday (a UTC day rollover). */
async function rollover(): Promise<void> {
  await env.DB.prepare("DELETE FROM email_send_counts WHERE day = ?").bind(daysAgo(1)).run();
  await env.DB.prepare("UPDATE email_send_counts SET day = ? WHERE day = ?").bind(daysAgo(1), today()).run();
}

const msg = (to: string): EmailMessage => ({ to, subject: "A test subject line", text: "Hello from the cap tests." });

async function trySend(m: EmailMessage, kind: EmailKind = "reset"): Promise<"sent" | "capped"> {
  try {
    await sendEmail(env, m, kind);
    return "sent";
  } catch (e) {
    if (e instanceof EmailCapReached) return "capped";
    throw e;
  }
}

/** Lets background work (ctx.waitUntil) finish. */
const settle = () => new Promise((r) => setTimeout(r, 150));

async function tokenCount(userId: string, purpose: EmailKind): Promise<number> {
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM email_tokens WHERE user_id = ? AND purpose = ?")
    .bind(userId, purpose)
    .first<{ n: number }>();
  return r!.n;
}

describe("EMAIL_DAILY_LIMIT", () => {
  it("defaults to 250 when unset or invalid; 0 is allowed", () => {
    const at = (v: string | undefined) => emailDailyLimit({ ...env, EMAIL_DAILY_LIMIT: v } as typeof env);
    expect(DEFAULT_EMAIL_DAILY_LIMIT).toBe(250);
    for (const v of [undefined, "", "  ", "abc", "-5", "1.5", "1e3", "9999999999"]) expect(at(v), String(v)).toBe(250);
    expect(at("0")).toBe(0);
    expect(at(" 40 ")).toBe(40);
  });
});

describe("the cap", () => {
  it("counts each send and refuses past the limit", async () => {
    await withEnv({ EMAIL_DAILY_LIMIT: "3" }, async () => {
      const results = [];
      for (let i = 0; i < 5; i++) results.push(await trySend(msg(`count-${i}@example.test`)));
      expect(results).toEqual(["sent", "sent", "sent", "capped", "capped"]);
      expect(capturedEmails()).toHaveLength(3);
      expect((await countFor(today()))!.count).toBe(3);
    });
  });

  it("each kind has its own budget: verify emails filling theirs do not stop a reset", async () => {
    await withEnv({ EMAIL_DAILY_LIMIT: "2" }, async () => {
      const verify = [];
      for (let i = 0; i < 4; i++) verify.push(await trySend(msg(`signup-${i}@example.test`), "verify"));
      expect(verify).toEqual(["sent", "sent", "capped", "capped"]);
      expect(await trySend(msg("reset-still@example.test"), "reset")).toBe("sent");
      expect((await countFor(today(), "verify"))!.count).toBe(2);
      expect((await countFor(today(), "reset"))!.count).toBe(1);
    });
  });

  it("parallel sends never go past the limit", async () => {
    await withEnv({ EMAIL_DAILY_LIMIT: "7" }, async () => {
      const results = await Promise.all(Array.from({ length: 30 }, (_, i) => trySend(msg(`race-${i}@example.test`))));
      expect(results.filter((r) => r === "sent")).toHaveLength(7);
      expect(results.filter((r) => r === "capped")).toHaveLength(23);
      expect(capturedEmails()).toHaveLength(7);
      expect((await countFor(today()))!.count).toBe(7);
    });
  });

  it("a new UTC day starts from zero; rows older than 40 days are pruned", async () => {
    await withEnv({ EMAIL_DAILY_LIMIT: "2" }, async () => {
      await setCount(daysAgo(1), "reset", 2);
      await setCount(daysAgo(41), "reset", 9);
      await setCount(daysAgo(39), "reset", 9);
      // Yesterday's full count does not block today.
      expect(await trySend(msg("day-1@example.test"))).toBe("sent");
      expect(await trySend(msg("day-2@example.test"))).toBe("sent");
      expect(await trySend(msg("day-3@example.test"))).toBe("capped");
      await rollover();
      expect(await trySend(msg("day-4@example.test"))).toBe("sent");
      expect((await countFor(today()))!.count).toBe(1);
      expect(await countFor(daysAgo(41))).toBeNull();
      expect((await countFor(daysAgo(39)))!.count).toBe(9);
    });
  });

  it("0 stops all email", async () => {
    await withEnv({ EMAIL_DAILY_LIMIT: "0" }, async () => {
      expect(await trySend(msg("zero@example.test"), "reset")).toBe("capped");
      expect(await trySend(msg("zero@example.test"), "verify")).toBe("capped");
      expect(capturedEmails()).toEqual([]);
    });
  });

  it("nothing is counted while sending is off (no provider)", async () => {
    await withEnv({ EMAIL_DAILY_LIMIT: "1", EMAIL_PROVIDER: undefined }, async () => {
      for (let i = 0; i < 3; i++) expect(await trySend(msg(`off-${i}@example.test`))).toBe("sent");
      expect(await countFor(today())).toBeNull();
    });
  });

  it("reports to Sentry once a day per kind; logs carry no address and no content", async () => {
    const alert = vi.spyOn(emailAlerts, "capReached").mockImplementation(() => {});
    try {
      await withEnv({ EMAIL_DAILY_LIMIT: "1" }, async () => {
        const start = logged.length;
        expect(await trySend(msg("alert-ok@example.test"))).toBe("sent");
        expect(alert).not.toHaveBeenCalled();
        const capped = await Promise.all(
          Array.from({ length: 5 }, (_, i) => trySend(msg(`alert-secret-${i}@example.test`))),
        );
        expect(capped.every((r) => r === "capped")).toBe(true);
        expect(alert).toHaveBeenCalledTimes(1);
        expect(alert).toHaveBeenLastCalledWith("reset");
        expect((await countFor(today()))!.cap_reported).toBe(1);
        // The other kind reports on its own.
        await setCount(today(), "verify", 1);
        expect(await trySend(msg("alert-secret-v1@example.test"), "verify")).toBe("capped");
        expect(await trySend(msg("alert-secret-v2@example.test"), "verify")).toBe("capped");
        expect(alert).toHaveBeenCalledTimes(2);
        expect(alert).toHaveBeenLastCalledWith("verify");
        const lines = logged.slice(start).join("\n");
        expect(lines).toMatch(/daily limit/);
        expect(lines).not.toMatch(/alert-secret/);
        expect(lines).not.toContain("A test subject line");
        expect(lines).not.toContain("Hello from the cap tests");
        // The next day reports again.
        await rollover();
        await setCount(today(), "reset", 1);
        expect(await trySend(msg("alert-next@example.test"))).toBe("capped");
        expect(alert).toHaveBeenCalledTimes(3);
      });
    } finally {
      alert.mockRestore();
    }
  });
});

describe("the routes at the cap", () => {
  it("a reset request answers the same 200 and sends nothing", async () => {
    const s = await register("cap-reset@example.test");
    await withEnv({ EMAIL_DAILY_LIMIT: "5" }, async () => {
      await setCount(today(), "reset", 5);
      capturedEmails().length = 0;
      const start = logged.length;
      const known = await api("/api/auth/password-reset/request", { method: "POST", body: { email: s.email } });
      const unknown = await api("/api/auth/password-reset/request", { method: "POST", body: { email: "cap-nobody@example.test" } });
      expect(known.status).toBe(200);
      expect(known.text).toBe(unknown.text);
      await settle();
      expect(capturedEmails()).toEqual([]);
      expect((await countFor(today()))!.count).toBe(5);
      const lines = logged.slice(start).join("\n");
      expect(lines).toMatch(/daily limit/);
      expect(lines).not.toContain(s.email);
      expect(lines).not.toMatch(/\/reset#/);
    });
  });

  it("refused resets leave no link and use none of the login's own limits", async () => {
    const s = await register("cap-reset-many@example.test");
    await withEnv({ EMAIL_DAILY_LIMIT: "3" }, async () => {
      await setCount(today(), "reset", 3);
      capturedEmails().length = 0;
      // Five requests while the cap is full: more than the per-login DAILY_CAP, all
      // within the one-minute cooldown.
      for (let i = 0; i < 5; i++) {
        const r = await api("/api/auth/password-reset/request", { method: "POST", body: { email: s.email } });
        expect(r.status).toBe(200);
        await settle();
      }
      expect(capturedEmails()).toEqual([]);
      expect(await tokenCount(s.id, "reset")).toBe(0);
    });
    // The cap frees up (a higher limit): the next request sends a link at once.
    await withEnv({ EMAIL_DAILY_LIMIT: "4" }, async () => {
      const r = await api("/api/auth/password-reset/request", { method: "POST", body: { email: s.email } });
      expect(r.status).toBe(200);
      await settle();
      expect(capturedEmails().filter((m) => m.to === s.email)).toHaveLength(1);
      expect(await tokenCount(s.id, "reset")).toBe(1);
    });
  });

  it("a sign-up stopped by the cap keeps no verify link; a resend later works at once", async () => {
    await withEnv({ EMAIL_DAILY_LIMIT: "1" }, async () => {
      await setCount(today(), "verify", 1);
      const r = await api("/api/auth/register", {
        method: "POST",
        body: { email: "cap-signup@example.test", password: PASSWORD, terms_version: TERMS },
      });
      expect(r.status, r.text).toBe(201);
      await settle();
      const id: string = r.body.user.id;
      expect(capturedEmails()).toEqual([]);
      expect(await tokenCount(id, "verify")).toBe(0);
      // A day later: no cooldown from the refused one.
      await rollover();
      const again = await api("/api/account/verify-email/resend", {
        method: "POST",
        as: { id, email: "cap-signup@example.test", cookie: r.headers.get("set-cookie")!.split(";")[0] },
      });
      expect(again.status, again.text).toBe(200);
      expect(capturedEmails().filter((m) => m.to === "cap-signup@example.test")).toHaveLength(1);
    });
  });

  it("a verification resend answers 503 (as a provider failure) and keeps no link", async () => {
    const s = await register("cap-resend@example.test", { verified: false });
    // Past the per-login cooldown from the registration email.
    await env.DB.prepare("UPDATE email_tokens SET created_at = ? WHERE user_id = ?")
      .bind(new Date(Date.now() - 2 * 60 * 1000).toISOString(), s.id)
      .run();
    const before = await tokenCount(s.id, "verify");
    await withEnv({ EMAIL_DAILY_LIMIT: "1" }, async () => {
      await setCount(today(), "verify", 1);
      capturedEmails().length = 0;
      const r = await api("/api/account/verify-email/resend", { method: "POST", as: s });
      expect(r.status).toBe(503);
      expect(capturedEmails()).toEqual([]);
      expect(await tokenCount(s.id, "verify")).toBe(before);
    });
  });
});

describe("provider failures", () => {
  /** A real provider whose every send is answered 400 (an address it refuses, an outage). */
  const FAILING = {
    EMAIL_PROVIDER: "scaleway",
    EMAIL_API_KEY: "k",
    EMAIL_PROJECT_ID: "p",
    EMAIL_FROM: "Naykit <no-reply@naykit.test>",
    APP_HOST: "app.naykit.test",
    EMAIL_DAILY_LIMIT: "100",
  };
  const fetchSpy = () => vi.mocked(globalThis.fetch);
  const refuseAll = () =>
    fetchSpy().mockImplementation(async () => new Response(JSON.stringify({ message: "refused" }), { status: 400 }));
  const blockAll = () =>
    fetchSpy().mockImplementation(async () => {
      throw new Error("outbound fetch is not allowed in email cap tests");
    });

  /** Moves the login's links of the last minute two minutes back: past the cooldown, inside the day. */
  async function pastCooldown(userId: string): Promise<void> {
    const twoMinutesAgo = new Date(Date.now() - 2 * 60 * 1000).toISOString();
    await env.DB.prepare("UPDATE email_tokens SET created_at = ?1 WHERE user_id = ?2 AND created_at > ?1")
      .bind(twoMinutesAgo, userId)
      .run();
  }

  async function liveTokens(userId: string, purpose: EmailKind): Promise<number> {
    const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM email_tokens WHERE user_id = ? AND purpose = ? AND expires_at > ?")
      .bind(userId, purpose, new Date().toISOString())
      .first<{ n: number }>();
    return r!.n;
  }

  const requestReset = (email: string) => api("/api/auth/password-reset/request", { method: "POST", body: { email } });

  it("a failed send leaves an expired link that still counts toward the cooldown", async () => {
    const s = await register("fail-cooldown@example.test");
    refuseAll();
    try {
      await withEnv(FAILING, async () => {
        const calls = fetchSpy().mock.calls.length;
        expect((await requestReset(s.email)).status).toBe(200);
        await settle();
        expect(fetchSpy().mock.calls.length).toBe(calls + 1);
        expect(await tokenCount(s.id, "reset")).toBe(1);
        expect(await liveTokens(s.id, "reset")).toBe(0);
        // Within the minute: blocked by the cooldown, nothing goes to the provider.
        expect((await requestReset(s.email)).status).toBe(200);
        await settle();
        expect(fetchSpy().mock.calls.length).toBe(calls + 1);
        expect(await tokenCount(s.id, "reset")).toBe(1);
        expect((await countFor(today(), "reset"))!.count).toBe(1);
      });
    } finally {
      blockAll();
    }
  });

  it("six failing requests across the day take at most 5 slots for the login", async () => {
    const s = await register("fail-daily@example.test");
    refuseAll();
    try {
      await withEnv(FAILING, async () => {
        const calls = fetchSpy().mock.calls.length;
        for (let i = 0; i < 6; i++) {
          await pastCooldown(s.id);
          expect((await requestReset(s.email)).status).toBe(200);
          await settle();
        }
        expect(fetchSpy().mock.calls.length - calls).toBe(5);
        expect((await countFor(today(), "reset"))!.count).toBe(5);
        expect(await tokenCount(s.id, "reset")).toBe(5);
        expect(await liveTokens(s.id, "reset")).toBe(0);
      });
    } finally {
      blockAll();
    }
  });

  it("a failed resend answers 503 and keeps an expired link (cooldown applies)", async () => {
    const s = await register("fail-resend@example.test", { verified: false });
    await pastCooldown(s.id);
    refuseAll();
    try {
      await withEnv(FAILING, async () => {
        const before = await tokenCount(s.id, "verify");
        expect((await api("/api/account/verify-email/resend", { method: "POST", as: s })).status).toBe(503);
        expect(await tokenCount(s.id, "verify")).toBe(before + 1);
        expect(await liveTokens(s.id, "verify")).toBe(before);
        // The failed one counts: within the minute, no new attempt.
        expect((await api("/api/account/verify-email/resend", { method: "POST", as: s })).status).toBe(429);
      });
    } finally {
      blockAll();
    }
  });

  it("a capped resend leaves no link", async () => {
    const s = await register("capped-resend@example.test", { verified: false });
    await pastCooldown(s.id);
    await withEnv({ ...FAILING, EMAIL_DAILY_LIMIT: "1" }, async () => {
      await setCount(today(), "verify", 1);
      const before = await tokenCount(s.id, "verify");
      const calls = fetchSpy().mock.calls.length;
      expect((await api("/api/account/verify-email/resend", { method: "POST", as: s })).status).toBe(503);
      expect(fetchSpy().mock.calls.length).toBe(calls);
      expect(await tokenCount(s.id, "verify")).toBe(before);
    });
  });
});
