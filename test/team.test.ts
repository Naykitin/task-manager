// team_size in /api/auth/me: what shows team features in the UI (src/features.ts).
import { describe, expect, it } from "vitest";
import { addMember, ok, register } from "./helpers.ts";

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
