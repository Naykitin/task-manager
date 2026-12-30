// How many people may work in an account (shared/plans.ts PEOPLE_LIMIT, worker/plan.ts):
// Pro 3, Team 10, the owner included; viewers are never counted.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { addMember, api, grantPlan, ok, PASSWORD, register, type Session } from "./helpers.ts";

const add = (owner: Session, email: string, role = "member", extra = {}) =>
  api("/api/account/members", { method: "POST", as: owner, body: { email, password: PASSWORD, role, ...extra } });
const setRole = (owner: Session, id: string, role: string) => api(`/api/account/members/${id}`, { method: "PATCH", as: owner, body: { role } });
const members = async (owner: Session) => (await ok("/api/account/members", { as: owner })).members as { id: string; role: string }[];

describe("people in an account", () => {
  it("Pro: the owner and two members; viewers without limit", async () => {
    const owner = await register("limit-pro@example.test");
    const one = await addMember(owner, "limit-pro-1@example.test", "member");
    await addMember(owner, "limit-pro-2@example.test", "member");
    const r = await add(owner, "limit-pro-3@example.test");
    expect([r.status, r.body.code]).toEqual([403, "people_limit"]);
    expect(r.body.error).toContain("up to 3 people");
    for (let i = 0; i < 4; i++) expect((await add(owner, `limit-pro-v${i}@example.test`, "viewer")).status).toBe(201);
    const viewer = (await members(owner)).find((m) => m.role === "viewer")!;
    // A viewer cannot become the fourth person through the back door...
    expect((await setRole(owner, viewer.id, "member")).body.code).toBe("people_limit");
    expect((await members(owner)).find((m) => m.id === viewer.id)!.role).toBe("viewer");
    // ...not even when an edit that began while they were a member lands late: the row decides.
    const refused = await api(`/api/account/members/${viewer.id}`, { method: "PATCH", as: owner, body: { role: "member", viewer_scope: "all" } });
    expect(refused.body.code).toBe("people_limit");
    // ...but can take a place that is free, and other edits never need one.
    expect((await setRole(owner, one.id, "viewer")).status).toBe(200);
    expect((await setRole(owner, viewer.id, "member")).status).toBe(200);
    const edit = await api(`/api/account/members/${viewer.id}`, { method: "PATCH", as: owner, body: { viewer_scope: "all" } });
    expect(edit.status).toBe(200);
  });

  it("two at once cannot both take the last place", async () => {
    const owner = await register("limit-race@example.test");
    await addMember(owner, "limit-race-1@example.test", "member");
    const both = await Promise.all([
      add(owner, "limit-race-2@example.test"),
      add(owner, "limit-race-3@example.test"),
      add(owner, "limit-race-4@example.test", "member", { viewer_scope: "selected", client_ids: [] }),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 403, 403]);
    expect(await members(owner)).toHaveLength(2);
  });

  it("Team: ten; after a smaller plan everyone stays, nobody is added", async () => {
    const owner = await register("limit-team@example.test", { plan: "team" });
    // Most of them straight into the database: adding people is limited to ten a minute.
    await env.DB.batch(
      [1, 2, 3, 4, 5, 6, 7].map((i) =>
        env.DB.prepare("INSERT INTO users (id, email, password_hash, account_id, role) VALUES (?, ?, 'x', ?, 'member')").bind(`lt-${i}`, `limit-team-${i}@example.test`, owner.id),
      ),
    );
    for (const i of [8, 9]) expect((await add(owner, `limit-team-${i}@example.test`)).status, String(i)).toBe(201);
    expect((await add(owner, "limit-team-10@example.test")).body.code).toBe("people_limit");
    await env.DB.prepare("DELETE FROM plan_grants WHERE account_id = ?").bind(owner.id).run();
    await grantPlan(owner.id, "pro");
    const all = await members(owner);
    expect(all).toHaveLength(9);
    expect((await add(owner, "limit-team-11@example.test")).body.code).toBe("people_limit");
    expect((await setRole(owner, all[0].id, "viewer")).status).toBe(200);
    expect((await setRole(owner, all[0].id, "member")).body.code).toBe("people_limit");
  });

  it("Free: a viewer left from Pro cannot start working", async () => {
    const owner = await register("limit-free@example.test");
    const v = await addMember(owner, "limit-free-v@example.test", "viewer", { scope: "all" });
    await env.DB.prepare("DELETE FROM plan_grants WHERE account_id = ?").bind(owner.id).run();
    expect((await setRole(owner, v.id, "member")).body.code).toBe("plan_required");
  });
});
