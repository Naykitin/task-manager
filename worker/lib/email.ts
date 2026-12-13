// Sending email (password reset and verification links, routes/email.ts; service
// emails, lib/notifications.ts; getting-started emails, lib/onboarding.ts; the landing's
// contact form, routes/contact.ts).
//
// Provider-agnostic: sendEmail() picks a provider by EMAIL_PROVIDER.
//   unset       sending is off: nothing leaves the Worker, the routes answer the same.
//               A warning is logged WITHOUT the body (it holds a single-use link that
//               would reset a password) and without the address.
//   "test"      tests only: messages go to an in-memory capture. Works only together
//               with the test-only binding EMAIL_TEST_CAPTURE=1 (vitest.config.ts);
//               anywhere else "test" counts as unset.
//   "scaleway"  Scaleway Transactional Email (fr-par): EMAIL_API_KEY (secret),
//               EMAIL_PROJECT_ID, EMAIL_FROM ("Naykit <no-reply@naykit.com>"),
//               EMAIL_REPLY_TO (optional; a message's own replyTo wins).
// Each provider is one small adapter; swapping one (Cloudflare Email Sending is the
// fallback) means adding an entry to PROVIDERS.
//
// Every send through a provider (the "test" capture too) first takes a slot of the
// global per-UTC-day cap EMAIL_DAILY_LIMIT, per kind of email (default 250, see
// claimSendSlot below).
//
// Emails are plain text first (html is optional), short, with no tracking. Subjects
// are fixed text (at least 10 characters) and never carry personal data.
import type { Env } from "../env.ts";
import { reportWarning } from "./monitoring.ts";

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
  /**
   * Extra headers (Scaleway additional_headers). Only the switchable emails carry any:
   * List-Unsubscribe and List-Unsubscribe-Post (RFC 8058, lib/notifications.ts).
   */
  headers?: { key: string; value: string }[];
  /**
   * Reply-To for this message only, instead of EMAIL_REPLY_TO (the contact form: the
   * visitor's address). Must pass isHeaderSafeAddress, or sendEmail refuses the message.
   */
  replyTo?: string;
}

/**
 * A bare address safe to put in a header: ASCII atext local part, dot-separated LDH
 * labels, at most 254 characters. No spaces, CR/LF, quotes, angle brackets, commas or
 * semicolons, so it can never add a header or a second address (header injection).
 * Stricter than the sign-up check (routes/auth.ts EMAIL_RE): internationalized
 * addresses are refused here.
 */
const HEADER_SAFE_ADDRESS =
  /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;

export function isHeaderSafeAddress(value: unknown): value is string {
  return typeof value === "string" && value.length <= 254 && HEADER_SAFE_ADDRESS.test(value);
}

const OUTBOX_KEY = "__naykitEmailOutbox";
const OUTBOX_MAX = 50;

/** The "test" provider's capture, newest last (on globalThis: one per isolate). */
export function capturedEmails(): EmailMessage[] {
  const g = globalThis as unknown as Record<string, EmailMessage[] | undefined>;
  return (g[OUTBOX_KEY] ??= []);
}

async function testSend(_env: Env, msg: EmailMessage): Promise<void> {
  const box = capturedEmails();
  box.push(msg);
  if (box.length > OUTBOX_MAX) box.splice(0, box.length - OUTBOX_MAX);
}

/** "Naykit <no-reply@naykit.com>" or a bare address -> { email, name? }. */
export function parseAddress(value: string): { email: string; name?: string } {
  const m = /^\s*(.*?)\s*<([^<>\s]+@[^<>\s]+)>\s*$/.exec(value);
  if (m) return m[1] ? { email: m[2], name: m[1].replace(/^"|"$/g, "") } : { email: m[2] };
  return { email: value.trim() };
}

