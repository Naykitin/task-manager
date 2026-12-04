// Linking tasks by hand (Pro): REST create/remove, direction, roles.
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, api, ok, seedAccount, type AccountData, type Session } from "./helpers.ts";

describe("task links", () => {
  let A: AccountData;
  let viewer: Session;
  beforeAll(async () => {
    A = await seedAccount("lnk");
    viewer = await addMember(A.owner, "lnk-viewer@example.test", "viewer", { scope: "all" });
  });

  const linksOf = async (taskId: string) =>
    (await ok(`/api/boards/${A.boardId}`, { as: A.owner })).board.columns
      .flatMap((c: { tasks: { id: string; links: unknown[] }[] }) => c.tasks)
      .find((t: { id: string }) => t.id === taskId)?.links ?? [];

  it("links two tasks both ways and shows the direction", async () => {
    const board = await ok(`/api/boards/${A.boardId}`, { as: A.owner });
    const col = board.board.columns[0].id;
    const other = (await ok("/api/tasks", { method: "POST", as: A.owner, body: { column_id: col, title: "blocker" } })).task.id;
    await ok(`/api/tasks/${A.taskId}/links`, {
      method: "POST",
      as: A.owner,
      body: { task_id: other, relation_type: "blocks", direction: "incoming" },
    });
    expect(await linksOf(A.taskId)).toContainEqual(
      expect.objectContaining({ task_id: other, relation_type: "blocks", direction: "incoming" }),
    );
    await ok(`/api/tasks/${A.taskId}/links?task_id=${other}&relation_type=blocks&direction=incoming`, {
      method: "DELETE",
      as: A.owner,
    });
    expect(await linksOf(A.taskId)).toEqual([]);
  });

  it("refuses self-links and unknown relations", async () => {
    expect((await api(`/api/tasks/${A.taskId}/links`, { method: "POST", as: A.owner, body: { task_id: A.taskId, relation_type: "related" } })).status).toBe(400);
    expect((await api(`/api/tasks/${A.taskId}/links`, { method: "POST", as: A.owner, body: { task_id: A.otherTaskId, relation_type: "parent" } })).status).toBe(400);
  });

  it("viewers cannot link", async () => {
    const r = await api(`/api/tasks/${A.taskId}/links`, { method: "POST", as: viewer, body: { task_id: A.otherTaskId, relation_type: "related" } });
    expect(r.status).toBe(403);
  });
});
