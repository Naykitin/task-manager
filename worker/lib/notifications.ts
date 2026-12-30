// Service emails, package 1 (EMAIL_FLOWS, lib/flags.ts). Nothing here promotes
// anything: every email is about the account itself, plain text, short, English, with
// a fixed subject (no personal data) and a footer that says why it was sent.
//
// Always sent (no opt-out; kind "service", its own daily budget):
//   password_changed   after a password change or a reset
//   account_deleted    to the owner after the whole account is deleted, to each of its
//                      members, and to a member or viewer who deleted their own login
//   member_added       to a new member/viewer: who added them, their role, where to sign in
//   member_role        to a member/viewer whose role the owner changed
//   member_removed     to a member/viewer the owner removed
//   renewal            to the owner before a yearly plan renews (lib/renewalEmail.ts)
// Switchable per login (email_prefs, Settings > Notifications > Email):
//   security_alerts    new sign-in from a new device, new AI app (OAuth), new API key;
//                      kind "security"; default on
//   timer_running      the timer still runs after the login's threshold (1-12 h,
//                      default 4); hourly cron; kind "notify"; default on
//   onboarding_tips    the getting-started emails of lib/onboarding.ts (package 2)
//   budget_alerts      a budget at 80% or used up, to the account owner only
//                      (lib/budgetAlerts.ts); hourly cron; kind "budget"; default on
// Switchable emails go only to logins whose address is confirmed (email_verified_at):
// an address someone else typed (a squatted sign-up, or a member login the owner
// created: "address given by the owner") gets the always-sent emails about that
// access, but no alerts until its owner proves the mailbox (verify link or reset).
// Each switchable email carries a one-click unsubscribe for its type: a link to the
// /unsubscribe page and the RFC 8058 headers List-Unsubscribe / List-Unsubscribe-Post
// (both point at POST /api/email/unsubscribe, routes/emailPrefs.ts). Always-sent emails
// never carry them.
//
// Caps: the global per-kind daily cap (lib/email.ts) and, per recipient ADDRESS, at
// most RECIPIENT_TOPIC_DAILY_CAP emails of one topic per UTC day
// (email_recipient_counts, keyed by an HMAC of the address, addressHash), so an owner creating
// and deleting member logins on one address, toggling a role, or a script creating
// API keys cannot mailbomb it; deleting a login does not reset the count. A
// new-device alert is at most one per device per day.
//
// Every function here is quiet: it never throws into the request that triggered it,
// and logs only a message (never an address, a name or a token).
import type { Env } from "../env.ts";
import { hosts } from "../hosts.ts";
import {
  activeProvider,
  isHeaderSafeAddress,
  sendEmailQuietly,
  type EmailKind,
  type EmailMessage,
  type SendOutcome,
} from "./email.ts";
import { emailFlowsEnabled } from "./flags.ts";

// ---- Preferences -----------------------------------------------------------------

export type SwitchableType = "security_alerts" | "timer_running" | "onboarding_tips" | "budget_alerts";
export const SWITCHABLE_TYPES: SwitchableType[] = ["security_alerts", "timer_running", "onboarding_tips", "budget_alerts"];

export interface EmailPrefs {
  security_alerts: boolean;
  timer_running: boolean;
  /** Hours a timer runs before the timer_running email, 1-12. */
  timer_hours: number;
  /** The getting-started emails (lib/onboarding.ts): the welcome and one follow-up. */
  onboarding_tips: boolean;
  /** Budget alerts (lib/budgetAlerts.ts): only account owners receive them. */
  budget_alerts: boolean;
}

export const DEFAULT_PREFS: EmailPrefs = {
  security_alerts: true,
  timer_running: true,
  timer_hours: 4,
  onboarding_tips: false,
  budget_alerts: true,
};
export const TIMER_HOURS_MIN = 1;
export const TIMER_HOURS_MAX = 12;

/** What each switchable type is called in an email and on the unsubscribe page. */
const TYPE_LABEL: Record<SwitchableType, string> = {
  security_alerts: "security alerts (new sign-ins, new AI apps, new API keys)",
  timer_running: "timer reminders (a timer still running)",
  onboarding_tips: "getting-started emails (a welcome and one email with tips)",
  budget_alerts: "budget alerts (a budget at 80% or used up)",
};

/** The login's email preferences (the defaults when it never changed them). */
export async function getEmailPrefs(env: Env, userId: string): Promise<EmailPrefs> {
  const row = await env.DB.prepare(
    "SELECT security_alerts, timer_running, timer_hours, onboarding_tips, budget_alerts FROM email_prefs WHERE user_id = ?",
  )
    .bind(userId)
    .first<{ security_alerts: number; timer_running: number; timer_hours: number; onboarding_tips: number; budget_alerts: number }>();
  if (!row) return { ...DEFAULT_PREFS };
  return {
    security_alerts: row.security_alerts === 1,
    timer_running: row.timer_running === 1,
    timer_hours: row.timer_hours,
    onboarding_tips: row.onboarding_tips === 1,
    budget_alerts: row.budget_alerts === 1,
  };
}

