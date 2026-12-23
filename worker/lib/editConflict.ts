import type { Env } from "../env.ts";

// Lost updates ("last write wins"): two people edit the same record; the second save
// must not silently overwrite the first. The editor sends `base`, the values it started
// from. Per field:
//   new == base             -> this person did not change it: not written (a form sends
//                              every field; an unchanged one must not undo a colleague's
//                              newer edit)
//   stored != base, != new  -> someone else changed it meanwhile: conflict (unless force)
//   otherwise               -> written
// The UPDATE re-checks the values just read (`col IS ?`), so an edit landing between the
// read and the write is caught on the next round instead of being overwritten.
// Without a base for a field, it is written as before (older clients, AI agents).

/** One logical field: one or more columns (a budget is kind + amount + period). */
export interface FieldWrite {
  field: string;
  /** Column names: literals from the caller, never from the request. */
  cols: readonly string[];
  /** New values, validated and in stored form. */
  values: readonly unknown[];
  /** The values the editor started from, in stored form; undefined = no check. */
  base?: readonly unknown[];
  /**
   * Extra WHERE condition added only when this field is written (e.g. "no other client
   * has this name"), so the rule holds in the same statement as the write. When it
   * fails, casUpdate answers { ok: false, conflicts: [] , guard: field }.
   * `sql` is a literal from the caller, never user input; values go in `binds`.
   */
  guard?: { sql: string; binds: unknown[] };
  /**
   * Extra `col = expr` set in the same UPDATE only when this field is written (e.g. a
   * budget change clears its alert records). `sql` is a literal from the caller; its
   * expressions see the row as it was before the update.
   */
  alsoSet?: { sql: string; binds: unknown[] };
}

export type CasResult =
  | { ok: true; wrote: boolean }
  | { ok: false; conflicts: string[]; current: Record<string, unknown>; guard?: string };

export interface CasOptions {
  /** Table name: a literal from the caller. */
  table: "tasks" | "boards" | "clients" | "task_checklist_items";
  id: string;
  writes: FieldWrite[];
  force?: boolean;
  /** Comparable form of a field's values (base, stored and new): e.g. trimmed text. */
  normalize?: (field: string, values: readonly unknown[]) => readonly unknown[];
  /** Extra `col = ?` set on every write (e.g. updated_at), with their binds. */
  extraSets?: { sql: string; binds: unknown[] };
  /** Extra columns to read for the caller (e.g. updated_by for the conflict message). */
  extraCols?: readonly string[];
}

const same = (a: readonly unknown[], b: readonly unknown[]) =>
  a.length === b.length && a.every((v, i) => (v ?? null) === (b[i] ?? null));

export async function casUpdate(env: Env, o: CasOptions): Promise<CasResult> {
  const norm = o.normalize ?? ((_f, v) => v);
  const readCols = [...new Set([...o.writes.flatMap((w) => w.cols), ...(o.extraCols ?? [])])];

  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await env.DB.prepare(`SELECT ${readCols.join(", ")} FROM ${o.table} WHERE id = ?`)
      .bind(o.id)
      .first<Record<string, unknown>>();
    if (!current) return { ok: true, wrote: false };

    const toWrite: FieldWrite[] = [];
    const conflicts: string[] = [];
    for (const w of o.writes) {
      if (!w.base) {
        toWrite.push(w);
        continue;
      }
      const from = norm(w.field, w.base);
      const next = norm(w.field, w.values);
      if (same(next, from)) continue; // not changed by this person
      const stored = norm(w.field, w.cols.map((c) => current[c]));
      if (!same(stored, from) && !same(stored, next) && !o.force) conflicts.push(w.field);
      else toWrite.push(w);
    }
    if (conflicts.length > 0) return { ok: false, conflicts, current };
    if (toWrite.length === 0) return { ok: true, wrote: false };

    const cols = toWrite.flatMap((w) => w.cols);
    const sets = cols.map((c) => `${c} = ?`);
    if (o.extraSets) sets.push(o.extraSets.sql);
    const also = toWrite.filter((w) => w.alsoSet);
    for (const w of also) sets.push(w.alsoSet!.sql);
    const guards = toWrite.filter((w) => w.guard);
    const res = await env.DB.prepare(
      `UPDATE ${o.table} SET ${sets.join(", ")} WHERE id = ? AND ${[
        ...cols.map((c) => `${c} IS ?`),
        ...guards.map((w) => `(${w.guard!.sql})`),
      ].join(" AND ")}`,
    )
      .bind(
        ...toWrite.flatMap((w) => w.values),
        ...(o.extraSets?.binds ?? []),
        ...also.flatMap((w) => w.alsoSet!.binds),
        o.id,
        ...cols.map((c) => current[c]),
        ...guards.flatMap((w) => w.guard!.binds),
      )
      .run();
    if (res.meta.changes) return { ok: true, wrote: true };
    // A failed guard is not a lost race: retrying would fail the same way.
    for (const w of guards) {
      const row = await env.DB.prepare(`SELECT (${w.guard!.sql}) AS ok FROM ${o.table} WHERE id = ?`)
        .bind(...w.guard!.binds, o.id)
        .first<{ ok: number }>();
      if (!row) return { ok: true, wrote: false }; // deleted meanwhile: the caller's re-read answers 404
      if (!row.ok) return { ok: false, conflicts: [], current, guard: w.field };
    }
  }
  return { ok: false, conflicts: [], current: {} };
}

/**
 * Comparable form of a budget [kind, amount, period]: hours budgets on the 2-decimal
 * grid the API shows (an editor's base of 1.39 h must match a stored 5000 s).
 */
export function normBudget(values: readonly unknown[]): readonly unknown[] {
  const [kind, amount, period] = values;
  return [kind ?? null, kind === "hours" && typeof amount === "number" ? Math.round(amount / 36) : (amount ?? null), period ?? null];
}

/** A form sent its budget along unchanged: casUpdate will not write it, whatever is stored now. */
export function budgetUntouched(values: readonly unknown[], base: readonly unknown[] | undefined): boolean {
  return base !== undefined && same(normBudget(values), normBudget(base));
}

/** The `base` object of a request body, or null. */
export function baseOf(body: { base?: unknown }): Record<string, unknown> | null {
  return body.base && typeof body.base === "object" && !Array.isArray(body.base)
    ? (body.base as Record<string, unknown>)
    : null;
}

/** The 409 body every edit conflict answers with (the client shows variant (a)). */
export function conflictBody(conflicts: string[], extra: Record<string, unknown>): Record<string, unknown> {
  return {
    error:
      conflicts.length > 0
        ? `This was changed while you were editing it (${conflicts.join(", ")})`
        : "This is being changed by someone else, try again",
    code: "edit_conflict",
    fields: conflicts,
    ...extra,
  };
}
