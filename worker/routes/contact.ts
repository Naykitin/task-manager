// The landing's contact form: one plain-text email to our own inbox.
//
//   GET  /api/contact/config   { enabled, turnstile_site_key }
//   POST /api/contact          { email, message, name?, turnstile_token? }
//
// Public: no sign-in, no cookie read or set. Served on every host, and on SITE_HOST
// without the redirect to the app (hosts.ts SITE_API), so the landing posts to its own
// origin and the CSRF check (security.ts isCrossSiteWrite) applies unchanged.
//
// Nothing is stored except counters without content: the global per-kind daily cap
// (lib/email.ts, kind "contact", at most CONTACT_DAILY_LIMIT a day) and the per-address
// cap (lib/notifications.ts email_recipient_counts, topic "contact", an HMAC of the
// visitor's address, pruned after two days). The per-IP limit is in index.ts.
//
// Answers are honest, so the landing can say what happened:
//   200 { ok: true }                    handed to the provider
//   400 { error }                       a field is invalid, or the bot check failed
//   429 { error, code: "rate_limited" } too many from this IP (a minute) or address (a day)
//   503 { error, code: "contact_unavailable" }  sending is off (EMAIL_FLOWS, no provider),
//       today's budget is used up, or the provider failed: the landing shows the address
//       to write to directly
//
// Never logged: the visitor's address, name or message (only error messages).
import type { Env } from "../env.ts";
import { activeProvider, isHeaderSafeAddress, sendEmail, sendFailure, type EmailMessage } from "../lib/email.ts";
import { emailFlowsEnabled } from "../lib/flags.ts";
import { claimRecipientSlot, safePersonName, utcTime } from "../lib/notifications.ts";
import { requireTurnstile, turnstileSiteKey } from "../lib/turnstile.ts";
import { HttpError, json, readJson } from "../util.ts";
import { EMAIL_RE } from "./auth.ts";

/** Where messages go unless CONTACT_EMAIL says otherwise. */
export const DEFAULT_CONTACT_EMAIL = "hello@naykit.com";
export const CONTACT_SUBJECT = "Naykit contact form message";
export const MESSAGE_MIN = 10;
export const MESSAGE_MAX = 5000;
export const NAME_MAX = 80;
/** Messages per visitor address per UTC day. */
export const CONTACT_PER_ADDRESS_DAILY = 5;
/** A form post is small: 5000 characters, even fully \u-escaped, fit easily. */
const BODY_MAX_BYTES = 64 * 1024;

const UNAVAILABLE = "The contact form is not available right now. Please write to us by email instead.";

/** CONTACT_EMAIL (or the default) when it is a safe bare address, else null (the form is off). */
export function contactAddress(env: Env): string | null {
  const value = env.CONTACT_EMAIL?.trim() || DEFAULT_CONTACT_EMAIL;
  return isHeaderSafeAddress(value) ? value : null;
}

/**
 * The form works only with email flows on, a provider, a valid inbox address and the
 * bot check (a lost TURNSTILE_SECRET turns the form off rather than open it to
 * scripts). The tests' in-memory capture is the one exception.
 */
export function contactEnabled(env: Env): boolean {
  const botCheck = turnstileSiteKey(env) !== null || env.EMAIL_TEST_CAPTURE === "1";
  return emailFlowsEnabled(env) && activeProvider(env) !== null && contactAddress(env) !== null && botCheck;
}

/** GET /api/contact/config */
export function contactConfig(env: Env): Response {
  return json({ enabled: contactEnabled(env), turnstile_site_key: turnstileSiteKey(env) });
}

/** The 429 of the per-IP limit (index.ts), worded for the form. */
export function contactTooManyRequests(): Response {
  return json(
    { error: "Too many messages in a short time. Please wait a minute and try again.", code: "rate_limited" },
    { status: 429, headers: { "retry-after": "60" } },
  );
}

function unavailable(): Response {
  return json({ error: UNAVAILABLE, code: "contact_unavailable" }, { status: 503 });
}

// C0 and C1 controls except the newline (tabs become spaces first), zero-width and
// direction-changing characters, and the byte-order mark.
const INVISIBLE = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F​-‏‪-‮⁠-⁩﻿]/g;

/** The message as it is sent: NFC, \n line ends, no control or invisible characters, trimmed. */
export function cleanMessage(raw: string): string {
  return raw.normalize("NFC").replace(/\r\n?/g, "\n").replace(/\t/g, " ").replace(INVISIBLE, "").trim();
}

interface ContactInput {
  email: string;
  message: string;
  name: string | null;
}

function validate(body: Record<string, unknown>): ContactInput {
  const rawEmail = body.email;
  if (typeof rawEmail !== "string" || !rawEmail.trim()) throw new HttpError(400, "Please enter your email address.");
  const email = rawEmail.trim();
  // The address becomes the Reply-To header: the strict check refuses anything that
  // could add a header or a second recipient (CR/LF, commas, angle brackets, quotes).
  if (email.length > 254 || !EMAIL_RE.test(email) || !isHeaderSafeAddress(email)) {
    throw new HttpError(400, "Please enter a valid email address.");
  }

  if (typeof body.message !== "string") throw new HttpError(400, "Please write a message.");
  const message = cleanMessage(body.message);
  if (message.length < MESSAGE_MIN) throw new HttpError(400, `Please write a little more (at least ${MESSAGE_MIN} characters).`);
  if (message.length > MESSAGE_MAX) throw new HttpError(400, `The message is too long (at most ${MESSAGE_MAX} characters).`);

  let name: string | null = null;
  if (body.name !== undefined && body.name !== null) {
    if (typeof body.name !== "string") throw new HttpError(400, "The name must be text.");
    if (body.name.trim().length > NAME_MAX) throw new HttpError(400, `The name is too long (at most ${NAME_MAX} characters).`);
    // Letters, digits, spaces and . - ' only; a name cannot look like a link.
    name = safePersonName(body.name, NAME_MAX);
  }
  return { email, message, name };
}

function composeContact(to: string, input: ContactInput, pageHost: string): EmailMessage {
  const text = [
    `Name: ${input.name ?? "(not given)"}`,
    `Email: ${input.email}`,
    `Page: ${pageHost}`,
    `Sent: ${utcTime(Date.now())}`,
    "",
    input.message,
    "",
    "--",
    `Sent from the contact form on ${pageHost}. Reply to this email to answer: Reply-To is the address above.`,
  ].join("\n");
  return { to, subject: CONTACT_SUBJECT, text, replyTo: input.email };
}

/** POST /api/contact */
export async function submitContact(req: Request, env: Env): Promise<Response> {
  const to = contactAddress(env);
  if (!to || !contactEnabled(env)) return unavailable();

  const body = await readJson<Record<string, unknown>>(req, BODY_MAX_BYTES);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "Expected a JSON object");
  const input = validate(body);
  await requireTurnstile(env, req, body.turnstile_token, "contact");

  // Per visitor address, whatever the IP; after the bot check, so filling someone
  // else's daily slots costs a solved challenge each.
  if (!(await claimRecipientSlot(env, input.email, "contact", CONTACT_PER_ADDRESS_DAILY))) {
    return json(
      {
        error: "You have sent several messages today. We will answer those first; for anything urgent, write to us by email.",
        code: "rate_limited",
      },
      { status: 429 },
    );
  }

  try {
    await sendEmail(env, composeContact(to, input, new URL(req.url).hostname), "contact");
  } catch (e) {
    sendFailure(e); // logs the error message only (the cap is logged by lib/email.ts)
    return unavailable();
  }
  return json({ ok: true });
}