/** Writes the whole set (one upsert). */
export async function saveEmailPrefs(env: Env, userId: string, prefs: EmailPrefs): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO email_prefs (user_id, security_alerts, timer_running, timer_hours, onboarding_tips, budget_alerts, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?7, ?6)
     ON CONFLICT(user_id) DO UPDATE SET security_alerts = ?2, timer_running = ?3, timer_hours = ?4, onboarding_tips = ?5,
       budget_alerts = ?7, updated_at = ?6`,
  )
    .bind(
      userId,
      prefs.security_alerts ? 1 : 0,
      prefs.timer_running ? 1 : 0,
      prefs.timer_hours,
      prefs.onboarding_tips ? 1 : 0,
      new Date().toISOString(),
      prefs.budget_alerts ? 1 : 0,
    )
    .run();
}

// ---- Unsubscribe tokens ----------------------------------------------------------
// token = <type code>.<login id>.<HMAC-SHA256(K, "email-unsubscribe-v1|<login>|<type>|<version>")>
// K = HKDF-SHA256(JWT_SECRET, salt "", info "email-unsubscribe-v1"): a key of its own,
// never the session-signing key itself. <version> = email_prefs.unsub_version (0 when
// the login has no row). Nothing else is stored, it never expires (an unsubscribe link
// must work a month later), it can be used any number of times (idempotent) and it can
// only switch that one type off for that one login.
// The token travels in a query string (RFC 8058 needs it in the List-Unsubscribe URL),
// so it can end up in request logs. To end the links of one login without rotating
// JWT_SECRET, bump its version:
//   UPDATE email_prefs SET unsub_version = unsub_version + 1 WHERE user_id = ?
//   (INSERT a row with unsub_version = 1 when it has none)
// Rotating JWT_SECRET ends every link (the Settings switch still works).

const TYPE_CODE: Record<SwitchableType, string> = {
  security_alerts: "sec",
  timer_running: "timer",
  onboarding_tips: "tips",
  budget_alerts: "budget",
};
const CODE_TYPE: Record<string, SwitchableType> = {
  sec: "security_alerts",
  timer: "timer_running",
  tips: "onboarding_tips",
  budget: "budget_alerts",
};
export const UNSUBSCRIBE_TOKEN_RE = /^(sec|timer|tips|budget)\.([A-Za-z0-9-]{1,64})\.([A-Za-z0-9_-]{43})$/;

function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/** An HMAC key of its own for `info`, derived from JWT_SECRET with HKDF-SHA256. */
export async function derivedKey(env: Env, info: string): Promise<CryptoKey> {
  if (!env.JWT_SECRET) throw new Error("JWT_SECRET is not set");
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.JWT_SECRET), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: new TextEncoder().encode(info) },
    base,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
}

const unsubscribeKey = (env: Env) => derivedKey(env, "email-unsubscribe-v1");

/** The login's current link version (0 without a prefs row). */
async function unsubVersion(env: Env, userId: string): Promise<number> {
  const row = await env.DB.prepare("SELECT unsub_version FROM email_prefs WHERE user_id = ?")
    .bind(userId)
    .first<{ unsub_version: number }>();
  return row?.unsub_version ?? 0;
}

const macInput = (userId: string, type: SwitchableType, version: number) =>
  new TextEncoder().encode(`email-unsubscribe-v1|${userId}|${type}|${version}`);

export async function unsubscribeToken(env: Env, userId: string, type: SwitchableType): Promise<string> {
  const mac = await crypto.subtle.sign("HMAC", await unsubscribeKey(env), macInput(userId, type, await unsubVersion(env, userId)));
  return `${TYPE_CODE[type]}.${userId}.${b64url(new Uint8Array(mac))}`;
}

/** The login and type a token stands for, or null when it is malformed or forged. */
export async function readUnsubscribeToken(env: Env, token: string): Promise<{ userId: string; type: SwitchableType } | null> {
  const m = UNSUBSCRIBE_TOKEN_RE.exec(token);
  if (!m) return null;
  const type = CODE_TYPE[m[1]];
  const userId = m[2];
  let mac: Uint8Array;
  try {
    mac = fromB64url(m[3]);
  } catch {
    return null;
  }
  if (mac.length !== 32) return null;
  const ok = await crypto.subtle.verify("HMAC", await unsubscribeKey(env), mac, macInput(userId, type, await unsubVersion(env, userId)));
  return ok ? { userId, type } : null;
}

const PREF_COLUMN: Record<SwitchableType, string> = {
  security_alerts: "security_alerts",
  timer_running: "timer_running",
  onboarding_tips: "onboarding_tips",
  budget_alerts: "budget_alerts",
};

/** Switches one type off for one login (nothing when the login no longer exists). */
export async function unsubscribe(env: Env, userId: string, type: SwitchableType): Promise<void> {
  // The column comes from this fixed map, never from the request.
  const column = PREF_COLUMN[type];
  // A new row writes every switch explicitly: this one off, the others at DEFAULT_PREFS.
  // Column defaults are never relied on (onboarding_tips defaults to 1 in migration 0036
  // but is opt-in: a one-click unsubscribe from another email must never switch it on).
  const others = SWITCHABLE_TYPES.filter((t) => t !== type);
  const cols = [column, ...others.map((t) => PREF_COLUMN[t])].join(", ");
  const values = ["0", ...others.map((t) => (DEFAULT_PREFS[t] ? "1" : "0"))].join(", ");
  await env.DB.prepare(
    `INSERT INTO email_prefs (user_id, ${cols}, updated_at) SELECT ?1, ${values}, ?2 WHERE EXISTS (SELECT 1 FROM users WHERE id = ?1)
     ON CONFLICT(user_id) DO UPDATE SET ${column} = 0, updated_at = ?2`,
  )
    .bind(userId, new Date().toISOString())
    .run();
}

export function typeLabel(type: SwitchableType): string {
  return TYPE_LABEL[type];
}

// ---- Where links point -----------------------------------------------------------

/**
 * The app's origin for links in emails: APP_HOST when set. Without it, the request's
 * origin (or a placeholder in a cron run) only while nothing really leaves the Worker
 * (no provider, or the tests' capture): a real email must never carry a link built from
 * a Host header. Null: do not send (a warning without the address is logged).
 */
export function appOrigin(env: Env, req?: Request): string | null {
  const { app } = hosts(env);
  if (app) return `https://${app}`;
  const provider = activeProvider(env);
  if (!provider || provider === "test") return req ? new URL(req.url).origin : "https://app.invalid";
  console.warn("email not sent: APP_HOST is not set, links would be built from the request origin");
  return null;
}

