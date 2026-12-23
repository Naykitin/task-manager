import type { Env } from "../env.ts";
import type { Client } from "../../shared/types.ts";
import type { Identity } from "../auth.ts";
import { assertClientVisible } from "../db.ts";
import { stopTimersOutsideScope } from "../lib/scope.ts";
import { parseBudget, resetBudgetAlerts, withBudget } from "../lib/budget.ts";
import { redactMoney, requireCan, visibleBoards, visibleClients } from "../permissions.ts";
import { FREE_CLIENT_LIMIT, hasFeature, requireClientSlot, requirePlan } from "../plan.ts";
import { cleanLine, HttpError, json, newId, readJson, requireString } from "../util.ts";
import { baseOf, budgetUntouched, casUpdate, conflictBody, normBudget, type FieldWrite } from "../lib/editConflict.ts";

interface ClientRow {
  id: string;
  name: string;
  color: string | null;
  is_personal: number;
  rate_minor: number | null;
  currency: string;
  archived_at: string | null;
  board_count: number;
  budget_kind: string | null;
  budget_amount: number | null;
  budget_period: string | null;
}

/** Boards counted per client are only those the caller may see (a private board is not counted). */
function selectClients(who: Identity): { sql: string; binds: unknown[] } {
  const vb = visibleBoards(who, "b");
  return {
    sql: `SELECT c.id, c.name, c.color, c.is_personal, c.rate_minor, c.currency, c.archived_at,
                 c.budget_kind, c.budget_amount, c.budget_period,
                 (SELECT COUNT(*) FROM boards b WHERE b.client_id = c.id AND ${vb.sql}) AS board_count
            FROM clients c`,
    binds: vb.binds,
  };
}

function toClient(r: ClientRow, who: Identity): Client {
  const shaped = withBudget(r, who);
  return { ...shaped, is_personal: r.is_personal === 1 };
}

const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;

function parseColor(v: unknown): string | null {
  if (v === null || v === "") return null;
  if (typeof v !== "string" || !COLOR_RE.test(v)) {
    throw new HttpError(400, "color must be a #rrggbb hex value");
  }
  return v.toLowerCase();
}

function parseRate(v: unknown): number | null {
  if (v === null) return null;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 1_000_000_000) {
    throw new HttpError(400, "rate_minor must be a non-negative integer (minor units) or null");
  }
  return v;
}

function parseCurrency(v: unknown): string {
  const c = typeof v === "string" ? v.trim().toUpperCase() : "";
  if (!CURRENCY_RE.test(c)) throw new HttpError(400, "currency must be a 3-letter code, e.g. USD");
  return c;
}

async function getOne(env: Env, who: Identity, id: string): Promise<Client> {
  const f = visibleClients(who, "c");
  const sel = selectClients(who);
  const row = await env.DB.prepare(`${sel.sql} WHERE c.id = ? AND ${f.sql}`)
    .bind(...sel.binds, id, ...f.binds)
    .first<ClientRow>();
  if (!row) throw new HttpError(404, "Client not found");
  return toClient(row, who);
}

/** GET /api/clients */
export async function listClients(who: Identity, env: Env): Promise<Response> {
  const f = visibleClients(who, "c");
  const sel = selectClients(who);
  const { results } = await env.DB.prepare(
    `${sel.sql} WHERE ${f.sql} ORDER BY c.archived_at IS NOT NULL, c.created_at ASC`,
  )
    .bind(...sel.binds, ...f.binds)
    .all<ClientRow>();
  // Names stay visible; rates only for callers who may see money.
  return json(redactMoney(who, { clients: results.map((r) => toClient(r, who)) }));
}

