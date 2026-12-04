// team_size in /api/auth/me: what shows team features in the UI (src/features.ts).
import { describe, expect, it } from "vitest";
import { addMember, api, callTool, createApiKey, ok, register } from "./helpers.ts";

describe("team size", () => {
  it("counts the logins of the account, the owner included", async () => {
    const owner = await register("team-owner@example.test");
    expect((await ok("/api/auth/me", { as: owner })).user.team_size).toBe(1);

    const member = await addMember(owner, "team-member@example.test", "member");
    await addMember(owner, "team-viewer@example.test", "viewer", { scope: "all" });
    expect((await ok("/api/auth/me", { as: owner })).user.team_size).toBe(3);
    expect((await ok("/api/auth/me", { as: member })).user.team_size).toBe(3);
  });

  it("does not count other accounts", async () => {
    const other = await register("team-other@example.test");
    expect((await ok("/api/auth/me", { as: other })).user.team_size).toBe(1);
  });
});

describe("profile", () => {
  it("sets a name, an avatar and a colour, seen by the account's people", async () => {
    const owner = await register("profile-owner@example.test");
    const member = await addMember(owner, "profile-member@example.test", "member");
    await ok("/api/account/profile", {
      method: "PATCH",
      as: member,
      body: { display_name: "  Anna\u0007   Kim ", avatar: "fox", avatar_tone: "c" },
    });
    expect((await ok("/api/auth/me", { as: member })).user).toMatchObject({
      display_name: "Anna Kim",
      avatar: "fox",
      avatar_tone: "c",
    });
    const people = (await ok("/api/account/people", { as: owner })).people;
    expect(people.find((p: { id: string }) => p.id === member.id)).toMatchObject({ name: "Anna Kim", avatar: "fox" });
    const members = (await ok("/api/account/members", { as: owner })).members;
    expect(members[0].name).toBe("Anna Kim");

    await ok("/api/account/profile", { method: "PATCH", as: member, body: { display_name: null, avatar: null } });
    expect((await ok("/api/auth/me", { as: member })).user.display_name).toBeNull();
  });

  it("refuses unknown avatars and colours and long names", async () => {
    const s = await register("profile-bad@example.test");
    for (const body of [{ avatar: "🦊" }, { avatar: "<script>" }, { avatar_tone: "z" }, { display_name: "x".repeat(41) }, {}]) {
      expect((await api("/api/account/profile", { method: "PATCH", as: s, body })).status).toBe(400);
    }
  });

  it("MCP assigns by name, and refuses a name two people share", async () => {
    const owner = await register("profile-mcp@example.test");
    const a = await addMember(owner, "pm-a@example.test", "member");
    const b = await addMember(owner, "pm-b@example.test", "member");
    await ok("/api/account/profile", { method: "PATCH", as: a, body: { display_name: "Mark" } });
    const key = await createApiKey(owner);
    const boardId = (await ok("/api/boards", { as: owner })).boards[0].id;
    const r = await callTool(key, "create_task", { title: "for mark", board_id: boardId, assignee: "mark" });
    expect(r.isError, r.text).toBe(false);
    expect(JSON.parse(r.text).task.assignee_id).toBe(a.id);
    await ok("/api/account/profile", { method: "PATCH", as: b, body: { display_name: "Mark" } });
    const twice = await callTool(key, "create_task", { title: "which mark", board_id: boardId, assignee: "Mark" });
    expect(twice.isError).toBe(true);
    expect(twice.text).toMatch(/More than one/);
  });
});
