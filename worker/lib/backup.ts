// Daily D1 backup to R2 (cron trigger, see wrangler.jsonc).
//
// The dump restores into an EMPTY database with one command:
//   wrangler d1 execute <db> --remote --file=<dump.sql>
// It holds CREATE TABLE for every table, then every row with parents before
// children (D1 enforces foreign keys statement by statement, so the order of
// `wrangler d1 export` does not import), then the indexes.
//
// Backups contain personal data: the bucket must be private and in the EU
// jurisdiction, every file is encrypted with BACKUP_ENCRYPTION_KEY (lib/backupCrypto.ts;
// no key, no backup: never a plain-text one), and they expire after
// BACKUP_RETENTION_DAYS (also stated in the privacy policy). deleted_accounts is in every dump, so accounts deleted after
// a backup can be deleted again after a restore (README, "Restoring a backup").
import type { Env } from "../env.ts";
import { encryptBackup, MIN_BACKUP_KEY_LENGTH } from "./backupCrypto.ts";

export const BACKUP_PREFIX = "d1/";
export const BACKUP_RETENTION_DAYS = 30;
const PAGE = 500;

const q = (name: string) => `"${name.replace(/"/g, '""')}"`;
const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

interface TableInfo {
  name: string;
  sql: string;
  columns: string[];
  /** Tables this one references (foreign keys), excluding itself. */
  parents: string[];
  /** A foreign key to itself, e.g. users.account_id -> users.id. */
  selfRef: { from: string; to: string } | null;
  /** Every single-column foreign key, including the self-reference. */
  fks: { table: string; from: string; to: string }[];
}

async function tableInfo(db: D1Database): Promise<TableInfo[]> {
  const { results } = await db
    .prepare(
      `SELECT name, sql FROM sqlite_master
        WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name`,
    )
    .all<{ name: string; sql: string }>();
  const out: TableInfo[] = [];
  for (const t of results) {
    const cols = await db.prepare(`PRAGMA table_info(${q(t.name)})`).all<{ name: string }>();
    const fks = await db
      .prepare(`PRAGMA foreign_key_list(${q(t.name)})`)
      .all<{ table: string; from: string; to: string; seq: number }>();
    if (fks.results.some((f) => f.seq > 0)) {
      throw new Error(`composite foreign key on ${t.name}: backup.ts handles single-column keys only`);
    }
    const self = fks.results.find((f) => f.table === t.name) ?? null;
    out.push({
      name: t.name,
      sql: t.sql,
      columns: cols.results.map((c) => c.name),
      parents: [...new Set(fks.results.map((f) => f.table).filter((p) => p !== t.name))],
      selfRef: self ? { from: self.from, to: self.to } : null,
      fks: fks.results.map((f) => ({ table: f.table, from: f.from, to: f.to })),
    });
  }
  return out;
}

/** Parents before children. Throws on a cycle (there is none in this schema). */
export function dependencyOrder(tables: TableInfo[]): TableInfo[] {
  const byName = new Map(tables.map((t) => [t.name, t]));
  const state = new Map<string, 1 | 2>();
  const order: TableInfo[] = [];
  const visit = (t: TableInfo) => {
    if (state.get(t.name) === 2) return;
    if (state.get(t.name) === 1) throw new Error(`foreign key cycle at ${t.name}`);
    state.set(t.name, 1);
    for (const p of t.parents) {
      const parent = byName.get(p);
      if (parent) visit(parent);
    }
    state.set(t.name, 2);
    order.push(t);
  };
  tables.forEach(visit);
  return order;
}

/**
 * SQL expression producing the literal for column `c`. quote() stops TEXT at
 * the first NUL character, so such values are written as hex and cast back.
 */
function literalOf(c: string): string {
  return `CASE WHEN typeof(${q(c)}) = 'text' AND instr(${q(c)}, char(0)) > 0
            THEN 'CAST(X''' || hex(${q(c)}) || ''' AS TEXT)' ELSE quote(${q(c)}) END`;
}

/**
 * INSERT statements for every row of `t`, in pages, rows referencing their own
 * table last.
 *
 * The dump is not one snapshot: tables and pages are read one query at a time
 * while the app keeps writing, so a row may point to a parent created after its
 * table was read. Each INSERT is therefore guarded (INSERT ... SELECT ... WHERE
 * the parent exists): such a row is skipped instead of aborting the restore. It
 * is in the next day's backup.
 */
async function* insertsFor(db: D1Database, t: TableInfo): AsyncGenerator<string> {
  const values = t.columns.map(literalOf).join(" || ',' || ");
  const guards = t.fks.map(
    (f) =>
      `'(' || quote(${q(f.from)}) || ' IS NULL OR EXISTS (SELECT 1 FROM ${q(f.table).replace(/'/g, "''")} WHERE ${q(f.to).replace(/'/g, "''")} = ' || quote(${q(f.from)}) || '))'`,
  );
  const where = guards.length ? ` || ' WHERE ' || ${guards.join(" || ' AND ' || ")}` : "";
  const select = `SELECT rowid AS _r, 'INSERT INTO ${q(t.name).replace(/'/g, "''")} SELECT ' || ${values}${where} || ';' AS stmt`;
  // Self-reference (users.account_id): rows without a parent first, then the rest.
  // Members never nest, so two passes keep every parent before its children.
  const passes = t.selfRef
    ? [`${q(t.selfRef.from)} IS NULL`, `${q(t.selfRef.from)} IS NOT NULL`]
    : ["1"];
  for (const where of passes) {
    let after = -Infinity;
    for (;;) {
      const { results } = await db
        .prepare(`${select} FROM ${q(t.name)} WHERE ${where} AND rowid > ? ORDER BY rowid LIMIT ${PAGE}`)
        .bind(after === -Infinity ? -9007199254740991 : after)
        .all<{ _r: number; stmt: string }>();
      for (const r of results) yield r.stmt;
      if (results.length < PAGE) break;
      after = results[results.length - 1]._r;
    }
  }
}