/** The Privacy Policy: on the public site when SITE_HOST is set, else on the app. */
export function privacyUrl(env: Env, origin: string): string {
  const { site } = hosts(env);
  return site ? `https://${site}/legal/privacy` : `${origin}/legal/privacy`;
}

// ---- Building and sending --------------------------------------------------------

/** At most this many emails of one topic per recipient address per UTC day. */
export const RECIPIENT_TOPIC_DAILY_CAP = 5;
const DAY_MS = 24 * 60 * 60 * 1000;
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * The recipient counter's key: an HMAC of the lowercased address with a server key, so
 * a database copy cannot be checked against a list of addresses (a plain hash could).
 * Pseudonymous, short-lived rate-limit data; rotating JWT_SECRET only resets the day.
 */
export async function addressHash(env: Env, address: string): Promise<string> {
  const mac = await crypto.subtle.sign(
    "HMAC",
    await derivedKey(env, "email-recipient-cap-v1"),
    new TextEncoder().encode(address.trim().toLowerCase()),
  );
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Takes one of the address's slots for a topic today, or false when `max` went out
 * already. One statement, so racing requests cannot pass it together. Rows older than
 * two days are pruned in the same batch.
 */
export async function claimRecipientSlot(env: Env, address: string, topic: string, max = RECIPIENT_TOPIC_DAILY_CAP): Promise<boolean> {
  const now = Date.now();
  const [, claim] = await env.DB.batch([
    env.DB.prepare("DELETE FROM email_recipient_counts WHERE day < ?").bind(utcDay(now - 2 * DAY_MS)),
    env.DB.prepare(
      `INSERT INTO email_recipient_counts (address_hash, topic, day, count) VALUES (?1, ?2, ?3, 1)
       ON CONFLICT(address_hash, topic, day) DO UPDATE SET count = count + 1 WHERE count < ?4`,
    ).bind(await addressHash(env, address), topic, utcDay(now), max),
  ]);
  return claim.meta.changes > 0;
}

/** "2026-12-11 09:05 UTC" */
export function utcTime(iso: string | number | Date): string {
  return `${new Date(iso).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

interface Footer {
  /** "…because <reason>." */
  reason: string;
  /** A switchable email: its type and the token for the unsubscribe link. */
  unsubscribe?: { type: SwitchableType; token: string };
  /** An always-sent email: "it is about <this>". Default: your access to Naykit. */
  about?: string;
}

/**
 * " at support@naykit.com" when EMAIL_REPLY_TO is a plain address (replies go there too),
 * else "": "contact Naykit support" must say how.
 */
export function supportAt(env: Env): string {
  const address = env.EMAIL_REPLY_TO?.trim();
  return isHeaderSafeAddress(address) ? ` at ${address}` : "";
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/**
 * The plain text as simple HTML: paragraphs at blank lines, "--" as a rule, http(s) links
 * clickable. Everything is escaped first; no images, no remote content, no tracking.
 */
export function textToHtml(text: string): string {
  const blocks = text.split(/\n{2,}/).map((block) => {
    if (block.trim() === "--") return "<hr>";
    const lines = block.split("\n").map((line) =>
      escapeHtml(line).replace(/https?:\/\/[^\s<>"']+/g, (url) => {
        // A sentence's final period is not part of the link.
        const trail = /[.,)]+$/.exec(url)?.[0] ?? "";
        const href = url.slice(0, url.length - trail.length);
        return `<a href="${href}">${href}</a>${trail}`;
      }),
    );
    return `<p>${lines.join("<br>\n")}</p>`;
  });
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>',
    '<body style="margin:0;padding:24px 16px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.5;color:#1f2328;background:#ffffff">',
    '<div style="max-width:560px;margin:0 auto">',
    ...blocks,
    "</div></body></html>",
  ].join("\n");
}

/**
 * One email: the body, then the footer (why it was sent, the unsubscribe link of a
 * switchable type, Privacy). One sentence or paragraph per line, never broken by hand: a
 * narrow screen wraps lines itself, and a second break leaves scraps. `html`: also send the same text as simple HTML.
 */
export function compose(
  env: Env,
  origin: string,
  to: string,
  subject: string,
  body: string[],
  footer: Footer,
  opts: { html?: boolean } = {},
): EmailMessage {
  const lines = [...body, "", "--", `You get this email because ${footer.reason}.`];
  const headers: EmailMessage["headers"] = [];
  if (footer.unsubscribe) {
    const { token } = footer.unsubscribe;
    lines.push(`Turn off these emails with one click: ${origin}/unsubscribe#${token}`);
    lines.push(`All email settings: ${origin}/settings/notifications (Settings > Notifications)`);
    headers.push(
      { key: "List-Unsubscribe", value: `<${origin}/api/email/unsubscribe?t=${token}>` },
      { key: "List-Unsubscribe-Post", value: "List-Unsubscribe=One-Click" },
    );
  } else {
    lines.push(`This email is always sent: it is about ${footer.about ?? "your access to Naykit"}.`);
  }
  lines.push(`Privacy: ${privacyUrl(env, origin)}`, "Naykit");
  const text = lines.join("\n");
  return { to, subject, text, ...(opts.html ? { html: textToHtml(text) } : {}), ...(headers.length ? { headers } : {}) };
}

