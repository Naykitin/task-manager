// D1 reads per request (perf audit 2026-12-05, round 2): bounds that fail when a change
// makes a hot path read much more, plus the behaviour those shortcuts must keep.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { callTool, createApiKey, ok, register, type Session } from "./helpers.ts";
import { meter } from "./d1-meter.ts";

describe("MCP list_boards on a big account", () => {
  let owner: Session;
  let key: string;
  let bigBoard: string;
  let smallBoard: string;

  beforeAll(async () => {
    owner = await register("reads-big@example.test");
    key = await createApiKey(owner, ["read"]);
    bigBoard = (await ok("/api/boards", { method: "POST", as: owner, body: { name: "Big" } })).board.id;
    smallBoard = (await ok("/api/boards", { method: "POST", as: owner, body: { name: "Small" } })).board.id;
    const cols = async (id: string) =>
      (await ok(`/api/boards/${id}`, { as: owner })).board.columns.map((c: { id: string }) => c.id) as string[];
    const big = await cols(bigBoard);
    const small = await cols(smallBoard);
    const stmts: D1PreparedStatement[] = [];
    const add = (col: string, i: number) =>
      stmts.push(env.DB.prepare("INSERT INTO tasks (id, column_id, title, position) VALUES (?, ?, ?, ?)").bind(crypto.randomUUID(), col, `T ${i}`, i * 1024));
    for (let i = 0; i < 2000; i++) add(big[i % big.length], i);
    for (let i = 0; i < 7; i++) add(small[0], i);
    for (let i = 0; i < stmts.length; i += 500) await env.DB.batch(stmts.slice(i, i + 500));
  });

  it("does not count tasks unless asked (2,000 tasks: was ~2,100 rows read a call)", async () => {
    let r!: Awaited<ReturnType<typeof callTool>>;
    const m = await meter(async () => (r = await callTool(key, "list_boards", {})));
    expect(r.isError).toBeFalsy();
    const boards = JSON.parse(r.text).boards as Record<string, unknown>[];
    expect(boards.map((b) => b.id)).toEqual(expect.arrayContaining([bigBoard, smallBoard]));
    expect(boards.every((b) => !("task_count" in b))).toBe(true);
    // Auth (key + identity), the boards, the audit log: a handful of rows, not one per task.
    expect(m.rows).toBeLessThan(100);
  });

  it("counts them with include_counts=true", async () => {
    let r!: Awaited<ReturnType<typeof callTool>>;
    const m = await meter(async () => (r = await callTool(key, "list_boards", { include_counts: true })));
    const boards = JSON.parse(r.text).boards as { id: string; task_count: number }[];
    const byId = Object.fromEntries(boards.map((b) => [b.id, b.task_count]));
    expect([byId[bigBoard], byId[smallBoard]]).toEqual([2000, 7]);
    expect(m.rows).toBeGreaterThan(2000); // the cost the default avoids
  });
});
