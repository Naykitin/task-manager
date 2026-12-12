// Counts the D1 statements the Worker runs and the rows each one reads (meta.rows_read,
// what D1 bills). Used by test/worker-reads.test.ts (bounds that fail on a regression)
// and test/perf/rows.perf.ts (the printed numbers).
import { env } from "cloudflare:workers";

export type Hit = { sql: string; rows: number };

let hits: Hit[] | null = null;
let installed = false;

/**
 * Patches the D1 statement prototype so every statement reports its rows_read (a Proxy
 * around env.DB breaks the Worker's own D1 instrumentation). first() is answered from
 * all(): same row, and all() carries the meta. Recording happens only inside meter().
 */
export function installMeter(): void {
  if (installed) return;
  installed = true;
  const proto = Object.getPrototypeOf(env.DB.prepare("SELECT 1")) as Record<string, unknown>;
  const dbProto = Object.getPrototypeOf(env.DB) as Record<string, unknown>;
  const sqlOf = (st: object) => String((st as { statement?: string }).statement ?? "?");
  const all = proto.all as (this: D1PreparedStatement) => Promise<D1Result>;
  const run = proto.run as (this: D1PreparedStatement) => Promise<D1Result>;
  const rec = (st: object, meta: { rows_read?: number } | undefined) => hits?.push({ sql: sqlOf(st), rows: meta?.rows_read ?? 0 });
  proto.all = async function (this: D1PreparedStatement) {
    const r = await all.call(this);
    rec(this, r.meta);
    return r;
  };
  proto.run = async function (this: D1PreparedStatement) {
    const r = await run.call(this);
    rec(this, r.meta);
    return r;
  };
  proto.first = async function (this: D1PreparedStatement, col?: string) {
    const r = await all.call(this);
    rec(this, r.meta);
    const row = (r.results[0] ?? null) as Record<string, unknown> | null;
    return col ? (row ? row[col] ?? null : null) : row;
  };
  const batch = dbProto.batch as (this: D1Database, s: D1PreparedStatement[]) => Promise<D1Result[]>;
  dbProto.batch = async function (this: D1Database, stmts: D1PreparedStatement[]) {
    const res = await batch.call(this, stmts);
    res.forEach((r, i) => rec(stmts[i], r.meta));
    return res;
  };
}

/** Runs `fn` and returns the statements it ran, with rows read and the total. */
export async function meter(fn: () => Promise<unknown>): Promise<{ hits: Hit[]; rows: number }> {
  installMeter();
  hits = [];
  try {
    await fn();
    return { hits, rows: hits.reduce((n, h) => n + h.rows, 0) };
  } finally {
    hits = null;
  }
}
