import type { Env } from "./env.ts";
import type { Identity } from "./auth.ts";
import { HttpError } from "./util.ts";

// ---------------------------------------------------------------------------
// The single source of truth for what each PLAN allows (permissions.ts is the
// one for roles). Routes and MCP tools call these helpers; nothing else
// compares plans.
//
//   planSql          - SQL for IDENTITY_COLUMNS: the account's best active grant
//   hasFeature       - does the caller's account plan include a feature
//   requirePlan      - 403 { code: "plan_required" } otherwise
//   requireBoardSlot - Free keeps to FREE_BOARD_LIMIT boards
//   requireClientSlot - Free keeps to FREE_CLIENT_LIMIT clients
//
// The plan belongs to the ACCOUNT (the owner); members and viewers use it.
// Grants are written only by the operator CLI (scripts/admin); paid subscriptions
// come from Paddle (lib/billing.ts). AI assistants
// (MCP, API keys, OAuth) work on every plan within the same limits as the app.
// Losing a plan
// never deletes anything: what exists stays readable and exportable; only
// creating more (and Pro-only screens) is refused.
// Buying Pro (routes/billing.ts) needs the owner's email confirmed, like adding
// people and client links: verification.ts requireVerifiedOwner.
// ---------------------------------------------------------------------------

export type Plan = "free" | "pro" | "team";

export type Feature =
  | "boards" // more than FREE_BOARD_LIMIT boards
  | "clients" // more than FREE_CLIENT_LIMIT clients
  | "members" // members and viewers
  | "reports" // Time -> Report, get_report
  | "budgets" // budgets on clients and boards
  | "links" // linking tasks (by hand, over MCP, or from Voice inbox proposals)
  | "client_links"; // the read-only client link (routes/share.ts)

const RANK: Record<Plan, number> = { free: 0, pro: 1, team: 2 };

const NEEDS: Record<Feature, Plan> = {
  boards: "pro",
  clients: "pro",
  members: "pro",
  reports: "pro",
  budgets: "pro",
  links: "pro",
  client_links: "pro",
};

export const FREE_BOARD_LIMIT = 1;
/** Free keeps one client, with its rate: enough to see what the work earns. */
export const FREE_CLIENT_LIMIT = 1;

/** Short names for error messages and the UI. */
const LABEL: Record<Feature, string> = {
  boards: "More than one board",
  clients: "More than one client",
  members: "Members",
  reports: "Reports",
  budgets: "Budgets",
  links: "Linking tasks",
  client_links: "Client links",
};

/**
 * SQL expression (for a SELECT on `users u`) yielding the plan of u's account:
 * the best grant that is neither revoked nor expired, else Pro while a paid
 * subscription is live (lib/billing.ts LIVE_SQL, the same statuses), else 'free'.
 */
export const PLAN_SQL = `COALESCE((SELECT g.plan FROM plan_grants g
     WHERE g.account_id = COALESCE(u.account_id, u.id)
       AND g.revoked_at IS NULL
       AND (g.expires_at IS NULL OR g.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
     ORDER BY CASE g.plan WHEN 'team' THEN 2 WHEN 'pro' THEN 1 ELSE 0 END DESC
     LIMIT 1), (SELECT 'pro' FROM billing_subscriptions bs
     WHERE bs.account_id = COALESCE(u.account_id, u.id) AND bs.status IN ('active', 'trialing', 'past_due')
     LIMIT 1), 'free')`;

/** Reads a plan from a row, failing closed to Free on anything unknown. */
export function parsePlan(v: unknown): Plan {
  return v === "pro" || v === "team" ? v : "free";
}

export function hasFeature(who: Pick<Identity, "plan">, feature: Feature): boolean {
  return RANK[who.plan] >= RANK[NEEDS[feature]];
}

