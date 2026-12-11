// Sending email (password reset and verification links, routes/email.ts).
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
//               EMAIL_REPLY_TO (optional).
// Each provider is one small function; swapping one (Cloudflare Email Sending is the
// fallback) means adding a function to PROVIDERS.
//
// Emails are plain text first (html is optional), short, with no tracking. Subjects
// are fixed text (at least 10 characters) and never carry personal data.
import type { Env } from "../env.ts";

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

type Provider = (env: Env, msg: EmailMessage) => Promise<void>;

const OUTBOX_KEY = "__naykitEmailOutbox";
const OUTBOX_MAX = 50;

/** The "test" provider's capture, newest last (on globalThis: one per isolate). */
export function capturedEmails(): EmailMessage[] {
  const g = globalThis as unknown as Record<string, EmailMessage[] | undefined>;
  return (g[OUTBOX_KEY] ??= []);
}

const testProvider: Provider = async (_env, msg) => {
  const box = capturedEmails();
  box.push(msg);
  if (box.length > OUTBOX_MAX) box.splice(0, box.length - OUTBOX_MAX);
};

/** "Naykit <no-reply@naykit.com>" or a bare address -> { email, name? }. */
export function parseAddress(value: string): { email: string; name?: string } {
  const m = /^\s*(.*?)\s*<([^<>\s]+@[^<>\s]+)>\s*$/.exec(value);
  if (m) return m[1] ? { email: m[2], name: m[1].replace(/^"|"$/g, "") } : { email: m[2] };
  return { email: value.trim() };
}

const SCALEWAY_URL = "https://api.scaleway.com/transactional-email/v1alpha1/regions/fr-par/emails";

const scalewayProvider: Provider = async (env, msg) => {
  if (!env.EMAIL_API_KEY || !env.EMAIL_PROJECT_ID || !env.EMAIL_FROM) {
    throw new Error("email: EMAIL_API_KEY, EMAIL_PROJECT_ID and EMAIL_FROM are required for scaleway");
  }
  const res = await fetch(SCALEWAY_URL, {
    method: "POST",
    headers: { "X-Auth-Token": env.EMAIL_API_KEY, "content-type": "application/json" },
    body: JSON.stringify({
      project_id: env.EMAIL_PROJECT_ID,
      from: parseAddress(env.EMAIL_FROM),
      to: [{ email: msg.to }],
      subject: msg.subject,
      text: msg.text,
      ...(msg.html ? { html: msg.html } : {}),
      ...(env.EMAIL_REPLY_TO?.trim()
        ? { additional_headers: [{ key: "Reply-To", value: env.EMAIL_REPLY_TO.trim() }] }
        : {}),
    }),
    signal: AbortSignal.timeout(10_000),
  });
  // The response body is not logged: a provider may echo the message back.
  if (!res.ok) throw new Error(`email: provider answered ${res.status}`);
};

const PROVIDERS: Record<string, Provider> = { test: testProvider, scaleway: scalewayProvider };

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

/**
 * Sends one email. With no provider configured nothing is sent and a warning is logged
 * (metadata only). Throws when the provider is unknown or refuses; callers on public
 * routes use sendEmailQuietly (the answer must not depend on it).
 */
export async function sendEmail(env: Env, msg: EmailMessage): Promise<void> {
  const name = activeProvider(env);
  if (!name) {
    console.warn(`email not sent (EMAIL_PROVIDER is not set): "${msg.subject}"`);
    return;
  }
  const provider = PROVIDERS[name];
  if (!provider) throw new Error(`email: unknown EMAIL_PROVIDER "${name}"`);
  await provider(env, msg);
}

/**
 * Sends without failing the caller: errors are logged by message only (never the
 * email). For ctx.waitUntil() on routes whose answer must not reveal anything.
 */
export async function sendEmailQuietly(env: Env, msg: EmailMessage): Promise<void> {
  try {
    await sendEmail(env, msg);
  } catch (e) {
    console.error("email not sent:", e instanceof Error ? e.message : "unknown error");
  }
}
