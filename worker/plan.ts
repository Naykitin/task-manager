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
//
// The plan belongs to the ACCOUNT (the owner); members and viewers use it.
// Grants are written only by the operator CLI (scripts/admin). API keys keep
// the scopes their owner chose and are read-only while the account is on Free
// (effectiveScopes); the OAuth consent on Free offers and grants read only, so
// a token never widens without a new consent. Losing a plan
// never deletes anything: what exists stays readable and exportable; only
// creating more (and Pro-only screens) is refused.
// ---------------------------------------------------------------------------

export type Plan = "free" | "pro" | "team";

export type Feature =
  | "boards" // more than FREE_BOARD_LIMIT boards
  | "clients" // clients, rates and money
  | "members" // members and viewers
  | "reports" // Time -> Report, get_report
  | "budgets" // budgets on clients and boards
  | "api_write" // MCP / API keys / OAuth beyond read
  | "links"; // linking tasks (by hand, over MCP, or from Voice inbox proposals)

const RANK: Record<Plan, number> = { free: 0, pro: 1, team: 2 };

const NEEDS: Record<Feature, Plan> = {
  boards: "pro",
  clients: "pro",
  members: "pro",
  reports: "pro",
  budgets: "pro",
  api_write: "pro",
  links: "pro",
};

export const FREE_BOARD_LIMIT = 1;

/** Short names for error messages and the UI. */
const LABEL: Record<Feature, string> = {
  boards: "More than one board",
  clients: "Clients and rates",
  members: "Members",
  reports: "Reports",
  budgets: "Budgets",
  api_write: "Changes through AI assistants and the API",
  links: "Linking tasks",
};

/**
 * SQL expression (for a SELECT on `users u`) yielding the plan of u's account:
 * the best grant that is neither revoked nor expired, else 'free'.
 */
export const PLAN_SQL = `COALESCE((SELECT g.plan FROM plan_grants g
     WHERE g.account_id = COALESCE(u.account_id, u.id)
       AND g.revoked_at IS NULL
       AND (g.expires_at IS NULL OR g.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
     ORDER BY CASE g.plan WHEN 'team' THEN 2 WHEN 'pro' THEN 1 ELSE 0 END DESC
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
    throw new HttpError(403, `${LABEL[feature]} is part of Pro, which is invitation-only during the beta`, "plan_required");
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
