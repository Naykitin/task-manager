// Getting-started emails, package 2 (EMAIL_FLOWS + ONBOARDING_EMAILS, lib/flags.ts;
// legal register item 29). They explain the free product the person already has: no plan,
// price, upgrade or other offer, no tracking, plain text with the same text as simple HTML.
//
//   welcome          once per login, right after its address is confirmed: the verify
//                    link, a password reset (it proves the mailbox), "Continue with
//                    Google" (a new account, or Google connected to an existing one).
//                    The hourly cron is the backstop: a send the daily cap refused, or a
//                    confirmation it did not see. Only within WELCOME_WINDOW_MS of the
//                    confirmation and for logins younger than WELCOME_MAX_LOGIN_AGE_DAYS,
//                    so an old account that confirms late is not "welcomed".
//   getting_started  once, from the hourly cron, FOLLOW_UP_AFTER_DAYS after the welcome
//                    (not later than FOLLOW_UP_LATEST_DAYS), only while the person has not
//                    done the basics (a task of their own, time tracked, an AI assistant
//                    connected); it lists only the steps still missing.
//
// Who: account owners (users.account_id IS NULL), i.e. the people who signed up
// themselves. Members and viewers never get them: their login was created by an owner
// with an address the owner typed, they already get "You were added to a Naykit account",
// and their relationship is with the owner (the soft opt-in of LSSI art. 21.2, if these
// emails ever count as commercial, would not cover them). There is no way for a member to
// sign up on their own: whoever signs up is an owner.
//
// Only to a confirmed address, only while email_prefs.onboarding_tips is on (opt-in: ticked at sign-up or in Settings;
// both emails carry a one-click opt-out with List-Unsubscribe headers, and Settings >
// Notifications has the switch), within the global daily cap of kind "onboarding" and the
// per-address cap of lib/notifications.ts. A deleted login has no row: nothing is sent.
//
// Sent once: users.welcome_email_at / getting_started_email_at are claimed by one
// conditional UPDATE before the send, so racing paths (the verify route and a cron run)
// never send twice. A send the daily cap refused, or that the per-address cap or a
// switched-off flag skipped, gives the claim back (a later run tries again, within the
// windows above); a provider failure keeps it (never twice, at worst never).
//
// Quiet like lib/notifications.ts: never throws into a request, logs no address.
import type { Env } from "../env.ts";
import { GETTING_STARTED } from "../routes/auth.ts";
import { onboardingEmailsEnabled } from "./flags.ts";
import { appOrigin, compose, deliver, supportAt, unsubscribeToken } from "./notifications.ts";
import type { EmailMessage } from "./email.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
/** The welcome goes out at most this long after the address was confirmed. */
export const WELCOME_WINDOW_MS = 2 * DAY_MS;
/** Logins older than this get no welcome, even when they confirm now. */
export const WELCOME_MAX_LOGIN_AGE_DAYS = 30;
/** The follow-up comes this long after the welcome... */
export const FOLLOW_UP_AFTER_DAYS = 3;
/** ...and never later than this (a cron outage must not send it weeks late). */
export const FOLLOW_UP_LATEST_DAYS = 10;
/** Emails per cron run and type; the rest wait for the next hour. */
const BATCH = 100;

export const WELCOME_SUBJECT = "Welcome to Naykit";
export const FOLLOW_UP_SUBJECT = "Getting started with Naykit";

const iso = (ms: number) => new Date(ms).toISOString();

// ---- Texts --------------------------------------------------------------------------

/** The welcome: what Naykit does and three first steps. */
export function welcomeBody(origin: string): string[] {
  return [
    "Your email address is confirmed. Welcome to Naykit!",
    "",
    "Naykit is a Kanban board with a time tracker built in: plan your work in columns,",
    "track time on each task, and see your hours in the timesheet.",
    "",
    "Three first steps:",
    "",
    "1. Add your tasks. Your first board is ready: press + Add task in any column.",
    "",
    "2. Start a timer. Press the play button on a task card, and stop it when you are done.",
    "   Your hours show up in Timesheet.",
    "",
    "3. Connect your AI assistant. Claude, ChatGPT, Gemini, Cursor or any MCP client can",
    "   read and update your boards, tasks and timers for you: Settings > Integrations >",
    "   Copy setup prompt, then paste it to your assistant.",
    "",
    `Open Naykit: ${origin}`,
    "",
    'The "Getting started" card on your board has these steps and a few more. If you have',
    "not tried them in a few days, we will send you one more email with tips, and that is all.",
  ];
}