/**
 * Sends one service email: only while EMAIL_FLOWS is on, and within the recipient
 * address's per-topic cap. Never throws. "skipped" and "capped" mean nothing reached
 * the provider (switched off, a cap, or a database error while counting): callers that
 * claimed the email give the claim back. "failed": the provider was asked and failed.
 */
export async function deliver(
  env: Env,
  kind: EmailKind,
  msg: EmailMessage,
  cap: { topic: string; max?: number },
): Promise<SendOutcome | "skipped"> {
  try {
    if (!emailFlowsEnabled(env)) return "skipped";
    let slot: boolean;
    try {
      slot = await claimRecipientSlot(env, msg.to, cap.topic, cap.max);
    } catch (e) {
      console.error("service email not sent (counting failed):", e instanceof Error ? e.message : "unknown error");
      return "skipped";
    }
    if (!slot) return "skipped";
    return await sendEmailQuietly(env, msg, kind);
  } catch (e) {
    console.error("service email not sent:", e instanceof Error ? e.message : "unknown error");
    return "failed";
  }
}

/** Runs `work` after the answer when a context is given, else now. Never throws. */
export function inBackground(ctx: ExecutionContext | undefined, work: () => Promise<unknown>): Promise<void> {
  const p = (async () => {
    try {
      await work();
    } catch (e) {
      console.error("service email not sent:", e instanceof Error ? e.message : "unknown error");
    }
  })();
  if (ctx) {
    ctx.waitUntil(p);
    return Promise.resolve();
  }
  return p;
}

interface LoginRow {
  id: string;
  email: string;
  email_verified_at?: string | null;
}

async function loadLogin(env: Env, userId: string): Promise<LoginRow | null> {
  return env.DB.prepare("SELECT id, email, email_verified_at FROM users WHERE id = ?").bind(userId).first<LoginRow>();
}

/**
 * A display name fit for an email: letters, digits, spaces and . - ' only, at most `max`
 * (40) characters. A dot followed by a letter or digit becomes a space, so a name cannot
 * look like a domain or a link ("Verify at evil.example now" -> "Verify at evil
 * example now"); "J. Smith" and "Smith Ltd." keep theirs. Null when nothing is left.
 */
