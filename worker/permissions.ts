import type { Identity, Role } from "./auth.ts";
import type { Scope } from "./apikeys.ts";
import { HttpError } from "./util.ts";

// ---------------------------------------------------------------------------
// The single source of truth for what each role may do and see. Routes, MCP
// tools and guards call these helpers; nothing else compares roles.
//
//   can / requireCan      - actions (writes, admin)
//   visibleBoards         - SQL fragment: which boards a caller may read
//   visibleClients        - SQL fragment: which clients a caller may read
//   effectiveScopes       - what an API key / OAuth token may do for its role
//   redactMoney           - strips rate / amount fields from money responses
//
// Reading is allowed for every role. Viewers and members can be narrowed to a
// list of clients (clientScope 'selected'); visibleBoards / visibleClients cut
// the data down, and the assert* guards in db.ts turn the rest into 404s.
// ---------------------------------------------------------------------------

export type Action =
  | "content:write" // create/edit boards, columns, tasks, checklists, links, moves
  | "content:delete" // delete columns, tasks, checklist items
  | "board:delete"
  | "board:private" // make a board private (owner only) or shared again
  | "client:manage" // create/edit/archive/delete clients, change rates
  | "client:share" // the read-only client link (owner only: it shows the account's work outside)
  | "budget:manage" // set budgets on clients and boards (money: owner only)
  | "time:track" // own timer, Pomodoro, manual entries, CSV import
  | "time:edit_any" // edit/delete other people's time entries
  | "voice"
  | "billing:manage" // buy, manage and see the paid plan (owner only)
  | "account:manage"; // members, shared settings, members_see_money

const ALLOWED: Record<Role, ReadonlySet<Action>> = {
  owner: new Set<Action>([
    "content:write",
    "content:delete",
    "board:delete",
    "board:private",
    "client:manage",
    "client:share",
    "budget:manage",
    "time:track",
    "time:edit_any",
    "voice",
    "billing:manage",
    "account:manage",
  ]),
  member: new Set<Action>(["content:write", "content:delete", "time:track", "voice"]),
  viewer: new Set<Action>(),
};

export function can(who: Identity, action: Action): boolean {
  // The Voice Inbox is one account-wide list of transcripts, not tied to a client:
  // a login limited to some clients would read everyone's notes.
  if (action === "voice" && isNarrowed(who)) return false;
  return ALLOWED[who.role].has(action);
}

/**
 * A member while the owner hides colleagues' activity: hour figures (timesheet, report,
 * task totals) count only their own time, so totals minus their own hours cannot reveal
 * a colleague's. Viewers keep the account's figures (that is what they are shown);
 * budgets stay account-wide (spending against a budget is the team's).
 */
export function ownHoursOnly(who: Identity): boolean {
  return who.role === "member" && !who.seesActivity;
}

/** Throws 403 unless the caller may perform `action`. */
export function requireCan(who: Identity, action: Action): void {
  if (!can(who, action)) throw new HttpError(403, "You do not have permission to do this");
}

export interface SqlFilter {
  sql: string;
  binds: unknown[];
}

/**
 * WHERE-fragment selecting the boards `who` may read (alias defaults to `b`).
 * Owners: every board of the account. Everyone else never sees a private
 * board. Anyone with scope 'all': every other board. Viewers
 * and members with scope 'selected': only boards whose client is in their
 * viewer_clients list; an empty list and boards without a client match
 * nothing. A subquery (not an IN list) keeps the bind count constant and
 * makes list changes effective at once.
 */
export function visibleBoards(who: Identity, alias = "b"): SqlFilter {
  // A private board belongs to the owner alone: nobody else sees it, whatever their scope.
  const notPrivate = who.role === "owner" ? "" : ` AND ${alias}.private = 0`;
  if (isNarrowed(who)) {
    return {
      sql: `${alias}.user_id = ? AND ${alias}.client_id IN (SELECT vc.client_id FROM viewer_clients vc WHERE vc.user_id = ?)${notPrivate}`,
      binds: [who.accountId, who.actorId],
    };
  }
  return { sql: `${alias}.user_id = ?${notPrivate}`, binds: [who.accountId] };
}

/** WHERE-fragment selecting the clients `who` may read (alias defaults to `c`). */
export function visibleClients(who: Identity, alias = "c"): SqlFilter {
  if (isNarrowed(who)) {
    return {
      sql: `${alias}.user_id = ? AND ${alias}.id IN (SELECT vc.client_id FROM viewer_clients vc WHERE vc.user_id = ?)`,
      binds: [who.accountId, who.actorId],
    };
  }
  return { sql: `${alias}.user_id = ?`, binds: [who.accountId] };
}

/** True when the caller is limited to the clients in their viewer_clients list. */
export function isNarrowed(who: Identity): boolean {
  return who.role !== "owner" && who.clientScope !== "all";
}

/** True when the caller sees every board of the account: only the owner (private boards). */
export function seesAllBoards(who: Identity): boolean {
  return who.role === "owner";
}

/** Viewers' API keys and OAuth tokens never carry more than `read`. */
export function effectiveScopes(who: Identity, scopes: Set<Scope>): Set<Scope> {
  if (who.role !== "viewer") return scopes;
  return new Set<Scope>(scopes.has("read") ? ["read"] : []);
}

const MONEY_KEYS = new Set(["rate_minor", "currency", "amounts", "amount_minor"]);

/**
 * THE rule for money. Call it on responses that carry rates or amounts
 * (clients, Timesheet and its CSV); it returns the data untouched for callers
 * who may see money, otherwise a copy without the money keys (deep).
 * It is deliberately NOT applied to every response.
 */
export function redactMoney<T>(who: Identity, data: T): T {
  if (who.seesMoney) return data;
  return strip(data) as T;
}

function strip(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(strip);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      if (!MONEY_KEYS.has(k)) out[k] = strip(val);
    }
    return out;
  }
  return v;
}