export interface Basics {
  /** A task of their own (not only the "Getting started" card). */
  tasked: boolean;
  /** Any time entry. */
  tracked: boolean;
  /** An API key or an OAuth app (AI assistant over MCP), even one revoked since. */
  ai: boolean;
}

/** The follow-up: only the steps still missing. */
export function followUpBody(env: Env, origin: string, done: Basics): string[] {
  const steps: string[] = [];
  if (!done.tasked) {
    steps.push("- Add your first task: open your board and press + Add task in any column.");
  }
  if (!done.tracked) {
    steps.push(
      "- Track time: press the play button on a task card. Your hours show up in Timesheet,",
      "  and time you forgot to track can be added by hand in the task's time log.",
    );
  }
  if (!done.ai) {
    steps.push(
      "- Let your AI assistant do the busywork: Settings > Integrations > Copy setup prompt, then",
      "  paste it to Claude Code, Codex, Gemini CLI, Cursor or another agent. Using claude.ai or",
      "  ChatGPT? Settings > Integrations shows how to add Naykit there.",
    );
  }
  return [
    "A few days ago you set up your Naykit account. In case you have not had time to look",
    "around yet, here is where to start:",
    "",
    ...steps.flatMap((s, i) => (i > 0 && s.startsWith("- ") ? ["", s] : [s])),
    "",
    `Open Naykit: ${origin}`,
    "",
    `Questions or something missing? Write to Naykit support${supportAt(env)}.`,
    "This is the last getting-started email: we will not send more.",
  ];
}

async function message(env: Env, origin: string, userId: string, to: string, kind: "welcome" | "follow_up", done?: Basics): Promise<EmailMessage> {
  const token = await unsubscribeToken(env, userId, "onboarding_tips");
  return kind === "welcome"
    ? compose(env, origin, to, WELCOME_SUBJECT, welcomeBody(origin), {
        reason: "you confirmed the email address of your new Naykit account",
        unsubscribe: { type: "onboarding_tips", token },
      }, { html: true })
    : compose(env, origin, to, FOLLOW_UP_SUBJECT, followUpBody(env, origin, done!), {
        reason: "getting-started emails are on for your Naykit account",
        unsubscribe: { type: "onboarding_tips", token },
      }, { html: true });
}

// ---- Welcome ----------------------------------------------------------------------------

/** Owners whose welcome is due: confirmed lately, never welcomed, the switch on. */
const WELCOME_DUE = `
  SELECT u.id, u.email FROM users u LEFT JOIN email_prefs p ON p.user_id = u.id
   WHERE u.account_id IS NULL
     AND u.email_verified_at IS NOT NULL AND u.email_verified_at > ?1
     AND u.created_at > ?2
     AND u.welcome_email_at IS NULL
     AND COALESCE(p.onboarding_tips, 0) = 1`;

/** Claims, sends and settles one welcome. True when it went out. */
async function sendWelcomeTo(env: Env, origin: string, user: { id: string; email: string }, now: number): Promise<boolean> {
  const claim = await env.DB.prepare("UPDATE users SET welcome_email_at = ? WHERE id = ? AND welcome_email_at IS NULL")
    .bind(iso(now), user.id)
    .run();
  if (!claim.meta.changes) return false;
  const outcome = await deliver(env, "onboarding", await message(env, origin, user.id, user.email, "welcome"), { topic: "onboarding" });
  if (outcome === "capped" || outcome === "skipped") {
    await env.DB.prepare("UPDATE users SET welcome_email_at = NULL WHERE id = ? AND welcome_email_at = ?").bind(user.id, iso(now)).run();
  }
  return outcome === "sent";
}

const welcomeBounds = (now: number) => [iso(now - WELCOME_WINDOW_MS), iso(now - WELCOME_MAX_LOGIN_AGE_DAYS * DAY_MS)];