// Scaleway Transactional Email, "Send an email" (POST .../regions/{region}/emails).
// Checked 2026-12-11 against (the API reference on scaleway.com answers 403 to scripts):
//  - github.com/scaleway/scaleway-sdk-go api/tem/v1alpha1/tem_sdk.go: CreateEmailRequest
//    JSON fields from, to, cc, bcc, subject, text, html, project_id, attachments,
//    send_before, additional_headers ({key, value}); address {email, name?}; POST
//    /transactional-email/v1alpha1/regions/{region}/emails; CreateEmailResponse
//    {emails: Email[]}; Email.status new|sending|sent|failed|canceled.
//  - github.com/scaleway/scaleway-sdk-js packages_generated/tem/src/v1alpha1/
//    validation-rules.gen.ts: subject maxLength 998; header key and value minLength 1.
//  - github.com/scaleway/docs-content pages/transactional-email/api-cli/
//    send-emails-with-api.mdx: header X-Auth-Token, region fr-par, "Subjects must have
//    at least 10 characters", Reply-To set through additional_headers, response
//    {"emails":[{"id":...,"status":"new",...}]}.
//  - .../reference-content/tem-capabilities-and-limits.mdx: 10 recipients and 2 MB per
//    email over the API, 10,000 emails a month by default.
// Not verified: the exact error statuses and error body. Any non-2xx, or a 2xx without
// an emails[] entry, counts as a failure.
const SCALEWAY_URL = "https://api.scaleway.com/transactional-email/v1alpha1/regions/fr-par/emails";
export const SUBJECT_MIN = 10;
export const SUBJECT_MAX = 998;

function checkScaleway(env: Env, msg: EmailMessage): void {
  if (!env.EMAIL_API_KEY || !env.EMAIL_PROJECT_ID || !env.EMAIL_FROM) {
    throw new Error("email: EMAIL_API_KEY, EMAIL_PROJECT_ID and EMAIL_FROM are required for scaleway");
  }
  if (msg.subject.length < SUBJECT_MIN || msg.subject.length > SUBJECT_MAX) {
    throw new Error(`email: the subject must be ${SUBJECT_MIN} to ${SUBJECT_MAX} characters for scaleway`);
  }
}

/** The JSON body of a Scaleway send request. */
function scalewayBody(env: Env, msg: EmailMessage): Record<string, unknown> {
  // One rule for the header whatever the source: a visitor's address (checked in
  // sendEmail) or the operator's EMAIL_REPLY_TO (dropped when it is not a bare address).
  const replyTo = msg.replyTo ?? env.EMAIL_REPLY_TO?.trim();
  const safeReplyTo = isHeaderSafeAddress(replyTo) ? replyTo : undefined;
  const headers = [...(safeReplyTo ? [{ key: "Reply-To", value: safeReplyTo }] : []), ...(msg.headers ?? [])];
  return {
    project_id: env.EMAIL_PROJECT_ID,
    from: parseAddress(env.EMAIL_FROM ?? ""),
    to: [{ email: msg.to }],
    subject: msg.subject,
    text: msg.text,
    ...(msg.html ? { html: msg.html } : {}),
    ...(headers.length ? { additional_headers: headers } : {}),
  };
}

async function sendScaleway(env: Env, msg: EmailMessage): Promise<void> {
  const res = await fetch(SCALEWAY_URL, {
    method: "POST",
    headers: { "X-Auth-Token": env.EMAIL_API_KEY ?? "", "content-type": "application/json" },
    body: JSON.stringify(scalewayBody(env, msg)),
    signal: AbortSignal.timeout(10_000),
  });
  // The response body is never logged: a provider may echo the message back.
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`email: provider answered ${res.status}`);
  }
  let body: { emails?: unknown } | null = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  const emails = Array.isArray(body?.emails) ? (body.emails as { status?: unknown }[]) : [];
  if (!emails.length) throw new Error(`email: provider answered ${res.status} without an email`);
  if (emails.some((e) => e?.status === "failed" || e?.status === "canceled")) {
    throw new Error("email: provider refused the email");
  }
}

interface Provider {
  /** Throws when the provider cannot send this message (before a cap slot is taken). */
  check?: (env: Env, msg: EmailMessage) => void;
  send: (env: Env, msg: EmailMessage) => Promise<void>;
}

const PROVIDERS: Record<string, Provider> = {
  test: { send: testSend },
  scaleway: { check: checkScaleway, send: sendScaleway },
};

/**
 * The provider in use, or null when sending is off: EMAIL_PROVIDER unset, or "test"
 * without the test-only EMAIL_TEST_CAPTURE binding.
 */
