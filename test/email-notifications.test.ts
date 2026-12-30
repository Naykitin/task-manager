// Service emails, package 1 (worker/lib/notifications.ts, routes/emailPrefs.ts):
// preferences, the always-sent emails, the switchable ones, the hourly timer job and
// one-click unsubscribe. Emails go to the "test" provider's capture (vitest.config.ts).
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { capturedEmails, type EmailMessage } from "../worker/lib/email.ts";
import {
  addressHash,
  deviceHash,
  notifyPasswordChanged,
  safePersonName,
  recordSignIn,
  runTimerReminders,
  unsubscribeToken,
} from "../worker/lib/notifications.ts";
import { NOTIFY_CRON, runScheduled } from "../worker/scheduled.ts";
import { addMember, api, BASE, createApiKey, ok, PASSWORD, register, type Session } from "./helpers.ts";

const UA_CHROME_WIN = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const UA_CHROME_WIN_NEWER = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36";
const UA_SAFARI_MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15";
const UA_FIREFOX_LINUX = "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0";

const ALWAYS_SUBJECTS = new Set([
  "Your Naykit password was changed",
  "Your Naykit account was deleted",
  "Your access to a Naykit account has ended",
  "Your Naykit login was deleted",
  "You were added to a Naykit account",
  "Your role in a Naykit account changed",
  "You were removed from a Naykit account",
]);
const SWITCHABLE_SUBJECTS = new Set([
  "New sign-in to your Naykit account",
  "An AI app was connected to your Naykit account",
  "A new API key was created for your Naykit account",
  "Your Naykit timer is still running",
]);

/** Every console line the Worker writes during this file (no address may appear). */
const logged: string[] = [];
/** Every email captured in this file, to check the headers rule across all of them. */
const allEmails: EmailMessage[] = [];

