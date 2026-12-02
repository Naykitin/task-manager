// First run: a new account gets a "Getting started" task, and each new login
// sees the welcome steps once (User.onboarding_pending) until it finishes them.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { GETTING_STARTED } from "../worker/routes/auth.ts";
import { addMember, api, ok, register } from "./helpers.ts";

describe("onboarding", () => {
  it("a new account starts with the Getting started checklist in To Do", async () => {
    const s = await register("onb-board@example.test");
    const { boards } = await ok("/api/boards", { as: s });
    const { board } = await ok(`/api/boards/${boards[0].id}`, { as: s });
    const todo = board.columns.find((c: { name: string }) => c.name === "To Do");
    expect(todo.tasks).toHaveLength(1);
    expect(todo.tasks[0].title).toBe(GETTING_STARTED.title);
    const { results: items } = await env.DB.prepare(
      "SELECT text, done FROM task_checklist_items WHERE task_id = ? ORDER BY position",
    )
      .bind(todo.tasks[0].id)
      .all<{ text: string; done: number }>();
    expect(items.map((i) => i.text)).toEqual(GETTING_STARTED.steps);
    expect(items.every((i) => !i.done)).toBe(true);
  });

  it("shows the welcome once per login, on every device, until finished", async () => {
    const s = await register("onb-flag@example.test");
    expect((await ok("/api/auth/me", { as: s })).user.onboarding_pending).toBe(true);

    const r = await ok("/api/account/onboarding", { method: "POST", as: s, body: {} });
    expect(r.user.onboarding_pending).toBeUndefined();
    expect((await ok("/api/auth/me", { as: s })).user.onboarding_pending).toBeUndefined();
    // Idempotent.
    await ok("/api/account/onboarding", { method: "POST", as: s, body: {} });
  });

  it("members and viewers get their own welcome; finishing it is per login", async () => {
    const owner = await register("onb-owner@example.test");
    // addMember accepts the Terms but not the welcome.
    const viewer = await addMember(owner, "onb-viewer@example.test", "viewer", { scope: "all" });
    expect((await ok("/api/auth/me", { as: viewer })).user.onboarding_pending).toBe(true);
    await ok("/api/account/onboarding", { method: "POST", as: viewer, body: {} });
    expect((await ok("/api/auth/me", { as: viewer })).user.onboarding_pending).toBeUndefined();
    expect((await ok("/api/auth/me", { as: owner })).user.onboarding_pending).toBe(true);
  });

  it("needs a session", async () => {
    expect((await api("/api/account/onboarding", { method: "POST", body: {} })).status).toBe(401);
  });
});