export function activeProvider(env: Env): string | null {
  const name = env.EMAIL_PROVIDER?.trim() ?? "";
  if (!name) return null;
  if (name === "test" && env.EMAIL_TEST_CAPTURE !== "1") return null;
  return name;
}

// ---- Global daily cap -------------------------------------------------------------
// A safety net against abuse and cost, on top of the per-login and per-address limits
// of routes/email.ts: at most EMAIL_DAILY_LIMIT emails of each kind per UTC day go to
// the provider. Each kind has its own budget, so a flood of sign-ups (verify) cannot
// use up the password resets; the total is at most 7x the limit plus the contact form's
// CONTACT_DAILY_LIMIT (1850 a day by default, about EUR 0.46 at Scaleway's EUR 0.25 per 1000). Counted in D1 (email_send_counts,
// migration 0031; no personal data). Every attempt handed to a provider takes a slot,
// even when the provider then fails; nothing is counted while sending is off.

/**
 * The kinds of email; each has its own daily budget (email_send_counts.kind):
 *   reset     password reset links
 *   verify    email verification links
 *   service   always-sent emails about the account: password changed, account or
 *             login deleted, membership added/changed/removed
 *   security  switchable security alerts: new sign-in, new AI app, new API key
 *   notify    reminders the person can switch off: timer still running
 *   onboarding  getting-started emails (lib/onboarding.ts): the welcome and its one
 *             follow-up; switchable
 *   budget    budget alerts to account owners (lib/budgetAlerts.ts): a budget at 80% or
 *             used up; hourly cron; switchable
 *   contact   the landing's contact form, to our own inbox (CONTACT_EMAIL); its budget
 *             is the lower of EMAIL_DAILY_LIMIT and CONTACT_DAILY_LIMIT
 * A flood of one kind (sign-ups, a cron run) cannot use up the budget of another.
 */
export type EmailKind = "reset" | "verify" | "service" | "security" | "notify" | "contact" | "onboarding" | "budget";

export const DEFAULT_EMAIL_DAILY_LIMIT = 250;
/**
 * The contact form's own ceiling per UTC day: messages to one inbox that a person reads,
 * so far fewer than the account emails; past it the form answers 503 and the landing
 * shows the address to write to directly.
 */
export const CONTACT_DAILY_LIMIT = 100;
/** Count rows older than this are pruned as emails go out. */
export const SEND_COUNT_RETENTION_DAYS = 40;
const DAY_MS = 24 * 60 * 60 * 1000;

/** EMAIL_DAILY_LIMIT (per kind) as a whole number >= 0 (0 stops all email); otherwise the default. */
export function emailDailyLimit(env: Env): number {
  const raw = env.EMAIL_DAILY_LIMIT?.trim() ?? "";
  if (!/^\d{1,9}$/.test(raw)) return DEFAULT_EMAIL_DAILY_LIMIT;
  return Number(raw);
}

/** Today's budget of one kind: EMAIL_DAILY_LIMIT, and at most CONTACT_DAILY_LIMIT for contact. */
export function kindDailyLimit(env: Env, kind: EmailKind): number {
  const limit = emailDailyLimit(env);
  return kind === "contact" ? Math.min(limit, CONTACT_DAILY_LIMIT) : limit;
}

/** Thrown by sendEmail when today's cap is used up (already logged; nothing was sent). */
export class EmailCapReached extends Error {
  constructor() {
    super("email: the daily limit is reached");
    this.name = "EmailCapReached";
  }
}

/**
 * Thrown by sendEmail when counting the send failed (a database error) before anything
 * reached the provider: no slot was taken and nothing was sent, so callers treat it like
 * the cap ("capped": try again later) rather than like a provider failure.
 */
export class EmailNotAttempted extends Error {
  constructor(cause: unknown) {
    super(`email: not sent, counting it failed (${cause instanceof Error ? cause.message : "unknown error"})`);
    this.name = "EmailNotAttempted";
  }
}