beforeAll(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("outbound fetch is not allowed in notification tests");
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

beforeEach(() => {
  allEmails.push(...capturedEmails());
  capturedEmails().length = 0;
});

const settle = () => new Promise((r) => setTimeout(r, 120));

async function waitFor(to: string, subject: string): Promise<EmailMessage> {
  for (let i = 0; i < 150; i++) {
    const m = capturedEmails().find((e) => e.to === to && e.subject === subject);
    if (m) return m;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for "${subject}"`);
}

const sentTo = (to: string, subject?: string) =>
  capturedEmails().filter((m) => m.to === to && (subject === undefined || m.subject === subject));

const header = (m: EmailMessage, key: string) => m.headers?.find((h) => h.key === key)?.value;

let ipSeq = 0;
/** Signs in like the browser, with a chosen User-Agent. */
async function signIn(email: string, ua?: string): Promise<Session> {
  ipSeq += 1;
  const headers: Record<string, string> = {
    Origin: BASE,
    "content-type": "application/json",
    "cf-connecting-ip": `10.88.${(ipSeq >> 8) & 255}.${ipSeq & 255}`,
  };
  if (ua) headers["user-agent"] = ua;
  const res = await exports.default.fetch(
    new Request(`${BASE}/api/auth/login`, { method: "POST", headers, body: JSON.stringify({ email, password: PASSWORD }) }),
  );
  const body = (await res.json()) as { user: { id: string } };
  expect(res.status).toBe(200);
  return { id: body.user.id, email, cookie: res.headers.get("set-cookie")!.split(";")[0] };
}

/** A raw POST to the one-click endpoint, as a mail provider sends it. */
async function oneClick(query: string, opts: { origin?: string; body?: string; contentType?: string; cookie?: string } = {}) {
  ipSeq += 1;
  const headers: Record<string, string> = {
    "content-type": opts.contentType ?? "application/x-www-form-urlencoded",
    "cf-connecting-ip": `10.89.${(ipSeq >> 8) & 255}.${ipSeq & 255}`,
  };
  if (opts.origin) headers.Origin = opts.origin;
  if (opts.cookie) headers.cookie = opts.cookie;
  const res = await exports.default.fetch(
    new Request(`${BASE}/api/email/unsubscribe${query}`, {
      method: "POST",
      headers,
      body: opts.body ?? "List-Unsubscribe=One-Click",
      redirect: "manual",
    }),
  );
  return { status: res.status, text: await res.text(), headers: res.headers };
}

/** Marks the login's address confirmed (a member proves it with a verify link or a reset). */
const verify = (id: string) =>
  env.DB.prepare("UPDATE users SET email_verified_at = ? WHERE id = ?").bind(new Date().toISOString(), id).run();

const prefsOf = async (s: Session) => (await ok("/api/account/email-prefs", { as: s })).prefs;

const hoursAgo = (h: number, from = Date.now()) => new Date(from - h * 3_600_000).toISOString();

// ---------------------------------------------------------------------------------

describe("email preferences", () => {
  it("default to security alerts and timer reminders on at 4 hours", async () => {
    const s = await register("prefs-default@example.test");
    expect(await prefsOf(s)).toEqual({ security_alerts: true, timer_running: true, timer_hours: 4, onboarding_tips: false, budget_alerts: true });
  });

  it("validate every field and refuse unknown ones", async () => {
    const s = await register("prefs-valid@example.test");
    const bad: unknown[] = [
      {},
      { security_alerts: "yes" },
      { timer_running: 1 },
      { timer_hours: 0 },
      { timer_hours: 13 },
      { timer_hours: 2.5 },
      { timer_hours: "3" },
      { timer_hours: null },
      { onboarding_tips: "no" },
      { weekly: true },
      [],
    ];
    for (const body of bad) {
      const r = await api("/api/account/email-prefs", { method: "PATCH", as: s, body });
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    expect(await prefsOf(s)).toEqual({ security_alerts: true, timer_running: true, timer_hours: 4, onboarding_tips: false, budget_alerts: true });
    const r = await ok("/api/account/email-prefs", { method: "PATCH", as: s, body: { timer_hours: 12, security_alerts: false } });
    expect(r.prefs).toEqual({ security_alerts: false, timer_running: true, timer_hours: 12, onboarding_tips: false, budget_alerts: true });
    expect(await prefsOf(s)).toEqual(r.prefs);
  });

  it("belong to each login: an owner's change is not a member's, and a viewer has its own", async () => {
    const owner = await register("prefs-owner@example.test");
    const member = await addMember(owner, "prefs-member@example.test", "member");
    const viewer = await addMember(owner, "prefs-viewer@example.test", "viewer");
    await ok("/api/account/email-prefs", { method: "PATCH", as: owner, body: { security_alerts: false } });
    await ok("/api/account/email-prefs", { method: "PATCH", as: viewer, body: { timer_running: false } });
    expect((await prefsOf(owner)).security_alerts).toBe(false);
    expect(await prefsOf(member)).toEqual({ security_alerts: true, timer_running: true, timer_hours: 4, onboarding_tips: false, budget_alerts: true });
    expect(await prefsOf(viewer)).toEqual({ security_alerts: true, timer_running: false, timer_hours: 4, onboarding_tips: false, budget_alerts: true });
  });

  it("need a session", async () => {
    expect((await api("/api/account/email-prefs")).status).toBe(401);
    expect((await api("/api/account/email-prefs", { method: "PATCH", body: { timer_hours: 4, onboarding_tips: true } })).status).toBe(401);
  });

  it("are in the login's own export", async () => {
    const owner = await register("prefs-export@example.test");
    const member = await addMember(owner, "prefs-export-m@example.test", "member");
    await ok("/api/account/email-prefs", { method: "PATCH", as: member, body: { timer_hours: 7 } });
    const own = await ok("/api/account/export", { as: member });
    expect(own.email_prefs).toEqual([expect.objectContaining({ timer_hours: 7, security_alerts: 1 })]);
    expect(own.login_devices.length).toBeGreaterThan(0);
    expect(Object.keys(own.login_devices[0]).sort()).toEqual(["device_hash", "first_seen_at", "last_seen_at"]);
    // The owner's account export holds the owner's own prefs only.
    await ok("/api/account/email-prefs", { method: "PATCH", as: owner, body: { timer_hours: 2 } });
    const all = await ok("/api/account/export", { as: owner });
    expect(all.email_prefs).toEqual([expect.objectContaining({ timer_hours: 2 })]);
  });
});

describe("always-sent emails", () => {
  it("password changed: to the login, with no unsubscribe", async () => {
    const s = await register("pw-changed@example.test");
    await ok("/api/account/email-prefs", { method: "PATCH", as: s, body: { security_alerts: false } });
    const r = await api("/api/account/password", {
      method: "POST",
      as: s,
      body: { current_password: PASSWORD, new_password: "another long passphrase 7" },
    });
    expect(r.status, r.text).toBe(200);
    const m = await waitFor(s.email, "Your Naykit password was changed");
    expect(m.headers).toBeUndefined();
    expect(m.text).toContain("This email is always sent");
    expect(m.text).toMatch(/Privacy: https?:\/\/[^\s]+\/legal\/privacy/);
    expect(m.text).not.toContain("/unsubscribe");
    expect(m.text).not.toContain("another long passphrase");
  });

  it("password changed after a reset link", async () => {
    const s = await register("pw-reset@example.test");
    await api("/api/auth/password-reset/request", { method: "POST", body: { email: s.email } });
    const reset = await waitFor(s.email, "Reset your Naykit password");
    const token = /\/reset#([A-Za-z0-9_-]+)/.exec(reset.text)![1];
    const r = await api("/api/auth/password-reset/confirm", { method: "POST", body: { token, password: "a fresh passphrase 99" } });
    expect(r.status, r.text).toBe(200);
    const m = await waitFor(s.email, "Your Naykit password was changed");
    expect(m.text).toContain("reset link");
  });

  it("member added, role changed, removed: to the member only, never with the password", async () => {
    const owner = await register("team-owner@example.test");
    await ok("/api/account/profile", { method: "PATCH", as: owner, body: { display_name: "Olga" } });
    await ok("/api/account/members", {
      method: "POST",
      as: owner,
      body: { email: "team-member@example.test", password: "initial secret pass 1", role: "viewer", viewer_scope: "all" },
    });
    const added = await waitFor("team-member@example.test", "You were added to a Naykit account");
    expect(added.text).toContain("Olga (team-owner@example.test)");
    expect(added.text).toContain("as a viewer");
    expect(added.text).not.toContain("initial secret pass 1");
    expect(added.headers).toBeUndefined();
    expect(sentTo(owner.email).filter((m) => m.subject !== "Confirm your email for Naykit")).toEqual([]);

    const { members } = await ok("/api/account/members", { as: owner });
    const id = members[0].id as string;
    // A scope change only is not a role change: no email.
    await ok(`/api/account/members/${id}`, { method: "PATCH", as: owner, body: { viewer_scope: "selected", client_ids: [] } });
    await settle();
    expect(sentTo("team-member@example.test", "Your role in a Naykit account changed")).toEqual([]);
    await ok(`/api/account/members/${id}`, { method: "PATCH", as: owner, body: { role: "member" } });
    const changed = await waitFor("team-member@example.test", "Your role in a Naykit account changed");
    expect(changed.text).toContain("from viewer to member");

    await ok(`/api/account/members/${id}`, { method: "DELETE", as: owner });
    const removed = await waitFor("team-member@example.test", "You were removed from a Naykit account");
    expect(removed.text).toContain("team-owner@example.test");
    expect(removed.headers).toBeUndefined();
  });

  it("a member who deletes their own login is told", async () => {
    const owner = await register("self-del-owner@example.test");
    const member = await addMember(owner, "self-del-member@example.test", "member");
    const r = await api("/api/account/delete", { method: "POST", as: member, body: { password: PASSWORD, confirm: "DELETE" } });
    expect(r.status, r.text).toBe(200);
    const m = await waitFor(member.email, "Your Naykit login was deleted");
    expect(m.text).toContain("self-del-owner@example.test");
    expect(sentTo(owner.email, "Your Naykit account was deleted")).toEqual([]);
  });

  it("whole account deleted: the owner and each member, after the data is gone", async () => {
    const owner = await register("acct-del-owner@example.test");
    const member = await addMember(owner, "acct-del-member@example.test", "member");
    const viewer = await addMember(owner, "acct-del-viewer@example.test", "viewer");
    const r = await api("/api/account/delete", { method: "POST", as: owner, body: { password: PASSWORD, confirm: "DELETE" } });
    expect(r.status, r.text).toBe(200);
    const m = await waitFor(owner.email, "Your Naykit account was deleted");
    expect(m.headers).toBeUndefined();
    await waitFor(member.email, "Your access to a Naykit account has ended");
    await waitFor(viewer.email, "Your access to a Naykit account has ended");
    const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE id = ? OR account_id = ?").bind(owner.id, owner.id).first<{ n: number }>();
    expect(left?.n).toBe(0);
  });
});

describe("new sign-in alerts", () => {
  it("never for the first device, once for each new one, not for a newer browser version", async () => {
    const s = await register("device@example.test"); // the sign-up device: no User-Agent
    await signIn(s.email); // the same device
    await settle();
    expect(sentTo(s.email, "New sign-in to your Naykit account")).toEqual([]);

    await signIn(s.email, UA_CHROME_WIN);
    const m = await waitFor(s.email, "New sign-in to your Naykit account");
    expect(m.text).toContain("Chrome on Windows");
    expect(header(m, "List-Unsubscribe")).toMatch(/^<https?:\/\/[^>]+\/api\/email\/unsubscribe\?t=sec\.[^>]+>$/);
    expect(header(m, "List-Unsubscribe-Post")).toBe("List-Unsubscribe=One-Click");
    expect(m.text).toMatch(/\/unsubscribe#sec\./);
    expect(m.text).toContain("/settings/notifications");

    await signIn(s.email, UA_CHROME_WIN_NEWER);
    await signIn(s.email, UA_CHROME_WIN);
    await settle();
    expect(sentTo(s.email, "New sign-in to your Naykit account")).toHaveLength(1);

    await signIn(s.email, UA_SAFARI_MAC);
    await settle();
    const all = sentTo(s.email, "New sign-in to your Naykit account");
    expect(all).toHaveLength(2);
    expect(all[1].text).toContain("Safari on macOS");
  });

  it("at most one alert per device per day", async () => {
    const s = await register("device-cap@example.test");
    await signIn(s.email, UA_FIREFOX_LINUX);
    await waitFor(s.email, "New sign-in to your Naykit account");
    // The device is forgotten (e.g. pruned) and used again the same day.
    await env.DB.prepare("DELETE FROM login_devices WHERE user_id = ? AND device_hash = ?")
      .bind(s.id, await deviceHash(UA_FIREFOX_LINUX))
      .run();
    await signIn(s.email, UA_FIREFOX_LINUX);
    await settle();
    expect(sentTo(s.email, "New sign-in to your Naykit account")).toHaveLength(1);
  });

  it("respects the switch, but still learns the device", async () => {
    const s = await register("device-off@example.test");
    await ok("/api/account/email-prefs", { method: "PATCH", as: s, body: { security_alerts: false } });
    await signIn(s.email, UA_SAFARI_MAC);
    await settle();
    expect(sentTo(s.email, "New sign-in to your Naykit account")).toEqual([]);
    await ok("/api/account/email-prefs", { method: "PATCH", as: s, body: { security_alerts: true } });
    await signIn(s.email, UA_SAFARI_MAC);
    await settle();
    expect(sentTo(s.email, "New sign-in to your Naykit account")).toEqual([]);
  });

  it("a member's first sign-in is not an alert", async () => {
    const owner = await register("device-team@example.test");
    await ok("/api/account/members", {
      method: "POST",
      as: owner,
      body: { email: "device-team-m@example.test", password: PASSWORD, role: "member" },
    });
    const m = await signIn("device-team-m@example.test", UA_CHROME_WIN);
    await settle();
    expect(sentTo("device-team-m@example.test", "New sign-in to your Naykit account")).toEqual([]);
    // An address the owner typed gets no alerts until its owner confirms it.
    await signIn("device-team-m@example.test", UA_SAFARI_MAC);
    await settle();
    expect(sentTo("device-team-m@example.test", "New sign-in to your Naykit account")).toEqual([]);
    await verify(m.id);
    await signIn("device-team-m@example.test", UA_FIREFOX_LINUX);
    await waitFor("device-team-m@example.test", "New sign-in to your Naykit account");
    expect(sentTo(owner.email, "New sign-in to your Naykit account")).toEqual([]);
  });
});

describe("alerts need a confirmed address", () => {
  it("an unconfirmed owner gets no security alert", async () => {
    const s = await register("unverified-alert@example.test", { verified: false });
    await createApiKey(s, ["read"]);
    await signIn(s.email, UA_SAFARI_MAC);
    await settle();
    expect(sentTo(s.email).filter((m) => SWITCHABLE_SUBJECTS.has(m.subject))).toEqual([]);
  });

  it("an unconfirmed member still gets the always-sent emails", async () => {
    const owner = await register("unverified-owner@example.test");
    await ok("/api/account/members", {
      method: "POST",
      as: owner,
      body: { email: "unverified-member@example.test", password: PASSWORD, role: "member" },
    });
    await waitFor("unverified-member@example.test", "You were added to a Naykit account");
  });
});

describe("caps", () => {
  it("creating and deleting a member on one address stops at the per-address cap", async () => {
    const owner = await register("loop-owner@example.test");
    const address = "loop-target@example.test";
    for (let i = 0; i < 4; i++) {
      const r = await ok("/api/account/members", { method: "POST", as: owner, body: { email: address, password: PASSWORD, role: "viewer" } });
      await ok(`/api/account/members/${r.member.id}`, { method: "DELETE", as: owner });
    }
    await settle();
    // 4 x (added + removed) = 8 emails asked for, 5 sent: deleting the login did not reset the count.
    expect(sentTo(address)).toHaveLength(5);
    const row = await env.DB.prepare("SELECT count FROM email_recipient_counts WHERE address_hash = ? AND topic = 'membership'")
      .bind(await addressHash(env, " Loop-Target@Example.test "))
      .first<{ count: number }>();
    expect(row?.count).toBe(5);
  });

  it("a used-up security budget does not stop the always-sent emails", async () => {
    const s = await register("budget-split@example.test");
    const today = new Date().toISOString().slice(0, 10);
    await env.DB.prepare(
      `INSERT INTO email_send_counts (day, kind, count, cap_reported) VALUES (?, 'security', 1000000, 1)
       ON CONFLICT(day, kind) DO UPDATE SET count = 1000000, cap_reported = 1`,
    )
      .bind(today)
      .run();
    try {
      await createApiKey(s, ["read"]);
      const r = await api("/api/account/password", {
        method: "POST",
        as: s,
        body: { current_password: PASSWORD, new_password: "budget split passphrase 1" },
      });
      expect(r.status, r.text).toBe(200);
      await waitFor(s.email, "Your Naykit password was changed");
      expect(sentTo(s.email, "A new API key was created for your Naykit account")).toEqual([]);
    } finally {
      await env.DB.prepare("DELETE FROM email_send_counts WHERE day = ? AND kind = 'security'").bind(today).run();
    }
  });
});

describe("the owner's name in emails", () => {
  it("keeps letters, digits, spaces and . - ' and never a domain shape", () => {
    expect(safePersonName("Verify at evil.example now")).toBe("Verify at evil example now");
    expect(safePersonName("J. O'Brien-Smith")).toBe("J. O'Brien-Smith");
    expect(safePersonName("Smith Ltd.")).toBe("Smith Ltd.");
    expect(safePersonName("https://evil.example/login")).toBe("https evil example login");
    expect(safePersonName("<b>Ann</b>")).toBe("b Ann b");
    expect(safePersonName("...")).toBeNull();
    expect(safePersonName("   ")).toBeNull();
    expect(safePersonName("a".repeat(60))).toHaveLength(40);
  });

  it("is shown cleaned, next to the owner's email", async () => {
    const owner = await register("name-owner@example.test");
    await ok("/api/account/profile", { method: "PATCH", as: owner, body: { display_name: "Verify at evil.example now" } });
    await ok("/api/account/members", {
      method: "POST",
      as: owner,
      body: { email: "name-member@example.test", password: PASSWORD, role: "member" },
    });
    const m = await waitFor("name-member@example.test", "You were added to a Naykit account");
    expect(m.text).toContain("Verify at evil example now (name-owner@example.test) added you");
    expect(m.text).not.toContain("evil.example");
  });
});

describe("new API key and new AI app alerts", () => {
  it("a new API key: the prefix, never the key", async () => {
    const s = await register("apikey-alert@example.test");
    const key = await createApiKey(s, ["read"]);
    const m = await waitFor(s.email, "A new API key was created for your Naykit account");
    expect(m.text).toContain(key.slice(0, 10));
    expect(m.text).not.toContain(key);
    expect(m.text).toContain("It may: read");
    expect(header(m, "List-Unsubscribe-Post")).toBe("List-Unsubscribe=One-Click");
  });

  it("no API key email with security alerts off", async () => {
    const s = await register("apikey-off@example.test");
    await ok("/api/account/email-prefs", { method: "PATCH", as: s, body: { security_alerts: false } });
    await createApiKey(s);
    await settle();
    expect(sentTo(s.email, "A new API key was created for your Naykit account")).toEqual([]);
  });

  it("at most five of one kind a day per login", async () => {
    const s = await register("apikey-flood@example.test");
    for (let i = 0; i < 7; i++) await createApiKey(s, ["read"]);
    await settle();
    expect(sentTo(s.email, "A new API key was created for your Naykit account")).toHaveLength(5);
  });

  const b64u = (buf: ArrayBuffer | Uint8Array) =>
    btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

  async function form(path: string, body: Record<string, string>, cookie?: string) {
    ipSeq += 1;
    const headers: Record<string, string> = {
      Origin: BASE,
      "content-type": "application/x-www-form-urlencoded",
      "cf-connecting-ip": `10.90.${(ipSeq >> 8) & 255}.${ipSeq & 255}`,
    };
    if (cookie) headers.cookie = cookie;
    return exports.default.fetch(new Request(`${BASE}${path}`, { method: "POST", headers, body: new URLSearchParams(body), redirect: "manual" }));
  }

  async function connectApp(me: Session, clientId: string, redirect: string): Promise<number> {
    const verifier = b64u(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = b64u(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    const q = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirect,
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "s",
    });
    const page = await api(`/oauth/authorize?${q}`, { as: me });
    const reqToken = /name="req" value="([^"]+)"/.exec(page.text)![1];
    const approved = await form("/oauth/authorize", { req: reqToken, decision: "approve", scope: "read" }, me.cookie);
    const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
    const tok = await form("/oauth/token", { grant_type: "authorization_code", code, redirect_uri: redirect, client_id: clientId, code_verifier: verifier });
    await tok.text();
    return tok.status;
  }

  it("a new AI app: its (cleaned) name, once while it stays connected", async () => {
    const me = await register("oauth-alert@example.test");
    const redirect = "https://agent.example/cb";
    const reg = await api("/oauth/register", {
      method: "POST",
      body: { client_name: "Helper <b>bot</b> visit evil.example", redirect_uris: [redirect] },
    });
    const clientId = reg.body.client_id as string;
    expect(await connectApp(me, clientId, redirect)).toBe(200);
    const m = await waitFor(me.email, "An AI app was connected to your Naykit account");
    expect(m.text).toContain('calling itself "Helper b bot b visit evil example"');
    expect(m.text).not.toContain("<b>");
    expect(m.text).toContain("It may: read");
    expect(header(m, "List-Unsubscribe")).toContain("t=sec.");

    // Approving the same app again while it is connected is not a new connection.
    expect(await connectApp(me, clientId, redirect)).toBe(200);
    await settle();
    expect(sentTo(me.email, "An AI app was connected to your Naykit account")).toHaveLength(1);
  });
});

describe("timer still running (hourly job)", () => {
  async function runningTimer(s: Session, startedHoursAgo: number, now = Date.now()): Promise<string> {
    const { boards } = await ok("/api/boards", { as: s });
    const detail = await ok(`/api/boards/${boards[0].id}`, { as: s });
    const board = detail.board ?? detail;
    const { task } = await ok("/api/tasks", { method: "POST", as: s, body: { column_id: board.columns[0].id, title: "Timed" } });
    await ok(`/api/tasks/${task.id}/timer/start`, { method: "POST", as: s });
    const row = await env.DB.prepare("SELECT id FROM time_entries WHERE user_id = ? AND ended_at IS NULL").bind(s.id).first<{ id: string }>();
    await env.DB.prepare("UPDATE time_entries SET started_at = ? WHERE id = ?").bind(hoursAgo(startedHoursAgo, now), row!.id).run();
    return row!.id;
  }

  it("emails the person tracking, once per entry, after their threshold", async () => {
    const owner = await register("timer-owner@example.test");
    const member = await addMember(owner, "timer-member@example.test", "member");
    await verify(member.id);
    await ok("/api/account/email-prefs", { method: "PATCH", as: member, body: { timer_hours: 6 } });
    const ownerEntry = await runningTimer(owner, 4.5);
    await runningTimer(member, 4);

    await runScheduled(NOTIFY_CRON, env);
    const m = await waitFor(owner.email, "Your Naykit timer is still running");
    expect(m.text).toContain("more than 4 hours");
    expect(header(m, "List-Unsubscribe")).toContain("t=timer.");
    expect(m.text).toMatch(/\/unsubscribe#timer\./);
    // The member's 6-hour threshold is not reached; nobody gets mail about another's timer.
    expect(sentTo(member.email, "Your Naykit timer is still running")).toEqual([]);
    expect(capturedEmails().filter((e) => e.subject === "Your Naykit timer is still running").map((e) => e.to)).toEqual([owner.email]);

    // Once per entry.
    await runScheduled(NOTIFY_CRON, env);
    expect(sentTo(owner.email, "Your Naykit timer is still running")).toHaveLength(1);
    const marked = await env.DB.prepare("SELECT long_run_notified_at FROM time_entries WHERE id = ?").bind(ownerEntry).first<{ long_run_notified_at: string | null }>();
    expect(marked?.long_run_notified_at).toBeTruthy();

    // Two hours later (a fake clock) the member's threshold is passed.
    expect(await runTimerReminders(env, Date.now() + 2.5 * 3_600_000)).toBe(1);
    expect(sentTo(member.email, "Your Naykit timer is still running")).toHaveLength(1);
  });

  it("respects the switch, the auto-stop limit and an unconfirmed address", async () => {
    const off = await register("timer-off@example.test");
    await ok("/api/account/email-prefs", { method: "PATCH", as: off, body: { timer_running: false } });
    await runningTimer(off, 5);
    const auto = await register("timer-auto@example.test");
    await ok("/api/settings", { method: "PATCH", as: auto, body: { auto_stop_hours: 4 } });
    await runningTimer(auto, 5);
    const unconfirmed = await register("timer-unverified@example.test", { verified: false });
    await runningTimer(unconfirmed, 5);
    await runScheduled(NOTIFY_CRON, env);
    await settle();
    expect(sentTo(unconfirmed.email, "Your Naykit timer is still running")).toEqual([]);
    expect(sentTo(off.email, "Your Naykit timer is still running")).toEqual([]);
    expect(sentTo(auto.email, "Your Naykit timer is still running")).toEqual([]);
  });

  it("does nothing while EMAIL_FLOWS is off (the entry stays unmarked)", async () => {
    const s = await register("timer-flag@example.test");
    const entry = await runningTimer(s, 5);
    const offEnv = { ...env, EMAIL_FLOWS: "0" } as typeof env;
    await runScheduled(NOTIFY_CRON, offEnv);
    expect(await runTimerReminders(offEnv)).toBe(0);
    expect(sentTo(s.email, "Your Naykit timer is still running")).toEqual([]);
    const row = await env.DB.prepare("SELECT long_run_notified_at FROM time_entries WHERE id = ?").bind(entry).first<{ long_run_notified_at: string | null }>();
    expect(row?.long_run_notified_at).toBeNull();
    // An unknown schedule is logged and does nothing.
    await runScheduled("1 2 3 4 5", env);
    expect(sentTo(s.email, "Your Naykit timer is still running")).toEqual([]);
  });
});

describe("one-click unsubscribe", () => {
  async function tokenFromHeader(s: Session): Promise<string> {
    await signIn(s.email, UA_CHROME_WIN);
    await signIn(s.email, UA_SAFARI_MAC);
    const m = await waitFor(s.email, "New sign-in to your Naykit account");
    return /t=([^>]+)>/.exec(header(m, "List-Unsubscribe")!)![1];
  }

  it("works cross-site, without a cookie, idempotently, with a 200 and no redirect", async () => {
    const s = await register("unsub@example.test");
    const token = await tokenFromHeader(s);
    const first = await oneClick(`?t=${token}`, { origin: "https://mail.google.com" });
    expect(first.status, first.text).toBe(200);
    expect(first.headers.get("location")).toBeNull();
    expect(first.headers.get("set-cookie")).toBeNull();
    expect((await prefsOf(s)).security_alerts).toBe(false);
    const again = await oneClick(`?t=${token}`, { origin: "https://mail.yahoo.com" });
    expect(again.status).toBe(200);
    expect(await prefsOf(s)).toEqual({ security_alerts: false, timer_running: true, timer_hours: 4, onboarding_tips: false, budget_alerts: true });
  });

  it("the /unsubscribe page posts the token in the body; GET only redirects to the page", async () => {
    const s = await register("unsub-page@example.test");
    const token = await unsubscribeToken(env, s.id, "timer_running");
    const get = await exports.default.fetch(new Request(`${BASE}/api/email/unsubscribe?t=${token}`, { redirect: "manual" }));
    expect(get.status).toBe(303);
    expect(get.headers.get("location")).toBe(`/unsubscribe#${token}`);
    expect((await prefsOf(s)).timer_running).toBe(true);
    const r = await api("/api/email/unsubscribe", { method: "POST", body: { token } });
    expect(r.status, r.text).toBe(200);
    expect(r.body).toEqual({ ok: true, type: "timer_running" });
    expect(await prefsOf(s)).toEqual({ security_alerts: true, timer_running: false, timer_hours: 4, onboarding_tips: false, budget_alerts: true });
  });

  it("garbage and forged tokens get the same 400 and change nothing", async () => {
    const a = await register("unsub-a@example.test");
    const b = await register("unsub-b@example.test");
    const bToken = await unsubscribeToken(env, b.id, "security_alerts");
    const forged = bToken.replace(b.id, a.id); // A's id with B's signature
    const otherType = bToken.replace(/^sec\./, "timer."); // B's signature for another type
    const answers = await Promise.all(
      ["", "?t=", "?t=garbage", `?t=${forged}`, `?t=${otherType}`, `?t=${"x".repeat(500)}`].map((q) =>
        oneClick(q, { origin: "https://evil.example" }),
      ),
    );
    for (const r of answers) expect(r.status).toBe(400);
    expect(new Set(answers.map((r) => r.text)).size).toBe(1);
    expect(answers[0].text).not.toContain(a.email);
    expect(await prefsOf(a)).toEqual({ security_alerts: true, timer_running: true, timer_hours: 4, onboarding_tips: false, budget_alerts: true });
    expect(await prefsOf(b)).toEqual({ security_alerts: true, timer_running: true, timer_hours: 4, onboarding_tips: false, budget_alerts: true });
    // A signed-in cookie does not turn a bad token into anything.
    const withCookie = await oneClick(`?t=${forged}`, { cookie: a.cookie });
    expect(withCookie.status).toBe(400);
  });

  it("bumping the login's link version ends the links already sent", async () => {
    const s = await register("unsub-version@example.test");
    const old = await unsubscribeToken(env, s.id, "security_alerts");
    await env.DB.prepare(
      `INSERT INTO email_prefs (user_id, unsub_version) VALUES (?, 1)
       ON CONFLICT(user_id) DO UPDATE SET unsub_version = unsub_version + 1`,
    )
      .bind(s.id)
      .run();
    expect((await oneClick(`?t=${old}`, { origin: "https://mail.google.com" })).status).toBe(400);
    expect((await prefsOf(s)).security_alerts).toBe(true);
    const fresh = await unsubscribeToken(env, s.id, "security_alerts");
    expect(fresh).not.toBe(old);
    expect((await oneClick(`?t=${fresh}`, { origin: "https://mail.google.com" })).status).toBe(200);
    expect((await prefsOf(s)).security_alerts).toBe(false);
  });

  it("is limited per token, not only per IP", async () => {
    const s = await register("unsub-limit@example.test");
    const token = await unsubscribeToken(env, s.id, "timer_running");
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await oneClick(`?t=${token}`, { origin: "https://mail.google.com" })).status);
    expect(statuses.slice(0, 10).every((x) => x === 200)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });

  it("one login's token only ever changes that login", async () => {
    const a = await register("unsub-only-a@example.test");
    const b = await register("unsub-only-b@example.test");
    const aToken = await unsubscribeToken(env, a.id, "security_alerts");
    expect((await oneClick(`?t=${aToken}`, { origin: "https://mail.google.com" })).status).toBe(200);
    expect((await prefsOf(a)).security_alerts).toBe(false);
    expect((await prefsOf(b)).security_alerts).toBe(true);
  });

  it("the exemption is only this path and method: other cross-site writes stay blocked", async () => {
    const s = await register("unsub-csrf@example.test");
    const headers = { Origin: "https://evil.example", cookie: s.cookie, "content-type": "application/json" };
    for (const [method, path] of [
      ["PATCH", "/api/account/email-prefs"],
      ["POST", "/api/email/unsubscribe/x"],
      ["PUT", "/api/email/unsubscribe"],
      ["POST", "/api/account/password"],
    ]) {
      const res = await exports.default.fetch(new Request(`${BASE}${path}`, { method, headers, body: "{}" }));
      expect(res.status, `${method} ${path}`).toBe(403);
      await res.text();
    }
  });
});

