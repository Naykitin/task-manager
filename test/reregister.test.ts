// A deleted account's email can register again (deleted_accounts keeps ids, not emails).
import { describe, expect, it } from "vitest";
import { api, ok, register } from "./helpers.ts";

describe("register again after deleting the account", () => {
  it("works with the same email", async () => {
    const s = await register("again@example.test");
    await ok("/api/account/delete", { method: "POST", as: s, body: { password: "correct horse battery staple", confirm: "DELETE" } });
    const login = await api("/api/auth/login", { method: "POST", body: { email: "again@example.test", password: "correct horse battery staple" } });
    expect(login.status).toBe(401);
    const again = await register("again@example.test");
    expect(again.id).not.toBe(s.id);
  });
});