/** Where the once-a-day-per-kind cap alert goes (an object so tests can watch it). */
export const emailAlerts = {
  capReached(kind: EmailKind): void {
    reportWarning(`email daily cap reached (${kind})`, "email");
  },
};

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * Takes one slot of today's count for this kind, or returns false when its cap is
 * reached. One statement: the row is created, or incremented only while count < limit,
 * so parallel sends never go past the limit. Old rows are pruned in the same batch.
 */
async function claimSendSlot(env: Env, kind: EmailKind, limit: number, now: number): Promise<boolean> {
  const [, claim] = await env.DB.batch([
    env.DB.prepare("DELETE FROM email_send_counts WHERE day < ?").bind(utcDay(now - SEND_COUNT_RETENTION_DAYS * DAY_MS)),
    env.DB.prepare(
      `INSERT INTO email_send_counts (day, kind, count) SELECT ?1, ?2, 1 WHERE ?3 > 0
       ON CONFLICT(day, kind) DO UPDATE SET count = count + 1 WHERE count < ?3`,
    ).bind(utcDay(now), kind, limit),
  ]);
  return claim.meta.changes > 0;
}

/** Logs the refusal (no address, no content) and reports it to Sentry once per UTC day and kind. */
async function capReached(env: Env, kind: EmailKind, now: number): Promise<void> {
  console.warn(`email not sent: the daily limit (EMAIL_DAILY_LIMIT) for ${kind} emails is reached`);
  const first = await env.DB.prepare(
    `INSERT INTO email_send_counts (day, kind, count, cap_reported) VALUES (?1, ?2, 0, 1)
     ON CONFLICT(day, kind) DO UPDATE SET cap_reported = 1 WHERE cap_reported = 0`,
  )
    .bind(utcDay(now), kind)
    .run();
  if (first.meta.changes > 0) emailAlerts.capReached(kind);
}

/**
 * Sends one email of a kind (its daily budget). With no provider configured nothing is
 * sent and a warning is logged (metadata only). Throws when the provider is unknown,
 * misconfigured or refuses, and EmailCapReached when today's EMAIL_DAILY_LIMIT for the
 * kind is used up; callers on public routes use sendEmailQuietly (the answer must not
 * depend on it).
 */
export async function sendEmail(env: Env, msg: EmailMessage, kind: EmailKind): Promise<void> {
  const name = activeProvider(env);
  if (!name) {
    console.warn(`email not sent (EMAIL_PROVIDER is not set): "${msg.subject}"`);
    return;
  }
  const provider = PROVIDERS[name];
  if (!provider) throw new Error(`email: unknown EMAIL_PROVIDER "${name}"`);
  if (msg.replyTo !== undefined && !isHeaderSafeAddress(msg.replyTo)) throw new Error("email: the Reply-To address is not valid");
  provider.check?.(env, msg);
  const now = Date.now();
  let slot: boolean;
  try {
    slot = await claimSendSlot(env, kind, kindDailyLimit(env, kind), now);
  } catch (e) {
    throw new EmailNotAttempted(e);
  }
  if (!slot) {
    await capReached(env, kind, now).catch(() => undefined);
    throw new EmailCapReached();
  }
  await provider.send(env, msg);
}

/**
 * Sends without failing the caller: errors are logged by message only (never the
 * email). For ctx.waitUntil() on routes whose answer must not reveal anything.
 * Returns what happened: "sent" (or sending is off), "capped" (nothing reached the
 * provider and no slot was taken: the daily cap refused it, or counting it failed) or
 * "failed" (misconfigured, or the provider failed after a slot was taken).
 */
export async function sendEmailQuietly(env: Env, msg: EmailMessage, kind: EmailKind): Promise<SendOutcome> {
  try {
    await sendEmail(env, msg, kind);
    return "sent";
  } catch (e) {
    return sendFailure(e);
  }
}

export type SendOutcome = "sent" | "capped" | "failed";

/** Classifies an error from sendEmail, logging it by message only (the cap is already logged). */
export function sendFailure(e: unknown): Exclude<SendOutcome, "sent"> {
  if (e instanceof EmailCapReached) return "capped";
  if (e instanceof EmailNotAttempted) {
    console.error(e.message);
    return "capped";
  }
  console.error("email not sent:", e instanceof Error ? e.message : "unknown error");
  return "failed";
}
