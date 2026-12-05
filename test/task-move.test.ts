// Moving a task writes one row (sparse positions), and the order on the board is
// exactly the order the moves asked for (checked against a model over many moves).
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ok, register } from "./helpers.ts";

async function setup(tag: string, perColumn: number) {
  const me = await register(`move-${tag}@example.test`);
  const board = (await ok("/api/boards", { method: "POST", as: me, body: { name: `Moves ${tag}` } })).board;
  const cols = (await ok(`/api/boards/${board.id}`, { as: me })).board.columns.slice(0, 2).map((c: { id: string }) => c.id) as string[];
  const model: Record<string, string[]> = {};
  for (const col of cols) {
    model[col] = [];
    for (let i = 0; i < perColumn; i++) {
      const t = (await ok("/api/tasks", { method: "POST", as: me, body: { column_id: col, title: `${tag}-${col.slice(0, 4)}-${i}` } })).task;
      model[col].push(t.id);
    }
  }
  return { me, boardId: board.id as string, cols, model };
}

const order = async (me: Awaited<ReturnType<typeof register>>, boardId: string, cols: string[]) => {
  const b = (await ok(`/api/boards/${boardId}`, { as: me })).board;
  const out: Record<string, string[]> = {};
  for (const c of b.columns as { id: string; tasks: { id: string }[] }[]) if (cols.includes(c.id)) out[c.id] = c.tasks.map((t) => t.id);
  return out;
};

const positions = async (cols: string[]) =>
  new Map(
    (
      await env.DB.prepare(`SELECT id, position FROM tasks WHERE column_id IN (${cols.map(() => "?").join(",")})`)
        .bind(...cols)
        .all<{ id: string; position: number }>()
    ).results.map((r) => [r.id, r.position]),
  );

describe("moving a task", () => {
  it("changes one row, not every task of both columns", async () => {
    const { me, boardId, cols, model } = await setup("writes", 40);
    // Tasks made before this change sit at dense positions (0, 1, 2…): the first move into
    // the middle of such a column renumbers it once. Warm up both columns, then measure.
    await ok(`/api/tasks/${model[cols[0]][5]}/move`, { method: "PATCH", as: me, body: { column_id: cols[1], position: 10 } });
    await ok(`/api/tasks/${model[cols[1]][2]}/move`, { method: "PATCH", as: me, body: { column_id: cols[0], position: 10 } });
    for (const [task, col, index] of [
      [model[cols[0]][0], cols[1], 3],
      [model[cols[1]][7], cols[0], 0],
      [model[cols[0]][20], cols[0], 30],
    ] as const) {
      const before = await positions(cols);
      await ok(`/api/tasks/${task}/move`, { method: "PATCH", as: me, body: { column_id: col, position: index } });
      const after = await positions(cols);
      const changed = [...after].filter(([id, p]) => before.get(id) !== p && id !== task).length;
      expect(changed).toBe(0);
    }
    void boardId;
  });

  it("keeps exactly the asked order over many random moves", async () => {
    const { me, boardId, cols, model } = await setup("model", 8);
    let seed = 7;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    for (let step = 0; step < 80; step++) { // the write limit is 120 a minute per login
      const from = cols[rnd(2)];
      if (model[from].length === 0) continue;
      const task = model[from][rnd(model[from].length)];
      const to = cols[rnd(2)];
      model[from] = model[from].filter((id) => id !== task);
      const index = rnd(model[to].length + 2); // sometimes past the end
      model[to].splice(Math.min(index, model[to].length), 0, task);
      await ok(`/api/tasks/${task}/move`, { method: "PATCH", as: me, body: { column_id: to, position: index } });
    }
    expect(await order(me, boardId, cols)).toEqual(model);
  });

  it("a CSV import after moves puts new cards after the last one", async () => {
    const { me, boardId, cols, model } = await setup("import", 6);
    // A move into the middle renumbers the first column (positions 0, 1024, 2048…).
    await ok(`/api/tasks/${model[cols[1]][0]}/move`, { method: "PATCH", as: me, body: { column_id: cols[0], position: 3 } });
    const board = (await ok(`/api/boards/${boardId}`, { as: me })).board;
    const csv = `date,board,task,duration_seconds
2026-11-20,${board.name},Imported last,600
`;
    await ok("/api/time-entries/import", { method: "POST", as: me, body: { csv } });
    const after = (await ok(`/api/boards/${boardId}`, { as: me })).board;
    const first = after.columns.find((c: { id: string }) => c.id === cols[0]).tasks as { title: string }[];
    expect(first[first.length - 1].title).toBe("Imported last");
  });
});
