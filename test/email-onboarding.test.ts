// Getting-started emails, package 2 (worker/lib/onboarding.ts): the welcome after the
// address is confirmed and the one follow-up, their flags, the opt-out, who gets them.
// Emails go to the "test" provider's capture (vitest.config.ts). ONBOARDING_EMAILS is
// switched on for this file only (production leaves it unset; register item 29).
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { capturedEmails, type EmailMessage } from "../worker/lib/email.ts";
import {
  FOLLOW_UP_SUBJECT,
  runOnboardingEmails,
  sendWelcomeIfDue,
  WELCOME_MAX_LOGIN_AGE_DAYS,
  WELCOME_SUBJECT,
} from "../worker/lib/onboarding.ts";
import { textToHtml, unsubscribe, unsubscribeToken } from "../worker/lib/notifications.ts";
import { NOTIFY_CRON, runScheduled } from "../worker/scheduled.ts";
import { addMember, api, createApiKey, ok, PASSWORD, register as registerPlain, waitForEmail, type Session } from "./helpers.ts";

/** Sign-up with the getting-started opt-in ticked (the emails are opt-in). */
const register = (email: string, opts: Parameters<typeof registerPlain>[1] = {}) => registerPlain(email, { tips: true, ...opts });

const DAY = 24 * 60 * 60 * 1000;
const mutable = env as { ONBOARDING_EMAILS?: string; EMAIL_FLOWS?: string; EMAIL_DAILY_LIMIT?: string };

const logged: string[] = [];
const allEmails: EmailMessage[] = [];

beforeAll(() => {
  mutable.ONBOARDING_EMAILS = "1";
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("outbound fetch is not allowed in onboarding tests");
  });
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : String(a))).join(" "));
    });
  }
});

afterAll(() => {
  delete mutable.ONBOARDING_EMAILS;
  vi.restoreAllMocks();
});

beforeEach(() => {
  allEmails.push(...capturedEmails());
  capturedEmails().length = 0;
});

const settle = () => new Promise((r) => setTimeout(r, 120));
/** Getting-started emails to `to` (of one subject when given); other emails are ignored. */
const sentTo = (to: string, subject?: string) =>
  capturedEmails().filter(
    (m) =>
      m.to === to &&
      (subject === undefined ? m.subject === WELCOME_SUBJECT || m.subject === FOLLOW_UP_SUBJECT : m.subject === subject),
  );
const header = (m: EmailMessage, key: string) => m.headers?.find((h) => h.key === key)?.value;

const userRow = (id: string) =>
  env.DB.prepare("SELECT welcome_email_at, getting_started_email_at FROM users WHERE id = ?")
    .bind(id)
    .first<{ welcome_email_at: string | null; getting_started_email_at: string | null }>();

/** Registers an owner and confirms the address with the link from the email, as a person does. */
async function registerAndConfirm(email: string): Promise<Session> {
  const s = await register(email, { verified: false });
  const verify = await waitForEmail((m) => m.to === email && m.subject.startsWith("Confirm"), "verification email");
  const token = /\/verify#([A-Za-z0-9_-]+)/.exec(verify.text)![1];
  const r = await api("/api/auth/verify-email", { method: "POST", body: { token } });
  expect(r.status, r.text).toBe(200);
  return s;
}

/** Runs the cron with the clock moved forward. */
const runAt = (ms: number) => runOnboardingEmails(env, ms);

/** Pretends the welcome went out `days` ago. */
const welcomedDaysAgo = (id: string, days: number) =>
  env.DB.prepare("UPDATE users SET welcome_email_at = ? WHERE id = ?").bind(new Date(Date.now() - days * DAY).toISOString(), id).run();

// ---------------------------------------------------------------------------------