export function safePersonName(name: string | null | undefined, max = 40): string | null {
  const clean = (name ?? "")
    .normalize("NFC")
    .replace(/[^\p{L}\p{N} .'-]+/gu, " ")
    .replace(/\.(?=[\p{L}\p{N}])/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max)
    .trim();
  return /[\p{L}\p{N}]/u.test(clean) ? clean : null;
}

/** "Ann Smith (ann@example.com)" or "ann@example.com". */
function personLabel(name: string | null | undefined, email: string): string {
  const safe = safePersonName(name);
  return safe ? `${safe} (${email})` : email;
}

/** The account owner as members see them. */
async function ownerLabel(env: Env, accountId: string): Promise<string | null> {
  const o = await env.DB.prepare("SELECT email, display_name FROM users WHERE id = ?")
    .bind(accountId)
    .first<{ email: string; display_name: string | null }>();
  return o ? personLabel(o.display_name, o.email) : null;
}

const ROLE_TEXT: Record<string, string> = {
  member: "a member (you can work on the boards the owner shares with you)",
  viewer: "a viewer (you can see the boards the owner shares with you, but not change them)",
};

// ---- Always-sent emails ----------------------------------------------------------

/** After a password change (signed in) or a reset (by link). */
export async function notifyPasswordChanged(
  env: Env,
  userId: string,
  how: "change" | "reset",
  req?: Request,
  /** "Continue with Google" was disconnected with it (routes/account.ts cutAccessStatements). */
  googleRemoved = false,
  /** API keys revoked with it (0: none existed, or the person kept them). */
  keysRevoked = 0,
): Promise<void> {
  const origin = appOrigin(env, req);
  const user = await loadLogin(env, userId);
  if (!origin || !user) return;
  const msg = compose(
    env,
    origin,
    user.email,
    "Your Naykit password was changed",
    [
      how === "reset"
        ? `The password of your Naykit login ${user.email} was changed with a reset link at ${utcTime(Date.now())}.`
        : `The password of your Naykit login ${user.email} was changed at ${utcTime(Date.now())}.`,
      "You were signed out on your other devices, and connected AI apps were disconnected.",
      ...(keysRevoked > 0
        ? [
            `Your API keys (${keysRevoked}) were revoked too: tools that used them stop working until you create a new key in Settings > Integrations.`,
          ]
        : []),
      ...(googleRemoved
        ? ["Google sign-in was disconnected from this login too; connect it again in Settings > Account if you use it."]
        : []),
      "",
      "If this was you, there is nothing to do.",
      `If it was not you, reset your password right away (Forgot password on the sign-in page: ${origin}) and contact Naykit support${supportAt(env)}.`,
    ],
    { reason: "the password of your Naykit login changed" },
  );
  await deliver(env, "service", msg, { topic: "password" });
}

/** People to tell when a whole account is deleted, read BEFORE the deletion. */
export async function accountDeletionRecipients(
  env: Env,
  accountId: string,
): Promise<{ owner: LoginRow | null; ownerLabel: string | null; members: LoginRow[] }> {
  const { results } = await env.DB.prepare("SELECT id, email FROM users WHERE account_id = ?").bind(accountId).all<LoginRow>();
  return { owner: await loadLogin(env, accountId), ownerLabel: await ownerLabel(env, accountId), members: results };
}

/** After the owner deleted the whole account: the owner, then each member and viewer. */
export async function notifyAccountDeleted(
  env: Env,
  who: Awaited<ReturnType<typeof accountDeletionRecipients>>,
  req?: Request,
): Promise<void> {
  const origin = appOrigin(env, req);
  if (!origin || !who.owner) return;
  const when = utcTime(Date.now());
  await deliver(
    env,
    "service",
    compose(
      env,
      origin,
      who.owner.email,
      "Your Naykit account was deleted",
      [
        `Your Naykit account ${who.owner.email} was deleted at ${when}, with all its data: boards, tasks, time, clients, settings and the logins of its members and viewers. This cannot be undone.`,
        "",
        `If you did not do this, contact Naykit support${supportAt(env)} right away.`,
      ],
      { reason: "your Naykit account was deleted (this is the last email about it)" },
    ),
    { topic: "account" },
  );
  for (const m of who.members) {
    await deliver(
      env,
      "service",
      compose(
        env,
        origin,
        m.email,
        "Your access to a Naykit account has ended",
        [
          `The Naykit account of ${who.ownerLabel ?? "its owner"} was deleted by its owner at ${when}.`,
          `Your login ${m.email} in it was deleted too, with the time you tracked there.`,
        ],
        { reason: "you had a login in that Naykit account (this is the last email about it)" },
      ),
      { topic: "membership" },
    );
  }
}

/** Read BEFORE a member's login goes: where to write and what to say. */
export async function memberLoginInfo(
  env: Env,
  memberId: string,
  accountId: string,
): Promise<{ email: string; ownerLabel: string | null } | null> {
  const m = await env.DB.prepare("SELECT email FROM users WHERE id = ? AND account_id = ?")
    .bind(memberId, accountId)
    .first<{ email: string }>();
  return m ? { email: m.email, ownerLabel: await ownerLabel(env, accountId) } : null;
}

/** After a member or viewer left (deleted their own login) or was removed by the owner. */
export async function notifyMemberLoginGone(
  env: Env,
  info: { email: string; ownerLabel: string | null },
  how: "self" | "removed",
  req?: Request,
): Promise<void> {
  const origin = appOrigin(env, req);
  if (!origin) return;
  const owner = info.ownerLabel ?? "its owner";
  const msg =
    how === "self"
      ? compose(
          env,
          origin,
          info.email,
          "Your Naykit login was deleted",
          [
            `Your login ${info.email} in the Naykit account of ${owner} was deleted at ${utcTime(Date.now())}, as you asked.`,
            "The hours you tracked stay in that account, under its owner.",
            "",
            `If you did not do this, contact Naykit support${supportAt(env)} right away.`,
          ],
          { reason: "your Naykit login was deleted (this is the last email about it)" },
        )
      : compose(
          env,
          origin,
          info.email,
          "You were removed from a Naykit account",
          [
            `${owner} removed your login ${info.email} from their Naykit account at ${utcTime(Date.now())}.`,
            "You can no longer sign in with it. The hours you tracked stay in that account.",
          ],
          { reason: "the owner of a Naykit account removed your login (this is the last email about it)" },
        );
  await deliver(env, "service", msg, { topic: "membership" });
}

/** To a member or viewer the owner just created (the password is never in the email). */
export async function notifyMemberAdded(env: Env, memberId: string, accountId: string, role: string, req?: Request): Promise<void> {
  const origin = appOrigin(env, req);
  const member = await loadLogin(env, memberId);
  const owner = await ownerLabel(env, accountId);
  if (!origin || !member || !owner) return;
  const msg = compose(
    env,
    origin,
    member.email,
    "You were added to a Naykit account",
    [
      `${owner} added you to their Naykit account as ${ROLE_TEXT[role] ?? "a member"}.`,
      "",
      `Sign in at ${origin} with this email address. The owner set your first password: ask them for it, then change it in Settings > Account. Forgot password on the sign-in page works too.`,
      "",
      `The owner gave us your email address to create this login. If you did not expect this, ask them to remove you, or contact Naykit support${supportAt(env)}.`,
    ],
    { reason: "the owner of a Naykit account created a login for you" },
  );
  await deliver(env, "service", msg, { topic: "membership" });
}

/** To a member or viewer whose role the owner changed. */
export async function notifyMemberRoleChanged(
  env: Env,
  memberId: string,
  accountId: string,
  from: string,
  to: string,
  req?: Request,
): Promise<void> {
  const origin = appOrigin(env, req);
  const member = await loadLogin(env, memberId);
  const owner = await ownerLabel(env, accountId);
  if (!origin || !member || !owner) return;
  const msg = compose(
    env,
    origin,
    member.email,
    "Your role in a Naykit account changed",
    [
      `${owner} changed your role in their Naykit account from ${from} to ${to}.`,
      `You are now ${ROLE_TEXT[to] ?? to}.`,
      "",
      `Naykit: ${origin}`,
    ],
    { reason: "the owner of the Naykit account you belong to changed your role" },
  );
  await deliver(env, "service", msg, { topic: "membership" });
}

// ---- Switchable: security alerts -------------------------------------------------

async function securityAlert(
  env: Env,
  userId: string,
  topic: string,
  subject: string,
  body: (email: string, origin: string) => string[],
  req?: Request,
  max?: number,
): Promise<void> {
  if (!emailFlowsEnabled(env)) return;
  const origin = appOrigin(env, req);
  const user = await loadLogin(env, userId);
  // Alerts only to a confirmed address (see the top of this file).
  if (!origin || !user || !user.email_verified_at) return;
  if (!(await getEmailPrefs(env, userId)).security_alerts) return;
  const token = await unsubscribeToken(env, userId, "security_alerts");
  const msg = compose(env, origin, user.email, subject, body(user.email, origin), {
    reason: "security alerts are on for your Naykit login",
    unsubscribe: { type: "security_alerts", token },
  });
  await deliver(env, "security", msg, { topic, max });
}

const IF_NOT_YOU = (origin: string) => [
  "",
  "If this was you, there is nothing to do.",
  `If it was not you: change your password in Settings > Account (that signs out every other device and disconnects AI apps), or reset it from the sign-in page: ${origin}`,
];

/** "Chrome on Windows" (or the part that is known) from a User-Agent. */
export function deviceLabel(ua: string | null): string {
  const { browser, os } = deviceParts(ua);
  if (browser && os) return `${browser} on ${os}`;
  return browser ?? os ?? "an unknown browser";
}

function deviceParts(ua: string | null): { browser: string | null; os: string | null } {
  const s = ua ?? "";
  const browser = /Edg(e|A|iOS)?\//.test(s)
    ? "Edge"
    : /OPR\/|Opera/.test(s)
      ? "Opera"
      : /Firefox\/|FxiOS\//.test(s)
        ? "Firefox"
        : /Chrome\/|CriOS\//.test(s)
          ? "Chrome"
          : /Safari\//.test(s)
            ? "Safari"
            : null;
  const os = /Windows/.test(s)
    ? "Windows"
    : /iPhone|iPad|iPod/.test(s)
      ? "iOS"
      : /Android/.test(s)
        ? "Android"
        : /CrOS/.test(s)
          ? "ChromeOS"
          : /Mac OS X|Macintosh/.test(s)
            ? "macOS"
            : /Linux/.test(s)
              ? "Linux"
              : null;
  return { browser, os };
}

/** SHA-256 of the normalised "browser family|OS" (versions and the rest of the UA are dropped). */
export async function deviceHash(ua: string | null): Promise<string> {
  const { browser, os } = deviceParts(ua);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`device-v1|${browser ?? "?"}|${os ?? "?"}`));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Known devices not seen for this long are forgotten (a sign-in from one alerts again). */
const DEVICE_RETENTION_DAYS = 365;

/**
 * Records a sign-in device for the login, and sends a new-sign-in alert when it is a
 * device this login has not used before (never for the first device of a login: the
 * sign-up or a member's first sign-in). At most one alert per device per day. Does
 * nothing while EMAIL_FLOWS is off (so turning it on later starts from a first sign-in).
 */
export async function recordSignIn(env: Env, userId: string, userAgent: string | null, req?: Request): Promise<void> {
  if (!emailFlowsEnabled(env)) return;
  const hash = await deviceHash(userAgent);
  const now = new Date().toISOString();
  const [known, seen] = await env.DB.batch([
    env.DB.prepare("SELECT COUNT(*) AS n FROM login_devices WHERE user_id = ?").bind(userId),
    env.DB.prepare("SELECT 1 AS hit FROM login_devices WHERE user_id = ? AND device_hash = ?").bind(userId, hash),
    env.DB.prepare(
      `INSERT INTO login_devices (user_id, device_hash, first_seen_at, last_seen_at) VALUES (?1, ?2, ?3, ?3)
       ON CONFLICT(user_id, device_hash) DO UPDATE SET last_seen_at = ?3`,
    ).bind(userId, hash, now),
    env.DB.prepare("DELETE FROM login_devices WHERE user_id = ? AND last_seen_at < ?").bind(
      userId,
      new Date(Date.now() - DEVICE_RETENTION_DAYS * DAY_MS).toISOString(),
    ),
  ]);
  const before = (known.results[0] as { n: number } | undefined)?.n ?? 0;
  const isNew = seen.results.length === 0;
  if (before === 0 || !isNew) return;
  const label = deviceLabel(userAgent);
  await securityAlert(
    env,
    userId,
    `device:${hash.slice(0, 16)}`,
    "New sign-in to your Naykit account",
    (email, origin) => [
      `Your Naykit login ${email} was just used to sign in from a device it has not used before:`,
      `${label}, at ${utcTime(now)}.`,
      ...IF_NOT_YOU(origin),
    ],
    req,
    1,
  );
}

/**
 * After a Google account was connected to this login (routes/google.ts): from then on it
 * opens the login without the password, so it must never happen quietly.
 *   connected  from Settings, while signed in
 *   auto       by signing in with Google with the login's address
 *   takeover   the same, for an owner whose address was never confirmed: its password
 *              was removed and every session, key and app connection cut
 */
export async function notifyGoogleLinked(
  env: Env,
  userId: string,
  req: Request | undefined,
  how: "connected" | "auto" | "takeover",
): Promise<void> {
  await securityAlert(
    env,
    userId,
    "google-link",
    "Google sign-in was connected to your Naykit account",
    (email, origin) => [
      how === "connected"
        ? `A Google account was connected to your Naykit login ${email} at ${utcTime(Date.now())}.`
        : `Someone signed in with the Google account for ${email} at ${utcTime(Date.now())}, which connected it to your Naykit login.`,
      "It can now be used to sign in without your password.",
      ...(how === "takeover"
        ? [
            "",
            "Your address had not been confirmed yet, so whoever created this login might not have been you. To be safe, its password was removed, every other device was signed out, API keys and connected AI apps were disconnected, client links were deleted and the saved Anthropic key was removed.",
            `To use a password again, choose "Forgot password?" on the sign-in page: ${origin}`,
          ]
        : []),
      "You can see and disconnect it in Settings > Account > Sign-in methods.",
      ...IF_NOT_YOU(origin),
    ],
    req,
  );
}

/** Letters, digits, spaces, "-" and "_" of an app's self-chosen name, at most 40 characters. */
function safeAppName(name: string | null | undefined): string | null {
  const clean = (name ?? "")
    .normalize("NFC")
    .replace(/[^\p{L}\p{N} _-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40)
    .trim();
  return clean || null;
}

/** After an AI app (OAuth client) got its first tokens for this login. */
export async function notifyOAuthGrant(env: Env, userId: string, clientName: string | null, scopes: string, req?: Request): Promise<void> {
  const name = safeAppName(clientName);
  await securityAlert(
    env,
    userId,
    "oauth",
    "An AI app was connected to your Naykit account",
    (email, origin) => [
      `An app${name ? ` calling itself "${name}"` : ""} was connected to your Naykit login ${email} at ${utcTime(Date.now())}.`,
      `It may: ${scopes.split(/\s+/).filter(Boolean).join(", ") || "read"}.`,
      "You can see and disconnect apps in Settings > Integrations.",
      ...IF_NOT_YOU(origin),
    ],
    req,
  );
}

/** After a native app got its first tokens on a device (scope "app": the whole login). */
export async function notifyNativeSignIn(env: Env, userId: string, appName: string, deviceName: string | null, req?: Request): Promise<void> {
  const device = safeAppName(deviceName);
  await securityAlert(
    env,
    userId,
    "oauth",
    "New sign-in to your Naykit account from an app",
    (email, origin) => [
      `${appName} was signed in to your Naykit login ${email}${device ? ` on a device named "${device}"` : ""} at ${utcTime(Date.now())}.`,
      "You can sign it out in Settings > Account.",
      ...IF_NOT_YOU(origin),
    ],
    req,
  );
}

/** After the login created an API key (the key itself is never in the email). */
export async function notifyApiKeyCreated(env: Env, userId: string, keyPrefix: string, scopes: string[], req?: Request): Promise<void> {
  await securityAlert(
    env,
    userId,
    "api_key",
    "A new API key was created for your Naykit account",
    (email, origin) => [
      `A new API key starting with ${keyPrefix} was created for your Naykit login ${email} at ${utcTime(Date.now())}.`,
      `It may: ${scopes.join(", ")}.`,
      "You can see and revoke keys in Settings > Integrations.",
      ...IF_NOT_YOU(origin),
    ],
    req,
  );
}

// ---- Switchable: timer still running (cron) --------------------------------------

/** Entries that started longer ago than this are not reminded about (a week: the most one entry can hold). */
const TIMER_LOOKBACK_HOURS = 7 * 24;
const TIMER_BATCH = 200;

/**
 * The hourly job (index.ts scheduled, cron "7 * * * *"): emails each login whose own
 * timer has run past its threshold, once per time entry (time_entries.long_run_notified_at).
 * Skips logins with timer_running off, and timers their auto-stop limit already ends.
 * The recipient is always the login that tracks the time. Returns how many went out.
 */
export async function runTimerReminders(env: Env, now = Date.now()): Promise<number> {
  if (!emailFlowsEnabled(env)) return 0;
  const origin = appOrigin(env);
  if (!origin) return 0;
  const nowIso = new Date(now).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT e.id, e.user_id, e.started_at, u.email, COALESCE(p.timer_hours, ?3) AS hours
       FROM time_entries e
       JOIN users u ON u.id = e.user_id
       LEFT JOIN email_prefs p ON p.user_id = e.user_id
       LEFT JOIN user_settings s ON s.user_id = e.user_id
      WHERE e.ended_at IS NULL AND e.long_run_notified_at IS NULL
        AND u.email_verified_at IS NOT NULL
        AND COALESCE(p.timer_running, 1) = 1
        AND e.started_at <= strftime('%Y-%m-%dT%H:%M:%fZ', ?1, '-' || COALESCE(p.timer_hours, ?3) || ' hours')
        AND e.started_at > strftime('%Y-%m-%dT%H:%M:%fZ', ?1, '-' || ?2 || ' hours')
        AND NOT (COALESCE(s.auto_stop_hours, 0) > 0
                 AND e.started_at <= strftime('%Y-%m-%dT%H:%M:%fZ', ?1, '-' || s.auto_stop_hours || ' hours'))
      LIMIT ?4`,
  )
    .bind(nowIso, TIMER_LOOKBACK_HOURS, DEFAULT_PREFS.timer_hours, TIMER_BATCH)
    .all<{ id: string; user_id: string; started_at: string; email: string; hours: number }>();

  let sent = 0;
  for (const e of results) {
    // Claim the entry first: a parallel run (or a retry) never sends twice.
    const claim = await env.DB.prepare(
      "UPDATE time_entries SET long_run_notified_at = ? WHERE id = ? AND ended_at IS NULL AND long_run_notified_at IS NULL",
    )
      .bind(nowIso, e.id)
      .run();
    if (!claim.meta.changes) continue;
    const token = await unsubscribeToken(env, e.user_id, "timer_running");
    const msg = compose(
      env,
      origin,
      e.email,
      "Your Naykit timer is still running",
      [
        `Your timer has been running for more than ${e.hours} ${e.hours === 1 ? "hour" : "hours"}, since ${utcTime(e.started_at)}.`,
        "If you forgot it, stop it in Naykit and correct the time if needed:",
        origin,
        "",
        `You can change after how many hours this email comes in Settings > Notifications.`,
      ],
      { reason: "timer reminders are on for your Naykit login", unsubscribe: { type: "timer_running", token } },
    );
    const outcome = await deliver(env, "notify", msg, { topic: "timer" });
    if (outcome === "sent") sent += 1;
    // The global cap refused it: try again on the next run.
    if (outcome === "capped") {
      await env.DB.prepare("UPDATE time_entries SET long_run_notified_at = NULL WHERE id = ?").bind(e.id).run();
    }
  }
  return sent;
}