/** Throws 403 with code "plan_required" unless the account's plan includes `feature`. */
export function requirePlan(who: Pick<Identity, "plan">, feature: Feature): void {
  if (!hasFeature(who, feature)) {
    throw new HttpError(403, `${LABEL[feature]} is part of Pro`, "plan_required");
  }
}

/** Free accounts keep to FREE_BOARD_LIMIT boards; `adding` is how many a request creates. */
export async function requireBoardSlot(env: Env, who: Identity, adding = 1): Promise<void> {
  if (hasFeature(who, "boards")) return;
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM boards WHERE user_id = ?")
    .bind(who.accountId)
    .first<{ n: number }>();
  if ((row?.n ?? 0) + adding > FREE_BOARD_LIMIT) requirePlan(who, "boards");
}

/**
 * Storage caps per account (all boards together), so one account (or an agent in a loop)
 * cannot fill the shared database. They apply on every plan; Pro raises them.
 */
export const TASK_LIMIT: Record<Plan, number> = { free: 2_000, pro: 50_000, team: 50_000 };
export const VOICE_NOTE_LIMIT: Record<Plan, number> = { free: 200, pro: 5_000, team: 5_000 };

/**
 * SQL: the number of tasks in account `?`. Sums the per-board counts kept by triggers
 * (migrations/0034_board_task_counts.sql), so it reads one row per board, not every task.
 */
export const ACCOUNT_TASK_COUNT = `(SELECT COALESCE(SUM(qb.task_count), 0) FROM boards qb WHERE qb.user_id = ?)`;

/** Passed to buildInsertTaskStmt on the first task of a write: the cap is checked again inside it. */
export interface TaskQuota {
  accountId: string;
  limit: number;
  /** How many tasks the whole write adds. */
  adding: number;
}

export function taskLimitError(who: Pick<Identity, "plan">): HttpError {
  const limit = TASK_LIMIT[who.plan];
  return new HttpError(
    403,
    who.plan === "free"
      ? `A Free account can have at most ${limit.toLocaleString("en")} tasks. Delete tasks you no longer need, or ask about Pro.`
      : `An account can have at most ${limit.toLocaleString("en")} tasks. Delete tasks you no longer need.`,
    "task_limit",
  );
}

/**
 * The quota for a guarded insert, with no read of its own: the insert counts once and,
 * past the cap, fails and is reported as taskLimitError (isTaskLimitViolation). Counting
 * the account is cheap (one row per board) but still a read, so writes count only there.
 */
export function taskQuota(who: Identity, adding: number): TaskQuota {
  return { accountId: who.accountId, limit: TASK_LIMIT[who.plan], adding };
}

/** Room for `adding` more tasks, or 403 (the CSV import, whose preview must say so). */
export async function requireTaskSlots(env: Env, who: Identity, adding: number): Promise<TaskQuota> {
  const limit = TASK_LIMIT[who.plan];
  const row = await env.DB.prepare(`SELECT ${ACCOUNT_TASK_COUNT} AS n`).bind(who.accountId).first<{ n: number }>();
  if ((row?.n ?? 0) + adding > limit) throw taskLimitError(who);
  return { accountId: who.accountId, limit, adding };
}

/**
 * The guarded insert (buildInsertTaskStmt with a quota) fails on purpose with a NOT NULL
 * error when the cap was passed meanwhile, which rolls back the whole batch.
 */
export function isTaskLimitViolation(e: unknown): boolean {
  return /NOT NULL constraint failed: tasks\.column_id/.test(e instanceof Error ? e.message : String(e));
}

/** Free accounts keep to FREE_CLIENT_LIMIT clients (archived ones count: they keep their history). */
export async function requireClientSlot(env: Env, who: Identity): Promise<void> {
  if (hasFeature(who, "clients")) return;
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM clients WHERE user_id = ?")
    .bind(who.accountId)
    .first<{ n: number }>();
  if ((row?.n ?? 0) + 1 > FREE_CLIENT_LIMIT) requirePlan(who, "clients");
}

