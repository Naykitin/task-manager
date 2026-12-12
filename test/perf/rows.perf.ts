// D1 rows read per request on a large account: 1 board of 1,500 tasks, 20,000 finished
// time entries, 4,500 steps, 1,000 Pomodoros, plus 20 smaller boards. Rows read is what
// D1 bills and roughly what a query costs. Run: npx vitest run -c vitest.perf.config.ts
import { env } from "cloudflare:workers";
import { beforeAll, describe, it } from "vitest";
import { api, callTool, createApiKey, ok, register, type Session } from "../helpers.ts";
import { installMeter, meter } from "../d1-meter.ts";

async function measure(label: string, fn: () => Promise<unknown>): Promise<void> {
  const t0 = performance.now();
  const { hits, rows } = await meter(fn);
  const ms = performance.now() - t0;
  const top = [...hits].sort((a, b) => b.rows - a.rows).slice(0, 3);
  console.log(
    `\n${label}: ${rows.toLocaleString("en")} rows read, ${hits.length} statements, ${ms.toFixed(0)} ms\n` +
      top.map((h) => `   ${String(h.rows).padStart(7)}  ${h.sql.replace(/\s+/g, " ").slice(0, 110)}`).join("\n"),
  );
}

let owner: Session;
let boardId: string;
let taskId: string;
let columnId: string;

beforeAll(async () => {
  owner = await register("perf-owner@example.test");
  const client = await ok("/api/clients", { method: "POST", as: owner, body: { name: "Big client", rate_minor: 5000, currency: "EUR" } });
  const board = await ok("/api/boards", { method: "POST", as: owner, body: { name: "Big board", client_id: client.client.id } });
  boardId = board.board.id;
  const detail = await ok(`/api/boards/${boardId}`, { as: owner });
  const cols: string[] = detail.board.columns.map((c: { id: string }) => c.id);
  columnId = cols[0];
  const now = Date.now();
  const stmts: D1PreparedStatement[] = [];
  const taskIds: string[] = [];
  for (let i = 0; i < 1500; i++) {
    const id = crypto.randomUUID();
    taskIds.push(id);
    stmts.push(env.DB.prepare("INSERT INTO tasks (id, column_id, title, position) VALUES (?, ?, ?, ?)").bind(id, cols[i % cols.length], `Task ${i}`, i * 1024));
    for (let s = 0; s < 3; s++) {
      stmts.push(env.DB.prepare("INSERT INTO task_checklist_items (id, task_id, text, done, position) VALUES (?, ?, ?, ?, ?)").bind(crypto.randomUUID(), id, `Step ${s}`, s % 2, s));
    }
  }
  for (let i = 0; i < 20_000; i++) {
    const start = new Date(now - (i % 365) * 86_400_000 - 7200_000).toISOString();
    const end = new Date(Date.parse(start) + 1800_000).toISOString();
    stmts.push(
      env.DB.prepare("INSERT INTO time_entries (id, task_id, user_id, started_at, ended_at, duration_seconds) VALUES (?, ?, ?, ?, ?, 1800)").bind(
        crypto.randomUUID(), taskIds[i % taskIds.length], owner.id, start, end,
      ),
    );
  }
  for (let i = 0; i < 1000; i++) {
    stmts.push(env.DB.prepare("INSERT INTO pomodoro_done (id, user_id, task_id, completed_at) VALUES (?, ?, ?, ?)").bind(crypto.randomUUID(), owner.id, taskIds[i], new Date(now - i * 60_000).toISOString()));
  }
  for (let b = 0; b < 20; b++) {
    const bid = crypto.randomUUID();
    const cid = crypto.randomUUID();
    stmts.push(env.DB.prepare("INSERT INTO boards (id, user_id, name) VALUES (?, ?, ?)").bind(bid, owner.id, `Board ${b}`));
    stmts.push(env.DB.prepare("INSERT INTO columns (id, board_id, name, position) VALUES (?, ?, 'To do', 0)").bind(cid, bid));
    for (let i = 0; i < 50; i++) stmts.push(env.DB.prepare("INSERT INTO tasks (id, column_id, title, position) VALUES (?, ?, ?, ?)").bind(crypto.randomUUID(), cid, `T ${i}`, i * 1024));
  }
  for (let i = 0; i < stmts.length; i += 500) await env.DB.batch(stmts.slice(i, i + 500));
  taskId = taskIds[5];
  installMeter();
});

describe("rows read", () => {
  it("prints the numbers", async () => {
    const key = await createApiKey(owner, ["read", "write"]);
    const month = new Date().toISOString().slice(0, 7);
    const [y, m] = month.split("-").map(Number);
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    await measure("GET /api/auth/me", () => api("/api/auth/me", { as: owner }));
    await measure("GET /api/boards", () => api("/api/boards", { as: owner }));
    await measure("GET /api/boards/:id (1,500 tasks)", () => api(`/api/boards/${boardId}`, { as: owner }));
    await measure("POST /api/tasks", () => api("/api/tasks", { method: "POST", as: owner, body: { column_id: columnId, title: "new" } }));
    await measure("PATCH /api/tasks/:id/move", () => api(`/api/tasks/${taskId}/move`, { method: "PATCH", as: owner, body: { column_id: columnId, position: 3 } }));
    await measure("POST timer start", () => api(`/api/tasks/${taskId}/timer/start`, { method: "POST", as: owner }));
    await measure("POST timer stop", () => api(`/api/tasks/${taskId}/timer/stop`, { method: "POST", as: owner }));
    await measure("GET /api/timesheet (month)", () => api(`/api/timesheet?start=${month}-01&end=${month}-${last}`, { as: owner }));
    await measure("GET /api/reports (month)", () => api(`/api/reports?start=${month}-01&end=${month}-${last}`, { as: owner }));
    await measure("GET /api/reports (year)", () => api(`/api/reports?start=${y}-01-01&end=${y}-12-31`, { as: owner }));
    await measure("MCP list_boards", () => callTool(key, "list_boards", {}));
    await measure("MCP list_boards include_counts", () => callTool(key, "list_boards", { include_counts: true }));
    await measure("GET /api/timer/active", () => api("/api/timer/active", { as: owner }));
    await measure("MCP get_board summary", () => callTool(key, "get_board", { board_id: boardId, detail: "summary" }));
    await measure("MCP create_task", () => callTool(key, "create_task", { title: "via mcp", board_id: boardId }));
  });
});

