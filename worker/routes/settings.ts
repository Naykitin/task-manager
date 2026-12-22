import { browserRequired } from "../nativeAuth.ts";
import type { Env } from "../env.ts";
import { encryptSecret, encryptionAvailable, openSecret } from "../lib/secretbox.ts";
import type { PomodoroSettings } from "../../shared/types.ts";
import { HttpError, json, readJson } from "../util.ts";
import type { Identity } from "../auth.ts";
import { can, requireCan } from "../permissions.ts";

// Settings, split by who they belong to:
//  - ACCOUNT-wide (stored on the owner's row, only the owner changes them):
//    voice toggle, Anthropic API key. The owner pays for it and the Voice Inbox
//    works on the account's data.
//  - PERSONAL (each person's own row): timer auto-stop and Pomodoro timings.

interface SettingsRow {
  voice_enabled: number;
  members_see_money: number;
  members_see_activity: number;
  auto_stop_hours: number;
  parallel_timers: number;
  anthropic_key_enc: string | null;
  anthropic_key_last4: string | null;
  pomo_focus_min: number;
  pomo_short_min: number;
  pomo_long_min: number;
  pomo_long_every: number;
  pomo_auto_start: number;
}

const POMO_DEFAULTS = {
  pomo_focus_min: 25,
  pomo_short_min: 5,
  pomo_long_min: 15,
  pomo_long_every: 4,
  pomo_auto_start: 0,
};

// Whole-number ranges (match the CHECK constraints in migration 0010).
const POMO_RANGES: Record<string, [number, number]> = {
  focus_min: [1, 180],
  short_min: [1, 60],
  long_min: [1, 120],
  long_every: [2, 12],
};

async function loadRow(env: Env, userId: string): Promise<SettingsRow> {
  const row = await env.DB.prepare(
    `SELECT voice_enabled, members_see_money, members_see_activity, auto_stop_hours, parallel_timers, anthropic_key_enc, anthropic_key_last4,
            pomo_focus_min, pomo_short_min, pomo_long_min, pomo_long_every, pomo_auto_start
       FROM user_settings WHERE user_id = ?`,
  )
    .bind(userId)
    .first<SettingsRow>();
  return (
    row ?? {
      voice_enabled: 0,
      members_see_money: 0,
      members_see_activity: 1,
      auto_stop_hours: 0,
      parallel_timers: 0,
      anthropic_key_enc: null,
      anthropic_key_last4: null,
      ...POMO_DEFAULTS,
    }
  );
}

function pomodoroView(row: SettingsRow): PomodoroSettings {
  return {
    focus_min: row.pomo_focus_min,
    short_min: row.pomo_short_min,
    long_min: row.pomo_long_min,
    long_every: row.pomo_long_every,
    auto_start: row.pomo_auto_start === 1,
  };
}

export async function getPomodoroSettings(env: Env, userId: string): Promise<PomodoroSettings> {
  return pomodoroView(await loadRow(env, userId));
}

export async function isVoiceEnabled(env: Env, userId: string): Promise<boolean> {
  return (await loadRow(env, userId)).voice_enabled === 1;
}

export async function isParallelTimersEnabled(env: Env, userId: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT parallel_timers FROM user_settings WHERE user_id = ?")
    .bind(userId)
    .first<{ parallel_timers: number }>();
  return row?.parallel_timers === 1;
}

/**
 * The account's own saved Anthropic key, or null. There is deliberately no
 * server-wide fallback: with open registration it would let any new owner spend
 * the service operator's key.
 */
export async function resolveAnthropicKey(
  env: Env,
  userId: string,
): Promise<{ key: string; source: "user" } | null> {
  const row = await loadRow(env, userId);
  if (!row.anthropic_key_enc) return null;
  const opened = await openSecret(env, userId, row.anthropic_key_enc);
  if (!opened) return null;
  if (opened.needsReencrypt) {
    // Made with the previous key (a rotation is under way): store it with the current one,
    // only if the row still holds what was just read. Best effort: the key opened, so the
    // feature works even if this write fails (or the current secret is missing).
    try {
      const fresh = await encryptSecret(env, userId, opened.plain);
      await env.DB.prepare("UPDATE user_settings SET anthropic_key_enc = ? WHERE user_id = ? AND anthropic_key_enc = ?")
        .bind(fresh, userId, row.anthropic_key_enc)
        .run();
    } catch (e) {
      console.error("re-encrypting a saved key failed:", e instanceof Error ? e.message : e);
    }
  }
  return { key: opened.plain, source: "user" };
}

/** Upserts one or more columns of the user's settings row. */
async function upsert(env: Env, userId: string, patch: Record<string, unknown>): Promise<void> {
  const cols = Object.keys(patch);
  await env.DB.prepare(
    `INSERT INTO user_settings (user_id, ${cols.join(", ")}, updated_at)
     VALUES (?, ${cols.map(() => "?").join(", ")}, ?)
     ON CONFLICT(user_id) DO UPDATE SET ${cols.map((c) => `${c} = excluded.${c}`).join(", ")},
       updated_at = excluded.updated_at`,
  )
    .bind(userId, ...cols.map((c) => patch[c]), new Date().toISOString())
    .run();
}

