// The global daily email cap (worker/lib/email.ts claimSendSlot, EMAIL_DAILY_LIMIT).
// The "test" capture provider counts like a real one, so each test sets a small limit.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  capturedEmails,
  DEFAULT_EMAIL_DAILY_LIMIT,
  EmailCapReached,
  emailAlerts,
  emailDailyLimit,
  sendEmail,
  type EmailMessage,
} from "../worker/lib/email.ts";
import { api, register } from "./helpers.ts";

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

async function countFor(day: string): Promise<{ count: number; cap_reported: number } | null> {
  return env.DB.prepare("SELECT count, cap_reported FROM email_send_counts WHERE day = ?")
    .bind(day)
    .first<{ count: number; cap_reported: number }>();
}

async function setCount(day: string, count: number): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO email_send_counts (day, count) VALUES (?1, ?2) ON CONFLICT(day) DO UPDATE SET count = ?2",
  )
    .bind(day, count)
    .run();
}

const msg = (to: string): EmailMessage => ({ to, subject: "A test subject line", text: "Hello from the cap tests." });

async function trySend(m: EmailMessage): Promise<"sent" | "capped"> {
  try {
    await sendEmail(env, m);
    return "sent";
  } catch (e) {
    if (e instanceof EmailCapReached) return "capped";
    throw e;
  }
}

/** Lets background work (ctx.waitUntil) finish. */
const settle = () => new Promise((r) => setTimeout(r, 150));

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
      await setCount(daysAgo(1), 2);
      await setCount(daysAgo(41), 9);
      await setCount(daysAgo(39), 9);
      // Yesterday's full count does not block today.
      expect(await trySend(msg("day-1@example.test"))).toBe("sent");
      expect(await trySend(msg("day-2@example.test"))).toBe("sent");
      expect(await trySend(msg("day-3@example.test"))).toBe("capped");
      // Today becomes yesterday: sending works again.
      await env.DB.prepare("DELETE FROM email_send_counts WHERE day = ?").bind(daysAgo(1)).run();
      await env.DB.prepare("UPDATE email_send_counts SET day = ? WHERE day = ?").bind(daysAgo(1), today()).run();
      expect(await trySend(msg("day-4@example.test"))).toBe("sent");
      expect((await countFor(today()))!.count).toBe(1);
      expect(await countFor(daysAgo(41))).toBeNull();
      expect((await countFor(daysAgo(39)))!.count).toBe(9);
    });
  });

  it("0 stops all email", async () => {
    await withEnv({ EMAIL_DAILY_LIMIT: "0" }, async () => {
      expect(await trySend(msg("zero@example.test"))).toBe("capped");
      expect(capturedEmails()).toEqual([]);
    });
  });

  it("nothing is counted while sending is off (no provider)", async () => {
    await withEnv({ EMAIL_DAILY_LIMIT: "1", EMAIL_PROVIDER: undefined }, async () => {
      for (let i = 0; i < 3; i++) expect(await trySend(msg(`off-${i}@example.test`))).toBe("sent");
      expect(await countFor(today())).toBeNull();
    });
  });

  it("reports to Sentry once a day; logs carry no address and no content", async () => {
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
        expect((await countFor(today()))!.cap_reported).toBe(1);
        const lines = logged.slice(start).join("\n");
        expect(lines).toMatch(/daily limit/);
        expect(lines).not.toMatch(/alert-secret/);
        expect(lines).not.toContain("A test subject line");
        expect(lines).not.toContain("Hello from the cap tests");
        // The next day reports again.
        await env.DB.prepare("UPDATE email_send_counts SET day = ? WHERE day = ?").bind(daysAgo(1), today()).run();
        await setCount(today(), 1);
        expect(await trySend(msg("alert-next@example.test"))).toBe("capped");
        expect(alert).toHaveBeenCalledTimes(2);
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
      await setCount(today(), 5);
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

  it("a verification resend answers 503 (as a provider failure) and keeps no link", async () => {
    const s = await register("cap-resend@example.test", { verified: false });
    // Past the per-login cooldown from the registration email.
    await env.DB.prepare("UPDATE email_tokens SET created_at = ? WHERE user_id = ?")
      .bind(new Date(Date.now() - 2 * 60 * 1000).toISOString(), s.id)
      .run();
    const before = await env.DB.prepare("SELECT COUNT(*) AS n FROM email_tokens WHERE user_id = ?").bind(s.id).first<{ n: number }>();
    await withEnv({ EMAIL_DAILY_LIMIT: "1" }, async () => {
      await setCount(today(), 1);
      capturedEmails().length = 0;
      const r = await api("/api/account/verify-email/resend", { method: "POST", as: s });
      expect(r.status).toBe(503);
      expect(capturedEmails()).toEqual([]);
      const after = await env.DB.prepare("SELECT COUNT(*) AS n FROM email_tokens WHERE user_id = ?").bind(s.id).first<{ n: number }>();
      expect(after!.n).toBe(before!.n);
    });
  });
});