/**
 * The welcome for one login, right after something confirmed its address (call it after
 * the confirmation is written; inBackground). Does nothing when it is not due (a member,
 * not confirmed, already welcomed, switched off, flags off). Never throws.
 */
export async function sendWelcomeIfDue(env: Env, userId: string, req?: Request): Promise<void> {
  try {
    if (!onboardingEmailsEnabled(env)) return;
    const origin = appOrigin(env, req);
    if (!origin) return;
    const now = Date.now();
    const user = await env.DB.prepare(`${WELCOME_DUE} AND u.id = ?3`)
      .bind(...welcomeBounds(now), userId)
      .first<{ id: string; email: string }>();
    if (user) await sendWelcomeTo(env, origin, user, now);
  } catch (e) {
    console.error("welcome email not sent:", e instanceof Error ? e.message : "unknown error");
  }
}

// ---- The hourly job ---------------------------------------------------------------------

/**
 * Hourly (scheduled.ts NOTIFY_CRON): welcomes still due, then follow-ups due. Returns how
 * many of each went out. Does nothing unless both flags are on.
 */
export async function runOnboardingEmails(env: Env, now = Date.now()): Promise<{ welcome: number; followUp: number }> {
  const sent = { welcome: 0, followUp: 0 };
  if (!onboardingEmailsEnabled(env)) return sent;
  const origin = appOrigin(env);
  if (!origin) return sent;

  const { results: welcomes } = await env.DB.prepare(`${WELCOME_DUE} ORDER BY u.email_verified_at LIMIT ?3`)
    .bind(...welcomeBounds(now), BATCH)
    .all<{ id: string; email: string }>();
  for (const u of welcomes) if (await sendWelcomeTo(env, origin, u, now)) sent.welcome += 1;

  // The basics are checked in SQL, so owners who did everything never fill a batch.
  const { results: due } = await env.DB.prepare(
    `SELECT id, email, tasked, tracked, ai FROM (
       SELECT u.id, u.email, u.welcome_email_at,
              EXISTS (SELECT 1 FROM tasks t JOIN columns c ON c.id = t.column_id JOIN boards b ON b.id = c.board_id
                       WHERE b.user_id = u.id AND t.title <> ?3) AS tasked,
              EXISTS (SELECT 1 FROM time_entries e WHERE e.user_id = u.id) AS tracked,
              (EXISTS (SELECT 1 FROM api_keys k WHERE k.user_id = u.id)
               OR EXISTS (SELECT 1 FROM oauth_tokens o WHERE o.user_id = u.id AND o.scopes <> 'app')) AS ai
         FROM users u LEFT JOIN email_prefs p ON p.user_id = u.id
        WHERE u.account_id IS NULL
          AND u.email_verified_at IS NOT NULL
          AND u.welcome_email_at IS NOT NULL AND u.welcome_email_at <= ?1 AND u.welcome_email_at > ?2
          AND u.getting_started_email_at IS NULL
          AND COALESCE(p.onboarding_tips, 0) = 1)
      WHERE NOT (tasked AND tracked AND ai)
      ORDER BY welcome_email_at
      LIMIT ?4`,
  )
    .bind(iso(now - FOLLOW_UP_AFTER_DAYS * DAY_MS), iso(now - FOLLOW_UP_LATEST_DAYS * DAY_MS), GETTING_STARTED.title, BATCH)
    .all<{ id: string; email: string; tasked: number; tracked: number; ai: number }>();

  for (const u of due) {
    const claim = await env.DB.prepare(
      "UPDATE users SET getting_started_email_at = ? WHERE id = ? AND getting_started_email_at IS NULL",
    )
      .bind(iso(now), u.id)
      .run();
    if (!claim.meta.changes) continue;
    const done: Basics = { tasked: u.tasked === 1, tracked: u.tracked === 1, ai: u.ai === 1 };
    const outcome = await deliver(env, "onboarding", await message(env, origin, u.id, u.email, "follow_up", done), {
      topic: "onboarding",
    });
    if (outcome === "sent") sent.followUp += 1;
    if (outcome === "capped" || outcome === "skipped") {
      await env.DB.prepare("UPDATE users SET getting_started_email_at = NULL WHERE id = ? AND getting_started_email_at = ?")
        .bind(u.id, iso(now))
        .run();
    }
  }
  return sent;
}
