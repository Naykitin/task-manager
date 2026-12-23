// team_size in /api/auth/me: what shows team features in the UI (src/features.ts).
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { addMember, api, callTool, createApiKey, ok, PASSWORD, register } from "./helpers.ts";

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

describe("profile: review follow-ups", () => {
  it("changes only the caller's own row", async () => {
    const owner = await register("pr-own@example.test");
    const member = await addMember(owner, "pr-own-m@example.test", "member");
    const viewer = await addMember(owner, "pr-own-v@example.test", "viewer", { scope: "all" });
    const rows = async () =>
      (await env.DB.prepare("SELECT id, display_name FROM users WHERE id = ?1 OR account_id = ?1 ORDER BY id").bind(owner.id).all()).results;
    const before = await rows();
    await ok("/api/account/profile", { method: "PATCH", as: viewer, body: { display_name: "Client Co" } });
    const after = await rows();
    expect(after.filter((r) => r.id !== viewer.id)).toEqual(before.filter((r) => r.id !== viewer.id));
    expect(after.find((r) => r.id === viewer.id)?.display_name).toBe("Client Co");
    void member;
  });

  it.each([
    ["an @", "boss@example.test"],
    ["only invisible characters", "​​"],
    ["only punctuation", "..."],
    ["stacked accents", "x́̂̃̄"],
  ])("refuses a name with %s", async (_label, name) => {
    const s = await register(`pr-bad-${Math.random().toString(36).slice(2)}@example.test`);
    const r = await api("/api/account/profile", { method: "PATCH", as: s, body: { display_name: name } });
    // Invisible-only collapses to "no name"; the rest are refused.
    if (name.startsWith("​")) expect((await ok("/api/auth/me", { as: s })).user.display_name).toBeNull();
    else expect(r.status).toBe(400);
  });

  it("strips direction overrides and zero-width characters", async () => {
    const s = await register("pr-bidi@example.test");
    await ok("/api/account/profile", { method: "PATCH", as: s, body: { display_name: "An‮na​ K" } });
    expect((await ok("/api/auth/me", { as: s })).user.display_name).toBe("Anna K");
  });

  it("MCP prefers an email over a name, and viewers cannot look people up", async () => {
    const owner = await register("pr-mcp@example.test");
    const a = await addMember(owner, "pr-a@example.test", "member");
    const b = await addMember(owner, "pr-b@example.test", "member");
    const viewer = await addMember(owner, "pr-v@example.test", "viewer", { scope: "all" });
    await ok("/api/account/profile", { method: "PATCH", as: b, body: { display_name: "pr-a" } });
    const key = await createApiKey(owner);
    const boardId = (await ok("/api/boards", { as: owner })).boards[0].id;
    const r = await callTool(key, "create_task", { title: "by email", board_id: boardId, assignee: "pr-a@example.test" });
    expect(JSON.parse(r.text).task.assignee_id).toBe(a.id);
    const vkey = await createApiKey(viewer, ["read"]);
    const probe = await callTool(vkey, "search_tasks", { assignee: "pr-a" });
    expect(probe.isError).toBe(true);
    expect(probe.text).not.toMatch(/No one called|More than one/);
  });
});


describe("live sockets after a change of access", () => {
  /** What the socket of [as] gets while [change] runs, until it is closed. */
  async function heard(cookie: string, change: () => Promise<unknown>): Promise<(string | number)[]> {
    const { exports } = await import("cloudflare:workers");
    const { BASE } = await import("./helpers.ts");
    const res = await exports.default.fetch(
      new Request(`${BASE}/api/live?cid=heard`, { headers: { Upgrade: "websocket", Origin: BASE, cookie } }),
    );
    const ws = res.webSocket!;
    ws.accept();
    const got: (string | number)[] = [];
    ws.addEventListener("message", (e) => got.push(String(e.data)));
    const closed = new Promise<void>((resolve) =>
      ws.addEventListener("close", (e) => {
        got.push(e.code);
        resolve();
      }),
    );
    await change();
    await Promise.race([closed, new Promise((r) => setTimeout(r, 3000))]);
    return got;
  }

  it("a narrowed member's app is told at once, before the close", async () => {
    const owner = await register("live-narrow-owner@example.test");
    const member = await addMember(owner, "live-narrow-member@example.test", "member");
    const got = await heard(member.cookie, () =>
      ok(`/api/account/members/${member.id}`, { method: "PATCH", as: owner, body: { viewer_scope: "selected", client_ids: [] } }),
    );
    expect(got[0]).toBe("changed");
    expect(got.at(-1)).toBe(4001);
  });

  it("changing one's own password sends nothing: the tab has no new cookie yet", async () => {
    const me = await register("live-password@example.test");
    const got = await heard(me.cookie, () =>
      ok("/api/account/password", { method: "POST", as: me, body: { current_password: PASSWORD, new_password: "another-pass-123" } }),
    );
    expect(got).toEqual([4001]);
  });

  it("a removed member's open socket is closed", async () => {
    const { exports } = await import("cloudflare:workers");
    const { BASE, addMember, register } = await import("./helpers.ts");
    const owner = await register("live-close-owner@example.test");
    const member = await addMember(owner, "live-close-member@example.test", "member");
    const res = await exports.default.fetch(
      new Request(`${BASE}/api/live?cid=t1`, { headers: { Upgrade: "websocket", Origin: BASE, cookie: member.cookie } }),
    );
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    ws.accept();
    const closed = new Promise<number>((resolve) => ws.addEventListener("close", (e) => resolve(e.code)));
    await ok(`/api/account/members/${member.id}`, { method: "DELETE", as: owner });
    const code = await Promise.race([closed, new Promise<number>((r) => setTimeout(() => r(-1), 3000))]);
    expect(code).toBe(4001);
  });
});

describe("live sync and client ids", () => {
  it("a write with a client id that looks like a login's tag still reaches that login", async () => {
    const { exports } = await import("cloudflare:workers");
    const { BASE, addMember, register, seedAccount } = await import("./helpers.ts");
    void register;
    const A = await seedAccount("live-cid");
    const member = await addMember(A.owner, "live-cid-member@example.test", "member");
    const res = await exports.default.fetch(
      new Request(`${BASE}/api/live?cid=m1`, { headers: { Upgrade: "websocket", Origin: BASE, cookie: member.cookie } }),
    );
    const ws = res.webSocket!;
    ws.accept();
    const got = new Promise<string>((resolve) => ws.addEventListener("message", (e) => resolve(String(e.data))));
    await exports.default.fetch(
      new Request(`${BASE}/api/tasks/${A.taskId}`, {
        method: "PATCH",
        headers: { Origin: BASE, cookie: A.owner.cookie, "content-type": "application/json", "x-client-id": `actor:${member.id}`, "cf-connecting-ip": "10.90.0.1" },
        body: JSON.stringify({ title: "Seen by the member" }),
      }),
    );
    const msg = await Promise.race([got, new Promise<string>((r) => setTimeout(() => r("none"), 3000))]);
    expect(msg).toBe("changed:board");
    ws.close();
  });
});