export interface DumpStats {
  tables: number;
  rows: number;
}

/** Task totals (migrations/0029_task_totals.sql) recomputed from time entries and Pomodoros. */
export const TASK_TOTALS_RECOMPUTE = `UPDATE tasks SET tracked_seconds = COALESCE((SELECT SUM(te.duration_seconds) FROM time_entries te WHERE te.task_id = tasks.id AND te.ended_at IS NOT NULL), 0), pomodoro_total = (SELECT COUNT(*) FROM pomodoro_done pd WHERE pd.task_id = tasks.id);`;

/** Board task counts (migrations/0034_board_task_counts.sql) recomputed from the restored tasks. */
export const BOARD_TASK_COUNT_RECOMPUTE = `UPDATE boards SET task_count = (SELECT COUNT(*) FROM tasks t JOIN columns c ON c.id = t.column_id WHERE c.board_id = boards.id);`;

/** The whole database as SQL text that restores into an empty D1. */
export async function dumpDatabase(db: D1Database, now: string): Promise<{ sql: string; stats: DumpStats }> {
  const tables = dependencyOrder(await tableInfo(db));
  const parts: string[] = [
    `-- D1 backup ${now}. Restore into an EMPTY database:`,
    "--   wrangler d1 execute <database> --remote --file=<this file>",
  ];
  for (const t of tables) parts.push(`${t.sql};`);
  let rows = 0;
  for (const t of tables) {
    for await (const stmt of insertsFor(db, t)) {
      parts.push(stmt);
      rows++;
    }
  }
  const seq = await db
    .prepare("SELECT name, seq FROM sqlite_sequence")
    .all<{ name: string; seq: number }>()
    .catch(() => ({ results: [] as { name: string; seq: number }[] }));
  for (const s of seq.results) {
    parts.push(`INSERT INTO sqlite_sequence (name, seq) VALUES (${lit(s.name)}, ${Number(s.seq)});`);
  }
  // The dump is not one snapshot (rows are read table by table while the app runs), so
  // task totals read before a late time entry or Pomodoro can be off: recompute them
  // from the restored rows, before the triggers that keep them right exist.
  parts.push(TASK_TOTALS_RECOMPUTE);
  // Board task counts likewise (and rows skipped by the guarded inserts are not counted).
  parts.push(BOARD_TASK_COUNT_RECOMPUTE);
  const { results: post } = await db
    .prepare(
      `SELECT sql FROM sqlite_master
        WHERE type IN ('index', 'trigger', 'view') AND sql IS NOT NULL
          AND name NOT LIKE 'sqlite_%' AND tbl_name NOT LIKE '_cf_%'
        ORDER BY type, name`,
    )
    .all<{ sql: string }>();
  for (const p of post) parts.push(`${p.sql};`);
  return { sql: parts.join("\n") + "\n", stats: { tables: tables.length, rows } };
}

async function gzip(text: string): Promise<ArrayBuffer> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Response(stream).arrayBuffer();
}

/** Writes today's dump to R2 and removes dumps older than the retention window. */
export async function runBackup(env: Env, now = new Date()): Promise<{ key: string; deleted: string[] } & DumpStats> {
  if (!env.BACKUPS) throw new Error("BACKUPS (R2) binding is not configured");
  if (!env.BACKUP_ENCRYPTION_KEY || env.BACKUP_ENCRYPTION_KEY.length < MIN_BACKUP_KEY_LENGTH) {
    // Checked before reading the database: no dump work for a backup that cannot be written.
    throw new Error(
      `BACKUP_ENCRYPTION_KEY is not set or shorter than ${MIN_BACKUP_KEY_LENGTH} characters: refusing to write an unencrypted backup`,
    );
  }
  const iso = now.toISOString();
  const { sql, stats } = await dumpDatabase(env.DB, iso);
  const key = `${BACKUP_PREFIX}${iso.slice(0, 10)}.sql.gz.enc`;
  await env.BACKUPS.put(key, await encryptBackup(env.BACKUP_ENCRYPTION_KEY, await gzip(sql)), {
    httpMetadata: { contentType: "application/octet-stream" },
    customMetadata: { created_at: iso, tables: String(stats.tables), rows: String(stats.rows) },
  });

  const cutoff = new Date(now.getTime() - BACKUP_RETENTION_DAYS * 86_400_000).toISOString().slice(0, 10);
  const deleted: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.BACKUPS.list({ prefix: BACKUP_PREFIX, cursor });
    for (const o of page.objects) {
      const day = o.key.slice(BACKUP_PREFIX.length, BACKUP_PREFIX.length + 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(day) && day < cutoff) deleted.push(o.key);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  if (deleted.length) await env.BACKUPS.delete(deleted);
  return { key, deleted, ...stats };
}
