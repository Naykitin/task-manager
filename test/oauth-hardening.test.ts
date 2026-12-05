// OAuth and MCP hardening from the second audit (2026-12-05).
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createSessionToken } from "../worker/auth.ts";
import { api, BASE, callTool, createApiKey, mcp, ok, register, seedAccount } from "./helpers.ts";

const future = new Date(Date.now() + 30 * 86_400_000).toISOString();

async function registerClient(redirect = "https://evil.example/cb"): Promise<string> {
  const r = await api("/oauth/register", { method: "POST", body: { client_name: "Claude", redirect_uris: [redirect] } });
  return r.body.client_id as string;
}

describe("authorize", () => {
  it("a malformed request shows an error page instead of redirecting to the client (no open redirect)", async () => {
    const clientId = await registerClient();
    for (const q of [
      new URLSearchParams({ client_id: clientId, redirect_uri: "https://evil.example/cb" }), // no response_type
      new URLSearchParams({ client_id: clientId, redirect_uri: "https://evil.example/cb", response_type: "code" }), // no PKCE
    ]) {
      const res = await exports.default.fetch(new Request(`${BASE}/oauth/authorize?${q}`, { redirect: "manual" }));
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
    }
  });

  it("the consent page says the app's name is unverified and shows where it goes", async () => {
    const me = await register("oauth-hard-consent@example.test");
    const clientId = await registerClient();
    const q = new URLSearchParams({
      client_id: clientId,
      redirect_uri: "https://evil.example/cb",
      response_type: "code",
      code_challenge: "A".repeat(43),
      code_challenge_method: "S256",
    });
    const page = await api(`/oauth/authorize?${q}`, { as: me });
    expect(page.text).toContain("not verified");
    expect(page.text).toContain("<code>evil.example</code>");
  });
});

describe("a sign-in racing a password change", () => {
  it("gets no session if the password changed after it was checked", async () => {
    const me = await register("oauth-hard-race@example.test");
    const row = await env.DB.prepare("SELECT password_hash FROM users WHERE id = ?").bind(me.id).first<{ password_hash: string }>();
    // The password changes between the check and the session.
    await env.DB.prepare("UPDATE users SET password_hash = 'changed' WHERE id = ?").bind(me.id).run();
    await expect(createSessionToken(me.id, env as never, { passwordHash: row!.password_hash })).rejects.toThrow(/Invalid/);
    const n = await env.DB.prepare("SELECT COUNT(*) n FROM sessions WHERE user_id = ? AND revoked_at IS NULL").bind(me.id).first<{ n: number }>();
    expect(n?.n).toBe(1); // only the session from registration
  });
});

describe("the AI activity log", () => {
  it("keeps a category for a refused call, not its text, and logs resource reads", async () => {
    const A = await seedAccount("oauth-hard-audit");
    const key = await createApiKey(A.owner);
    await callTool(key, "create_task", { board_id: A.boardId, column: "Secret column name", title: "x" });
    await mcp(key, "resources/read", { uri: `taskmanager://board/${A.boardId}` });
    await new Promise((r) => setTimeout(r, 150));
    const rows = (await env.DB.prepare("SELECT tool, ok, error FROM mcp_audit_log WHERE user_id = ?").bind(A.owner.id).all<{ tool: string; ok: number; error: string | null }>()).results;
    expect(JSON.stringify(rows)).not.toContain("Secret column name");
    expect(rows.find((r) => r.tool === "create_task" && !r.ok)?.error).toMatch(/^HTTP \d{3}$|^[a-z_]+$/);
    expect(rows.some((r) => r.tool === "get_board" && r.ok)).toBe(true);
  });
});

describe("disconnecting an app", () => {
  it("also deletes its codes approved moments ago", async () => {
    const me = await register("oauth-hard-disconnect@example.test");
    const clientId = await registerClient("https://agent.example/cb");
    await env.DB.prepare(
      "INSERT INTO oauth_tokens (id, access_hash, refresh_hash, client_id, user_id, scopes, access_expires_at, refresh_expires_at) VALUES ('t1', 'a1', 'r1', ?, ?, 'read', ?, ?)",
    )
      .bind(clientId, me.id, future, future)
      .run();
    await env.DB.prepare(
      "INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, scopes, expires_at) VALUES ('c1', ?, ?, 'https://agent.example/cb', 'x', 'read', ?)",
    )
      .bind(clientId, me.id, future)
      .run();
    await ok(`/api/oauth/grants/${clientId}`, { method: "DELETE", as: me });
    const n = await env.DB.prepare("SELECT COUNT(*) n FROM oauth_codes WHERE client_id = ?").bind(clientId).first<{ n: number }>();
    expect(n?.n).toBe(0);
  });
});

describe("rotated tokens", () => {
  it("are pruned a day after rotation when the next grant is issued", async () => {
    const me = await register("oauth-hard-prune@example.test");
    const clientId = await registerClient("https://agent.example/cb");
    const old = new Date(Date.now() - 2 * 86_400_000).toISOString();
    await env.DB.prepare(
      "INSERT INTO oauth_tokens (id, access_hash, refresh_hash, client_id, user_id, scopes, access_expires_at, refresh_expires_at, revoked_at) VALUES ('rot-old', 'ao', 'ro', ?, ?, 'read', ?, ?, ?)",
    )
      .bind(clientId, me.id, future, future, old)
      .run();
    // Any successful grant runs the housekeeping: a refresh of a live token.
    const { exports: ex } = { exports };
    await env.DB.prepare(
      "INSERT INTO oauth_tokens (id, access_hash, refresh_hash, client_id, user_id, scopes, access_expires_at, refresh_expires_at) VALUES ('live', 'al', ?, ?, ?, 'read', ?, ?)",
    )
      .bind(await sha256("tmr_live-token-for-prune-test"), clientId, me.id, future, future)
      .run();
    const res = await ex.default.fetch(
      new Request(`${BASE}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "10.82.0.1" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "tmr_live-token-for-prune-test", client_id: clientId }),
      }),
    );
    expect(res.status).toBe(200);
    const n = await env.DB.prepare("SELECT COUNT(*) n FROM oauth_tokens WHERE id = 'rot-old'").first<{ n: number }>();
    expect(n?.n).toBe(0);
  });
});

async function sha256(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