async function view(env: Env, who: Identity) {
  const mine = await loadRow(env, who.actorId);
  const isOwner = can(who, "account:manage");
  const shared = isOwner ? mine : await loadRow(env, who.accountId);
  const resolved = await resolveAnthropicKey(env, who.accountId);
  return {
    // Voice Inbox is not available to viewers, whatever the account setting.
    voice_enabled: can(who, "voice") && shared.voice_enabled === 1,
    // Only the owner sees (and changes) the switch.
    ...(isOwner
      ? { members_see_money: shared.members_see_money === 1, members_see_activity: shared.members_see_activity === 1 }
      : {}),
    auto_stop_hours: mine.auto_stop_hours,
    parallel_timers: mine.parallel_timers === 1,
    pomodoro: pomodoroView(mine),
    anthropic: {
      configured: resolved !== null,
      source: resolved?.source ?? null,
      // Members only see the status, never any part of the owner's key.
      last4: isOwner && resolved ? shared.anthropic_key_last4 : null,
    },
    encryption_available: encryptionAvailable(env),
  };
}

/** GET /api/settings */
export async function getSettings(who: Identity, env: Env): Promise<Response> {
  return json(await view(env, who));
}

/** PATCH /api/settings - { voice_enabled?, auto_stop_hours?, pomodoro? } */
export async function updateSettings(req: Request, who: Identity, env: Env): Promise<Response> {
  const body = await readJson<{
    voice_enabled?: unknown;
    members_see_money?: unknown;
    members_see_activity?: unknown;
    auto_stop_hours?: unknown;
    parallel_timers?: unknown;
    pomodoro?: Record<string, unknown>;
  }>(req);
  // What members may see is access: a native app's token must not widen it.
  if (who.nativeGrantId && (body.members_see_money !== undefined || body.members_see_activity !== undefined)) {
    throw browserRequired();
  }
  const shared: Record<string, unknown> = {}; // account-wide, owner only
  const patch: Record<string, unknown> = {}; // personal
  if (body.voice_enabled !== undefined) {
    requireCan(who, "account:manage");
    if (typeof body.voice_enabled !== "boolean") {
      throw new HttpError(400, "voice_enabled must be true or false");
    }
    if (body.voice_enabled && !(await resolveAnthropicKey(env, who.accountId))) {
      throw new HttpError(400, "Add your Anthropic API key to use voice input");
    }
    shared.voice_enabled = body.voice_enabled ? 1 : 0;
  }
  if (body.members_see_money !== undefined) {
    requireCan(who, "account:manage");
    if (typeof body.members_see_money !== "boolean") {
      throw new HttpError(400, "members_see_money must be true or false");
    }
    shared.members_see_money = body.members_see_money ? 1 : 0;
  }
  if (body.members_see_activity !== undefined) {
    requireCan(who, "account:manage");
    if (typeof body.members_see_activity !== "boolean") {
      throw new HttpError(400, "members_see_activity must be true or false");
    }
    shared.members_see_activity = body.members_see_activity ? 1 : 0;
  }
  if (body.auto_stop_hours !== undefined) {
    const h = body.auto_stop_hours;
    if (typeof h !== "number" || !Number.isInteger(h) || h < 0 || h > 72) {
      throw new HttpError(400, "auto_stop_hours must be a whole number from 0 to 72");
    }
    patch.auto_stop_hours = h;
  }
  if (body.parallel_timers !== undefined) {
    if (typeof body.parallel_timers !== "boolean") {
      throw new HttpError(400, "parallel_timers must be true or false");
    }
    patch.parallel_timers = body.parallel_timers ? 1 : 0;
  }
  if (body.pomodoro !== undefined) {
    const p = body.pomodoro;
    if (typeof p !== "object" || p === null) throw new HttpError(400, "pomodoro must be an object");
    for (const [key, [min, max]] of Object.entries(POMO_RANGES)) {
      const v = p[key];
      if (v === undefined) continue;
      if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
        throw new HttpError(400, `${key} must be a whole number from ${min} to ${max}`);
      }
      patch[`pomo_${key}`] = v;
    }
    if (p.auto_start !== undefined) {
      if (typeof p.auto_start !== "boolean") throw new HttpError(400, "auto_start must be true or false");
      patch.pomo_auto_start = p.auto_start ? 1 : 0;
    }
  }
  if (Object.keys(shared).length + Object.keys(patch).length === 0) {
    throw new HttpError(400, "Nothing to update");
  }
  if (Object.keys(shared).length) await upsert(env, who.accountId, shared);
  if (Object.keys(patch).length) await upsert(env, who.actorId, patch);
  return json(await view(env, who));
}

/** Asks Anthropic whether the key is accepted. Only a definite rejection fails. */
async function keyIsRejected(key: string): Promise<boolean> {
  try {
    const res = await fetch("https://api.anthropic.com/v1/models?limit=1", {
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01" },
    });
    return res.status === 401 || res.status === 403;
  } catch {
    return false; // network hiccup: do not block saving
  }
}

/** PUT /api/settings/anthropic-key - { key } (stored encrypted, never returned). */
export async function saveAnthropicKey(req: Request, who: Identity, env: Env): Promise<Response> {
  requireCan(who, "account:manage");
  const userId = who.accountId;
  const body = await readJson<{ key?: unknown }>(req);
  const key = typeof body.key === "string" ? body.key.trim() : "";
  if (!/^sk-ant-[A-Za-z0-9_-]{20,300}$/.test(key)) {
    throw new HttpError(400, "That does not look like an Anthropic API key (expected sk-ant-...)");
  }
  const encrypted = await encryptSecret(env, userId, key); // 503 if no server secret
  if (await keyIsRejected(key)) {
    throw new HttpError(400, "Anthropic rejected this key. Check that it is correct and active.");
  }
  await upsert(env, userId, { anthropic_key_enc: encrypted, anthropic_key_last4: key.slice(-4) });
  return json(await view(env, who));
}

/** DELETE /api/settings/anthropic-key */
export async function deleteAnthropicKey(who: Identity, env: Env): Promise<Response> {
  requireCan(who, "account:manage");
  await upsert(env, who.accountId, { anthropic_key_enc: null, anthropic_key_last4: null });
  return json(await view(env, who));
}
