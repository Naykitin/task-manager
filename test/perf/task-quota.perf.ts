// D1 rows read by the task cap (plan.ts ACCOUNT_TASK_COUNT) on a big account: 20,000
// tasks over 10 boards. Every task insert checks the cap inside the INSERT itself.
// Run: npx vitest run -c vitest.perf.config.ts test/perf/task-quota.perf.ts
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { api, callTool, createApiKey, ok, register, type Session } from "../helpers.ts";

const TASKS = 20_000;
const BOARDS = 10;

type Hit = { sql: string; rows: number };
let hits: Hit[] = [];

/**
 * Every statement reports its rows_read, as in rows.perf.ts. The Worker's D1 binding is
 * another object (and prototype) than the test's env.DB, so its prepare() and batch()
 * are patched once it is seen as the database of a statement being bound.
 */
function instrument(): void {
  const proto = Object.getPrototypeOf(env.DB.prepare("SELECT 1")) as Record<string, unknown>;
  const sqlOf = new WeakMap<object, string>();
  const rec = (st: object, meta: { rows_read?: number } | undefined) => hits.push({ sql: sqlOf.get(st) ?? "?", rows: meta?.rows_read ?? 0 });
  const patchedPrepare = new WeakSet<object>();
  const patchedBatch = new WeakSet<object>();
  const owner = (o: object | null, name: string): Record<string, unknown> | null => {
    while (o && !Object.prototype.hasOwnProperty.call(o, name)) o = Object.getPrototypeOf(o);
    return o as Record<string, unknown> | null;
  };
  const patchDb = (db: object) => {
    const p = owner(db, "prepare");
    if (p && !patchedPrepare.has(p)) {
      patchedPrepare.add(p);
      const prepare = p.prepare as (this: D1Database, sql: string) => D1PreparedStatement;
      p.prepare = function (this: D1Database, sql: string) {
        const st = prepare.call(this, sql);
        sqlOf.set(st, sql);
        return st;
      };
    }
    const b = owner(db, "batch");
    if (b && !patchedBatch.has(b)) {
      patchedBatch.add(b);
      const batch = b.batch as (this: D1Database, s: D1PreparedStatement[]) => Promise<D1Result[]>;
      b.batch = async function (this: D1Database, stmts: D1PreparedStatement[]) {
        const res = await batch.call(this, stmts);
        res.forEach((r, i) => rec(stmts[i], r.meta));
        return res;
      };
    }
  };
  patchDb(env.DB);
  const bind = proto.bind as (this: D1PreparedStatement, ...a: unknown[]) => D1PreparedStatement;
  proto.bind = function (this: D1PreparedStatement, ...a: unknown[]) {
    for (const k of Object.getOwnPropertyNames(this)) {
      const v = (this as unknown as Record<string, unknown>)[k];
      if (v && typeof v === "object" && typeof (v as { batch?: unknown }).batch === "function") patchDb(v);
    }
    const st = bind.apply(this, a);
    sqlOf.set(st, sqlOf.get(this) ?? "?");
    return st;
  };
  const all = proto.all as (this: D1PreparedStatement) => Promise<D1Result>;
  const run = proto.run as (this: D1PreparedStatement) => Promise<D1Result>;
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
}

async function measure(label: string, fn: () => Promise<unknown>): Promise<number> {
  hits = [];
  await fn();
  const total = hits.reduce((n, h) => n + h.rows, 0);
  const top = [...hits].sort((a, b) => b.rows - a.rows).slice(0, 3);
  console.log(
    `\n${label}: ${total.toLocaleString("en")} rows read, ${hits.length} statements\n` +
      top.map((h) => `   ${String(h.rows).padStart(7)}  ${h.sql.replace(/\s+/g, " ").slice(0, 110)}`).join("\n"),
  );
  return total;
}

let owner: Session;
let boardId: string;
let columnId: string;

beforeAll(async () => {
  owner = await register("quota-perf@example.test");
  const board = await ok("/api/boards", { method: "POST", as: owner, body: { name: "Big board" } });
  boardId = board.board.id;
  const detail = await ok(`/api/boards/${boardId}`, { as: owner });
  columnId = detail.board.columns[0].id;
  // 10 boards of 3 columns; tasks inserted by a recursive CTE, one statement per column.
  const per = TASKS / (BOARDS * 3);
  for (let b = 0; b < BOARDS; b++) {
    const bid = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO boards (id, user_id, name) VALUES (?, ?, ?)").bind(bid, owner.id, `Board ${b}`).run();
    for (let c = 0; c < 3; c++) {
      const cid = crypto.randomUUID();
      await env.DB.prepare("INSERT INTO columns (id, board_id, name, position) VALUES (?, ?, ?, ?)").bind(cid, bid, `C${c}`, c).run();
      await env.DB.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?)
         INSERT INTO tasks (id, column_id, title, position) SELECT lower(hex(randomblob(16))), ?, 'T ' || i, i * 1024 FROM n`,
      ).bind(Math.ceil(per), cid).run();
    }
  }
  instrument();
});

describe("task cap rows read", () => {
  it("prints the numbers", async () => {
    const key = await createApiKey(owner, ["read", "write"]);
    const rest = await measure(`POST /api/tasks (${TASKS.toLocaleString("en")} tasks)`, async () => {
      const r = await api("/api/tasks", { method: "POST", as: owner, body: { column_id: columnId, title: "new" } });
      expect(r.status).toBe(201);
    });
    const bulk = await measure("MCP bulk_create_tasks (20 tasks)", async () => {
      const r = await callTool(key, "bulk_create_tasks", {
        board_id: boardId,
        tasks: Array.from({ length: 20 }, (_, i) => ({ title: `bulk ${i}` })),
      });
      expect(r.isError, r.text).toBe(false);
    });
    const made = await env.DB.prepare("SELECT COUNT(*) AS n FROM tasks WHERE column_id = ?").bind(columnId).first<{ n: number }>();
    expect(made?.n).toBe(21);
    console.log(`\nSUMMARY rest=${rest} bulk=${bulk}`);
  });
});