describe("with EMAIL_FLOWS off", () => {
  it("sends nothing and records no device", async () => {
    const s = await register("flag-off@example.test");
    const offEnv = { ...env, EMAIL_FLOWS: "0" } as typeof env;
    await notifyPasswordChanged(offEnv, s.id, "change");
    await env.DB.prepare("DELETE FROM login_devices WHERE user_id = ?").bind(s.id).run();
    await recordSignIn(offEnv, s.id, UA_CHROME_WIN);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM login_devices WHERE user_id = ?").bind(s.id).first<{ n: number }>();
    expect(n?.n).toBe(0);
    await settle();
    expect(sentTo(s.email).filter((m) => !m.subject.startsWith("Confirm"))).toEqual([]);
  });

  it("the preference routes answer like routes that do not exist", async () => {
    const s = await register("flag-off-routes@example.test");
    const e = env as unknown as Record<string, string>;
    const saved = e.EMAIL_FLOWS;
    e.EMAIL_FLOWS = "0";
    try {
      const r = await api("/api/account/email-prefs", { as: s });
      expect(r.status).toBe(404);
      expect(r.body.error).toBe("Not found");
    } finally {
      e.EMAIL_FLOWS = saved;
    }
  });
});

describe("every email in this file", () => {
  it("has a fixed subject of 10-998 characters without an address, and the headers rule holds", async () => {
    const all = [...allEmails, ...capturedEmails()];
    expect(all.length).toBeGreaterThan(10);
    for (const m of all) {
      expect(m.subject.length).toBeGreaterThanOrEqual(10);
      expect(m.subject.length).toBeLessThanOrEqual(998);
      expect(m.subject).not.toContain("@");
      if (m.subject.startsWith("Reset") || m.subject.startsWith("Confirm")) {
        expect(m.headers, m.subject).toBeUndefined();
        continue; // the link emails of routes/email.ts, older than this package
      }
      if (ALWAYS_SUBJECTS.has(m.subject)) {
        expect(m.headers, m.subject).toBeUndefined();
        expect(m.text).not.toContain("/unsubscribe");
      } else {
        expect(SWITCHABLE_SUBJECTS.has(m.subject), m.subject).toBe(true);
        expect(header(m, "List-Unsubscribe-Post")).toBe("List-Unsubscribe=One-Click");
        expect(header(m, "List-Unsubscribe")).toMatch(/^<https?:\/\/[^>]+\/api\/email\/unsubscribe\?t=[^>]+>$/);
      }
      // One sentence or paragraph per line: a line broken by hand leaves scraps on a phone.
      expect(m.text, m.subject).not.toMatch(/[^.:!?)\n]\n *[a-z]/);
      expect(m.text).toContain("You get this email because");
      expect(m.text.toLowerCase()).not.toMatch(/\bpro\b|upgrade|discount|newsletter/);
    }
  });

  it("no address, password or token reached the logs", () => {
    const joined = logged.join("\n");
    expect(joined).not.toMatch(/[A-Za-z0-9._-]+@example\.test/);
    expect(joined).not.toContain(PASSWORD);
    expect(joined).not.toMatch(/(sec|timer)\.[A-Za-z0-9-]{8,}\.[A-Za-z0-9_-]{43}/);
  });
});

