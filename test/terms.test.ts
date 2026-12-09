// Consent to the Terms and Privacy Policy (worker/lib/terms.ts): proof of who
// accepted which version and when. TERMS_VERSION is "test-terms-1" in tests.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { currentTermsVersion, requireTermsConsent } from "../worker/lib/terms.ts";
import { api, login, ok, register, TERMS } from "./helpers.ts";

const PASSWORD = "correct horse battery staple";

async function acceptances(userId: string) {
  const { results } = await env.DB.prepare(
    "SELECT version, accepted_at FROM terms_acceptances WHERE user_id = ?",
  )
    .bind(userId)
    .all<{ version: string; accepted_at: string }>();
  return results;
}

async function userCount(email: string): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE email = ?").bind(email).first<{ n: number }>();
  return row!.n;
}

describe("terms version", () => {
  it("is public, so the sign-up form knows what to ask", async () => {
    const r = await api("/api/auth/config");
    expect(r.status).toBe(200);
    expect(r.body.terms_version).toBe(TERMS);
  });

  it("consent is off while TERMS_VERSION is unset (until the texts are published)", () => {
    const off = { ...env, TERMS_VERSION: undefined };
    expect(currentTermsVersion(off)).toBeNull();
    expect(requireTermsConsent(off, undefined)).toBeNull();
    expect(currentTermsVersion({ ...env, TERMS_VERSION: "  " })).toBeNull();
  });
});

describe("registration", () => {
  it("records the accepted version and time with the new user", async () => {
    const before = new Date().toISOString();
    const s = await register("terms-ok@example.test");
    const rows = await acceptances(s.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].version).toBe(TERMS);
    expect(rows[0].accepted_at >= before).toBe(true);
    const me = await ok("/api/auth/me", { as: s });
    expect(me.user.terms_pending).toBeUndefined();
  });

  it("is refused without consent, and no user is created", async () => {
    for (const terms_version of [undefined, "", true]) {
      const email = `terms-none-${String(terms_version)}@example.test`;
      const r = await api("/api/auth/register", { method: "POST", body: { email, password: PASSWORD, terms_version } });
      expect(r.status).toBe(400);
      expect(await userCount(email)).toBe(0);
    }
  });

  it("is refused when the person saw an older version (409), and no user is created", async () => {
    const email = "terms-old@example.test";
    const r = await api("/api/auth/register", {
      method: "POST",
      body: { email, password: PASSWORD, terms_version: "test-terms-0" },
    });
    expect(r.status).toBe(409);
    expect(await userCount(email)).toBe(0);
  });
});

describe("a login that has not accepted the current version", () => {
  it("is asked (terms_pending) until it accepts; accepting is recorded once", async () => {
    const owner = await register("terms-owner@example.test");
    // A member created by the owner never saw a sign-up form.
    await ok("/api/account/members", {
      method: "POST",
      as: owner,
      body: { email: "terms-viewer@example.test", password: PASSWORD, role: "viewer", viewer_scope: "all" },
    });
    const viewer = await login("terms-viewer@example.test");

    const loginBody = (await api("/api/auth/login", {
      method: "POST",
      body: { email: "terms-viewer@example.test", password: PASSWORD },
    })).body;
    expect(loginBody.user.terms_pending).toBe(TERMS);
    expect((await ok("/api/auth/me", { as: viewer })).user.terms_pending).toBe(TERMS);
    expect(await acceptances(viewer.id)).toEqual([]);

    // The API refuses everything else until then, not only the app's screen...
    const blocked = await api("/api/boards", { as: viewer });
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe("terms_pending");
    expect((await api("/api/settings", { as: viewer })).status).toBe(403);
    // ...but the login can still take its data and leave.
    expect((await api("/api/account/export", { as: viewer })).status).toBe(200);
    expect((await api("/api/account/deletion-summary", { as: viewer })).status).toBe(200);

    // Wrong or missing version: refused, nothing recorded.
    expect((await api("/api/account/terms", { method: "POST", as: viewer, body: {} })).status).toBe(400);
    expect((await api("/api/account/terms", { method: "POST", as: viewer, body: { version: "test-terms-0" } })).status).toBe(409);
    expect(await acceptances(viewer.id)).toEqual([]);

    // Read-only viewers may accept too: it is their own consent, not account data.
    const r = await ok("/api/account/terms", { method: "POST", as: viewer, body: { version: TERMS } });
    expect(r.user.terms_pending).toBeUndefined();
    await ok("/api/account/terms", { method: "POST", as: viewer, body: { version: TERMS } });
    expect(await acceptances(viewer.id)).toHaveLength(1);
    expect((await api("/api/boards", { as: viewer })).status).toBe(200);
    // Only the caller's own row; the owner's is untouched.
    expect(await acceptances(owner.id)).toHaveLength(1);
  });

  it("needs a session", async () => {
    const r = await api("/api/account/terms", { method: "POST", body: { version: TERMS } });
    expect(r.status).toBe(401);
  });
});

describe("MCP while new Terms are pending", () => {
  it("lists tools but refuses to call them until the login accepts", async () => {
    const { callTool, createApiKey, mcp, ok, register, TERMS } = await import("./helpers.ts");
    const me = await register("terms-mcp@example.test");
    const key = await createApiKey(me);
    // New Terms: this login's acceptance is for an older version.
    await env.DB.prepare("DELETE FROM terms_acceptances WHERE user_id = ?").bind(me.id).run();
    expect((await mcp(key, "tools/list")).result.tools.length).toBeGreaterThan(0);
    const refused = await callTool(key, "list_boards", {});
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("Terms of Service");
    await ok("/api/account/terms", { method: "POST", as: me, body: { version: TERMS } });
    expect((await callTool(key, "list_boards", {})).isError).toBe(false);
  });
});

describe("MCP resources while new Terms are pending", () => {
  it("are refused too", async () => {
    const { createApiKey, mcp, register } = await import("./helpers.ts");
    const me = await register("terms-mcp-resources@example.test");
    const key = await createApiKey(me);
    const listed = await mcp(key, "resources/list");
    const uri = listed.result?.resources?.[0]?.uri;
    await env.DB.prepare("DELETE FROM terms_acceptances WHERE user_id = ?").bind(me.id).run();
    if (uri) {
      const r = await mcp(key, "resources/read", { uri });
      expect(r.error?.code).toBe(-32001);
    }
    const t = await mcp(key, "resources/templates/list");
    expect(t.error?.code).not.toBe(-32001);
  });
});