/** POST /api/clients */
export async function createClient(req: Request, who: Identity, env: Env): Promise<Response> {
  requireCan(who, "client:manage");
  await requireClientSlot(env, who);
  const userId = who.accountId;
  const body = await readJson<Record<string, unknown>>(req);
  const name = requireString(body.name, "name", { max: 100 , line: true });
  const dup = await env.DB.prepare(
    "SELECT 1 FROM clients WHERE user_id = ? AND lower(name) = lower(?)",
  )
    .bind(userId, name)
    .first();
  if (dup) throw new HttpError(409, "A client with this name already exists");
  const id = newId();
  const values = [
    id,
    userId,
    name,
    body.color === undefined ? null : parseColor(body.color),
    body.is_personal === true ? 1 : 0,
    body.rate_minor === undefined ? null : parseRate(body.rate_minor),
    body.currency === undefined ? "USD" : parseCurrency(body.currency),
  ];
  // The name check (and on Free the limit) is part of the INSERT itself, so two
  // requests at the same moment cannot both pass it.
  const limited = !hasFeature(who, "clients");
  const res = await env.DB.prepare(
    `INSERT INTO clients (id, user_id, name, color, is_personal, rate_minor, currency)
     SELECT ?, ?, ?, ?, ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM clients WHERE user_id = ? AND lower(name) = lower(?))
        AND (? = 0 OR (SELECT COUNT(*) FROM clients WHERE user_id = ?) < ?)`,
  )
    .bind(...values, userId, name, limited ? 1 : 0, userId, FREE_CLIENT_LIMIT)
    .run();
  if (!res.meta.changes) {
    const taken = await env.DB.prepare("SELECT 1 FROM clients WHERE user_id = ? AND lower(name) = lower(?)")
      .bind(userId, name)
      .first();
    if (taken) throw new HttpError(409, "A client with this name already exists");
    requirePlan(who, "clients");
    throw new HttpError(409, "Try again");
  }
  return json({ client: await getOne(env, who, id) }, { status: 201 });
}

/** PATCH /api/clients/:id — any subset of fields; archived: boolean. */
export async function updateClient(
  req: Request,
  clientId: string,
  who: Identity,
  env: Env,
): Promise<Response> {
  requireCan(who, "client:manage");
  const userId = who.accountId;
  // Editing an existing client (its rate included) works on every plan.
  await assertClientVisible(env, who, clientId);
  const body = await readJson<Record<string, unknown>>(req);
  const base = baseOf(body);
  // The editor's starting value of a field, in stored form (same parser as the new
  // value); an unparsable base means "no check" rather than an error.
  const baseFor = (field: string, parse: (v: unknown) => readonly unknown[]) => {
    if (!base || !(field in base)) return undefined;
    try {
      return parse(base[field]);
    } catch {
      return undefined;
    }
  };
  const writes: FieldWrite[] = [];
  if (body.name !== undefined) {
    const name = requireString(body.name, "name", { max: 100 , line: true });
    const nameBase = baseFor("name", (v) => [requireString(v, "name")]);
    // An unchanged name (equal to the form's base) is not written: no duplicate check.
    if (nameBase?.[0] !== name) {
      const dup = await env.DB.prepare(
        "SELECT 1 FROM clients WHERE user_id = ? AND lower(name) = lower(?) AND id <> ?",
      )
        .bind(userId, name, clientId)
        .first();
      if (dup) throw new HttpError(409, "A client with this name already exists");
    }
    writes.push({
      field: "name",
      cols: ["name"],
      values: [name],
      base: nameBase,
      // Also in the UPDATE itself: two renames to one name at the same moment.
      guard: {
        sql: "NOT EXISTS (SELECT 1 FROM clients d WHERE d.user_id = ? AND lower(d.name) = lower(?) AND d.id <> ?)",
        binds: [userId, name, clientId],
      },
    });
  }
  if (body.color !== undefined) {
    writes.push({ field: "color", cols: ["color"], values: [parseColor(body.color)], base: baseFor("color", (v) => [parseColor(v)]) });
  }
  if (body.is_personal !== undefined) {
    const bit = (v: unknown) => [v === true ? 1 : 0];
    writes.push({ field: "is_personal", cols: ["is_personal"], values: bit(body.is_personal), base: baseFor("is_personal", bit) });
  }
  if (body.rate_minor !== undefined) {
    writes.push({ field: "rate_minor", cols: ["rate_minor"], values: [parseRate(body.rate_minor)], base: baseFor("rate_minor", (v) => [parseRate(v)]) });
  }
  if (body.currency !== undefined) {
    writes.push({ field: "currency", cols: ["currency"], values: [parseCurrency(body.currency)], base: baseFor("currency", (v) => [parseCurrency(v)]) });
  }
  if (body.archived !== undefined) {
    // An action (Archive / Restore), not a form field: no base.
    writes.push({ field: "archived", cols: ["archived_at"], values: [body.archived === true ? new Date().toISOString() : null] });
  }
  if (body.budget !== undefined) {
    requireCan(who, "budget:manage");
    const values = parseBudget(body.budget);
    const budgetBase = baseFor("budget", parseBudget);
    // The form sends every field: one set on Pro earlier must not block saving the rest on Free.
    if (body.budget !== null && !budgetUntouched(values, budgetBase)) requirePlan(who, "budgets");
    writes.push({
      field: "budget",
      cols: ["budget_kind", "budget_amount", "budget_period"],
      values,
      base: budgetBase,
      alsoSet: resetBudgetAlerts(values),
    });
  }
  if (writes.length === 0) throw new HttpError(400, "Nothing to update");
  const r = await casUpdate(env, {
    table: "clients",
    id: clientId,
    writes,
    force: body.force === true,
    // Names compared cleaned (base, stored and new), so a name stored before names were
    // cleaned does not count as changed.
    normalize: (field, v) =>
      field === "budget" ? normBudget(v) : field === "name" ? [typeof v[0] === "string" ? cleanLine(v[0]) : v[0]] : v,
  });
  if (!r.ok) {
    if (r.guard === "name") throw new HttpError(409, "A client with this name already exists");
    return json(conflictBody(r.conflicts, { client: await getOne(env, who, clientId) }), { status: 409 });
  }
  return json({ client: await getOne(env, who, clientId) });
}