describe("welcome email", () => {
  it("goes out once, right after the address is confirmed, with the three first steps", async () => {
    const s = await registerAndConfirm("welcome-once@example.test");
    const m = await waitForEmail((e) => e.to === s.email && e.subject === WELCOME_SUBJECT, "welcome");
    expect(m.text).toContain("Your email address is confirmed. Welcome to Naykit!");
    expect(m.text).toContain("+ Add task");
    expect(m.text).toContain("play button");
    expect(m.text).toContain("Settings > Integrations");
    expect(m.text).toMatch(/Open Naykit: https?:\/\//);
    // A switchable email: one-click opt-out in the text and the RFC 8058 headers.
    expect(m.text).toMatch(/\/unsubscribe#tips\./);
    expect(header(m, "List-Unsubscribe")).toMatch(/^<https?:\/\/[^>]+\/api\/email\/unsubscribe\?t=tips\.[^>]+>$/);
    expect(header(m, "List-Unsubscribe-Post")).toBe("List-Unsubscribe=One-Click");
    // Simple HTML, the same text: no images, no remote content, no tracking.
    expect(m.html).toContain("Welcome to Naykit!");
    expect(m.html).not.toMatch(/<img|<script|<link|url\(|<style/i);
    expect((await userRow(s.id))?.welcome_email_at).toBeTruthy();

    // Not again: the same login confirmed again, the cron backstop, a direct call.
    capturedEmails().length = 0;
    await sendWelcomeIfDue(env, s.id);
    await runAt(Date.now());
    await runScheduled(NOTIFY_CRON, env);
    await settle();
    expect(sentTo(s.email, WELCOME_SUBJECT)).toHaveLength(0);
  });

  it("goes out from the hourly cron when the confirmation path did not send it", async () => {
    // register() marks the address confirmed in the database, as a path without a hook would.
    const s = await register("welcome-cron@example.test");
    expect((await userRow(s.id))?.welcome_email_at).toBeNull();
    await runScheduled(NOTIFY_CRON, env);
    expect(sentTo(s.email, WELCOME_SUBJECT)).toHaveLength(1);
    await runScheduled(NOTIFY_CRON, env);
    expect(sentTo(s.email, WELCOME_SUBJECT)).toHaveLength(1);
  });

  it("is not sent to an unconfirmed address", async () => {
    const s = await register("welcome-unconfirmed@example.test", { verified: false });
    await sendWelcomeIfDue(env, s.id);
    await runAt(Date.now());
    expect(sentTo(s.email)).toHaveLength(0);
    expect((await userRow(s.id))?.welcome_email_at).toBeNull();
  });

  it("is not sent for a login that confirms long after signing up, or long after confirming", async () => {
    const old = await register("welcome-old-login@example.test");
    await env.DB.prepare("UPDATE users SET created_at = ? WHERE id = ?")
      .bind(new Date(Date.now() - (WELCOME_MAX_LOGIN_AGE_DAYS + 1) * DAY).toISOString(), old.id)
      .run();
    const late = await register("welcome-confirmed-long-ago@example.test");
    await env.DB.prepare("UPDATE users SET email_verified_at = ? WHERE id = ?").bind(new Date(Date.now() - 5 * DAY).toISOString(), late.id).run();
    await sendWelcomeIfDue(env, old.id);
    await sendWelcomeIfDue(env, late.id);
    await runAt(Date.now());
    expect(sentTo(old.email)).toHaveLength(0);
    expect(sentTo(late.email)).toHaveLength(0);
  });

  it("gives the claim back when the daily cap refuses it, and the cron sends it later", async () => {
    const s = await register("welcome-capped@example.test");
    mutable.EMAIL_DAILY_LIMIT = "0";
    try {
      await sendWelcomeIfDue(env, s.id);
    } finally {
      delete mutable.EMAIL_DAILY_LIMIT;
    }
    expect(sentTo(s.email)).toHaveLength(0);
    expect((await userRow(s.id))?.welcome_email_at).toBeNull();
    await runAt(Date.now());
    expect(sentTo(s.email, WELCOME_SUBJECT)).toHaveLength(1);
  });
});

describe("getting-started follow-up", () => {
  it("comes once, three days after the welcome, with only the missing steps", async () => {
    const s = await register("followup-once@example.test");
    await runAt(Date.now());
    expect(sentTo(s.email, WELCOME_SUBJECT)).toHaveLength(1);

    // Not yet after a day.
    await runAt(Date.now() + 1 * DAY);
    expect(sentTo(s.email, FOLLOW_UP_SUBJECT)).toHaveLength(0);

    // The person connected an AI assistant meanwhile: that step is not repeated.
    await createApiKey(s);
    await runAt(Date.now() + 3 * DAY + 60_000);
    const [m] = sentTo(s.email, FOLLOW_UP_SUBJECT);
    expect(m).toBeDefined();
    expect(m.text).toContain("Add your first task");
    expect(m.text).toContain("Track time");
    expect(m.text).not.toContain("Copy setup prompt");
    expect(m.text).toContain("This is the last getting-started email");
    expect(header(m, "List-Unsubscribe")).toMatch(/\?t=tips\./);
    expect((await userRow(s.id))?.getting_started_email_at).toBeTruthy();

    await runAt(Date.now() + 4 * DAY);
    await runAt(Date.now() + 5 * DAY);
    expect(sentTo(s.email, FOLLOW_UP_SUBJECT)).toHaveLength(1);
  });

  it("is not sent to someone who did the basics, nor too late", async () => {
    const busy = await register("followup-busy@example.test");
    await runAt(Date.now());
    const column = await env.DB.prepare("SELECT c.id FROM columns c JOIN boards b ON b.id = c.board_id WHERE b.user_id = ? LIMIT 1")
      .bind(busy.id)
      .first<{ id: string }>();
    const task = await ok("/api/tasks", { method: "POST", as: busy, body: { column_id: column!.id, title: "My own task" } });
    await ok(`/api/tasks/${task.task.id}/time-entries`, {
      method: "POST",
      as: busy,
      body: { started_at: "2026-11-06T09:00:00.000Z", ended_at: "2026-11-06T10:00:00.000Z" },
    });
    await createApiKey(busy);

    const forgotten = await register("followup-too-late@example.test");
    await runAt(Date.now());
    await welcomedDaysAgo(forgotten.id, 11);

    await runAt(Date.now() + 3 * DAY + 60_000);
    expect(sentTo(busy.email, FOLLOW_UP_SUBJECT)).toHaveLength(0);
    expect(sentTo(forgotten.email, FOLLOW_UP_SUBJECT)).toHaveLength(0);
  });

  it("needs a welcome first: logins from before this feature never get one", async () => {
    const s = await register("followup-no-welcome@example.test");
    // Confirmed and created long ago, never welcomed (as every login before migration 0036).
    const old = new Date(Date.now() - 60 * DAY).toISOString();
    await env.DB.prepare("UPDATE users SET created_at = ?, email_verified_at = ? WHERE id = ?").bind(old, old, s.id).run();
    await runAt(Date.now() + 3 * DAY + 60_000);
    await runAt(Date.now());
    expect(sentTo(s.email)).toHaveLength(0);
  });
});

describe("switched off", () => {
  it("nothing while EMAIL_FLOWS is off, even with ONBOARDING_EMAILS on", async () => {
    const s = await register("onb-flows-off@example.test");
    const offEnv = { ...env, EMAIL_FLOWS: "0" } as typeof env;
    await sendWelcomeIfDue(offEnv, s.id);
    expect(await runOnboardingEmails(offEnv, Date.now())).toEqual({ welcome: 0, followUp: 0 });
    await runScheduled(NOTIFY_CRON, offEnv);
    await welcomedDaysAgo(s.id, 4);
    expect(await runOnboardingEmails(offEnv, Date.now())).toEqual({ welcome: 0, followUp: 0 });
    expect(sentTo(s.email)).toHaveLength(0);
    expect((await userRow(s.id))?.getting_started_email_at).toBeNull();
  });

  it("nothing while ONBOARDING_EMAILS is off (as in production), not even on the verify route", async () => {
    delete mutable.ONBOARDING_EMAILS;
    try {
      const s = await registerAndConfirm("onb-flag-off@example.test");
      await settle();
      await runScheduled(NOTIFY_CRON, env);
      await welcomedDaysAgo(s.id, 4);
      await runScheduled(NOTIFY_CRON, env);
      expect(sentTo(s.email, WELCOME_SUBJECT)).toHaveLength(0);
      expect(sentTo(s.email, FOLLOW_UP_SUBJECT)).toHaveLength(0);
    } finally {
      mutable.ONBOARDING_EMAILS = "1";
    }
  });

  it("the Settings switch stops both emails", async () => {
    const s = await register("onb-switch-off@example.test", { verified: false });
    const r = await ok("/api/account/email-prefs", { method: "PATCH", as: s, body: { onboarding_tips: false } });
    expect(r.prefs.onboarding_tips).toBe(false);
    await env.DB.prepare("UPDATE users SET email_verified_at = ? WHERE id = ?").bind(new Date().toISOString(), s.id).run();
    await sendWelcomeIfDue(env, s.id);
    await runAt(Date.now());
    expect(sentTo(s.email)).toHaveLength(0);
    // Even when a welcome had gone out before the switch.
    await welcomedDaysAgo(s.id, 4);
    await runAt(Date.now());
    expect(sentTo(s.email)).toHaveLength(0);
  });

  it("the one-click link in the welcome stops the follow-up", async () => {
    const s = await register("onb-one-click@example.test");
    await runAt(Date.now());
    const [welcome] = sentTo(s.email, WELCOME_SUBJECT);
    const link = /<([^>]+)>/.exec(header(welcome, "List-Unsubscribe")!)![1];
    const res = await api(new URL(link).pathname + new URL(link).search, { method: "POST" });
    expect(res.status, res.text).toBe(200);
    expect(res.body.type).toBe("onboarding_tips");
    expect((await ok("/api/account/email-prefs", { as: s })).prefs).toEqual({
      security_alerts: true,
      timer_running: true,
      timer_hours: 4,
      onboarding_tips: false,
      budget_alerts: true,
    });
    await runAt(Date.now() + 3 * DAY + 60_000);
    expect(sentTo(s.email, FOLLOW_UP_SUBJECT)).toHaveLength(0);
  });

  it("a tips link cannot switch off another type, and a forged one is refused", async () => {
    const s = await register("onb-token@example.test");
    const token = await unsubscribeToken(env, s.id, "onboarding_tips");
    const forged = token.replace(/^tips\./, "sec.");
    expect((await api("/api/email/unsubscribe", { method: "POST", body: { token: forged } })).status).toBe(400);
    expect((await ok("/api/account/email-prefs", { as: s })).prefs.security_alerts).toBe(true);
  });
});

describe("who gets them", () => {
  it("never members or viewers, even confirmed ones", async () => {
    const owner = await register("onb-team-owner@example.test");
    const member = await addMember(owner, "onb-team-member@example.test", "member");
    const viewer = await addMember(owner, "onb-team-viewer@example.test", "viewer");
    const now = new Date().toISOString();
    await env.DB.prepare("UPDATE users SET email_verified_at = ? WHERE id IN (?, ?)").bind(now, member.id, viewer.id).run();
    await sendWelcomeIfDue(env, member.id);
    await sendWelcomeIfDue(env, viewer.id);
    await runAt(Date.now());
    // Pretend a welcome went out anyway: no follow-up for a member either.
    await welcomedDaysAgo(member.id, 4);
    await runAt(Date.now());
    expect(sentTo(member.email)).toHaveLength(0);
    expect(sentTo(viewer.email)).toHaveLength(0);
    expect(sentTo(owner.email, WELCOME_SUBJECT)).toHaveLength(1);
  });

  it("nothing after the account is deleted", async () => {
    const s = await register("onb-deleted@example.test");
    await runAt(Date.now());
    expect(sentTo(s.email, WELCOME_SUBJECT)).toHaveLength(1);
    const r = await api("/api/account/delete", { method: "POST", as: s, body: { password: PASSWORD, confirm: "DELETE" } });
    expect(r.status, r.text).toBe(200);
    capturedEmails().length = 0;
    await runAt(Date.now() + 3 * DAY + 60_000);
    expect(sentTo(s.email, FOLLOW_UP_SUBJECT)).toHaveLength(0);
  });

  it("the dates are in the login's own export", async () => {
    const s = await register("onb-export@example.test");
    await runAt(Date.now());
    const own = await ok("/api/account/export", { as: s });
    expect(own.users[0].welcome_email_at).toBeTruthy();
    expect(own.users[0]).toHaveProperty("getting_started_email_at", null);
  });
});

describe("html", () => {
  it("escapes everything and links only http(s) URLs", () => {
    const html = textToHtml('A <b>"x"</b> & y\nsee https://app.example/settings.\n\n--\n\nnot javascript:alert(1)');
    expect(html).toContain("A &lt;b&gt;&quot;x&quot;&lt;/b&gt; &amp; y");
    expect(html).toContain('<a href="https://app.example/settings">https://app.example/settings</a>.');
    expect(html).toContain("<hr>");
    expect(html).not.toContain('href="javascript');
  });
});

describe("every getting-started email", () => {
  it("promotes nothing and has a fixed subject", () => {
    const all = [...allEmails, ...capturedEmails()].filter((m) => m.subject === WELCOME_SUBJECT || m.subject === FOLLOW_UP_SUBJECT);
    expect(all.length).toBeGreaterThan(3);
    for (const m of all) {
      expect(m.text.toLowerCase()).not.toMatch(/\bpro\b|upgrade|discount|newsletter|price|trial|offer/);
      // One sentence or paragraph per line: a line broken by hand leaves scraps on a phone.
      expect(m.text, m.subject).not.toMatch(/[^.:!?)\n]\n *[a-z]/);
      expect(m.text).toContain("You get this email because");
      expect(m.subject).not.toContain("@");
    }
  });

  it("no address or token reached the logs", () => {
    const joined = logged.join("\n");
    expect(joined).not.toMatch(/[A-Za-z0-9._-]+@example\.test/);
    expect(joined).not.toMatch(/tips\.[A-Za-z0-9-]{8,}\.[A-Za-z0-9_-]{43}/);
  });
});

describe("opt-in at sign-up", () => {
  it("no tick, no getting-started emails: the choice is stored as off", async () => {
    const s = await registerPlain("onb-no-tick@example.test");
    const row = await env.DB.prepare("SELECT onboarding_tips FROM email_prefs WHERE user_id = ?").bind(s.id).first<{ onboarding_tips: number }>();
    expect(row?.onboarding_tips).toBe(0);
    await runScheduled(NOTIFY_CRON, env);
    expect(capturedEmails().some((m) => m.to === s.email && /Welcome to Naykit/.test(m.subject))).toBe(false);
  });

  it("the tick is stored as on; anything but true counts as no", async () => {
    const yes = await register("onb-tick@example.test");
    const odd = await api("/api/auth/register", {
      method: "POST",
      body: { email: "onb-odd@example.test", password: PASSWORD, terms_version: env.TERMS_VERSION, tips: "yes" },
    });
    expect(odd.status).toBe(201);
    const of = async (id: string) =>
      (await env.DB.prepare("SELECT onboarding_tips FROM email_prefs WHERE user_id = ?").bind(id).first<{ onboarding_tips: number }>())?.onboarding_tips;
    expect(await of(yes.id)).toBe(1);
    expect(await of(odd.body.user.id)).toBe(0);
  });

  it("unsubscribing from another email never switches the tips on (no row yet, as after Google sign-up)", async () => {
    const s = await registerPlain("onb-other-unsub@example.test");
    await env.DB.prepare("DELETE FROM email_prefs WHERE user_id = ?").bind(s.id).run();
    await unsubscribe(env, s.id, "timer_running");
    const row = await env.DB.prepare("SELECT onboarding_tips, timer_running FROM email_prefs WHERE user_id = ?")
      .bind(s.id)
      .first<{ onboarding_tips: number; timer_running: number }>();
    expect(row).toEqual({ onboarding_tips: 0, timer_running: 0 });
  });
});