/** DELETE /api/clients/:id — boards stay, just detached. Tracked time is untouched. */
export async function deleteClient(clientId: string, who: Identity, env: Env): Promise<Response> {
  requireCan(who, "client:manage");
  const userId = who.accountId;
  await assertClientVisible(env, who, clientId);
  // D1 does not reliably enforce ON DELETE SET NULL / CASCADE; clean up explicitly.
  await env.DB.batch([
    env.DB.prepare("DELETE FROM viewer_clients WHERE client_id = ?").bind(clientId),
    // Its public link stops working with it.
    env.DB.prepare("DELETE FROM client_links WHERE client_id = ? AND account_id = ?").bind(clientId, userId),
    env.DB.prepare("UPDATE boards SET client_id = NULL WHERE client_id = ? AND user_id = ?").bind(
      clientId,
      userId,
    ),
    env.DB.prepare("DELETE FROM clients WHERE id = ? AND user_id = ?").bind(clientId, userId),
  ]);
  // Their boards just lost the client: timers of narrowed members on them stop.
  await stopTimersOutsideScope(env, userId);
  return json({ ok: true });
}

/**
 * Resolves a client reference given by id or (case-insensitive) name.
 * Returns null for "none"/empty-ish values meaning "no client".
 */
export async function resolveClientRef(
  env: Env,
  who: Identity,
  ref: string,
): Promise<string | null> {
  const r = ref.trim();
  if (!r || r.toLowerCase() === "none") return null;
  const f = visibleClients(who, "c");
  const byId = await env.DB.prepare(`SELECT c.id FROM clients c WHERE c.id = ? AND ${f.sql}`)
    .bind(r, ...f.binds)
    .first<{ id: string }>();
  if (byId) return byId.id;
  const { results } = await env.DB.prepare(
    // As typed, or cleaned like the names stored since the third audit.
    `SELECT c.id FROM clients c WHERE ${f.sql} AND lower(c.name) IN (lower(?), lower(?))`,
  )
    .bind(...f.binds, r, cleanLine(r))
    .all<{ id: string }>();
  if (results.length === 1) return results[0].id;
  throw new HttpError(404, `Client "${r}" not found (use list_clients)`);
}
