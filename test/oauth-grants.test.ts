// GET /api/oauth/grants feeds the "waiting for your agent" check in the
// Integrations screen: signed_in_at must move on every new sign-in.
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { api, BASE, ok, register } from "./helpers.ts";

async function connect(clientId: string, userId: string, createdAt: string): Promise<void> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO oauth_tokens (id, access_hash, refresh_hash, client_id, user_id, scopes, access_expires_at, refresh_expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, 'read', '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', ?)`,
  )
    .bind(id, `a-${id}`, `r-${id}`, clientId, userId, createdAt)
    .run();
}

describe("connected apps", () => {
  it("report the first connection and the latest sign-in, per app and only the caller's", async () => {
    const me = await register("grants-me@example.test");
    const other = await register("grants-other@example.test");
    const reg = await api("/oauth/register", {
      method: "POST",
      body: { client_name: "Agent", redirect_uris: ["https://agent.example/cb"] },
    });
    const clientId = reg.body.client_id as string;

    await connect(clientId, me.id, "2026-01-01T00:00:00.000Z");
    let { grants } = await ok("/api/oauth/grants", { as: me });
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ client_name: "Agent", connected_at: "2026-01-01T00:00:00.000Z", signed_in_at: "2026-01-01T00:00:00.000Z" });

    // Signing in again with the same client: same app, newer signed_in_at.
    await connect(clientId, me.id, "2026-02-01T00:00:00.000Z");
    ({ grants } = await ok("/api/oauth/grants", { as: me }));
    expect(grants).toHaveLength(1);
    expect(grants[0].connected_at).toBe("2026-01-01T00:00:00.000Z");
    expect(grants[0].signed_in_at).toBe("2026-02-01T00:00:00.000Z");

    // Another person's sign-in is never visible.
    await connect(clientId, other.id, "2026-03-01T00:00:00.000Z");
    ({ grants } = await ok("/api/oauth/grants", { as: me }));
    expect(grants[0].signed_in_at).toBe("2026-02-01T00:00:00.000Z");
  });
});

describe("a real sign-in and refresh", () => {
  const b64u = (buf: ArrayBuffer | Uint8Array) =>
    btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

  async function form(path: string, body: Record<string, string>, cookie?: string) {
    const headers: Record<string, string> = {
      Origin: BASE,
      "content-type": "application/x-www-form-urlencoded",
      "cf-connecting-ip": `10.77.0.${Math.floor(Math.random() * 250) + 1}`,
    };
    if (cookie) headers.cookie = cookie;
    return exports.default.fetch(
      new Request(`${BASE}${path}`, { method: "POST", headers, body: new URLSearchParams(body), redirect: "manual" }),
    );
  }

  it("keeps the sign-in time across token refreshes", async () => {
    const me = await register("grants-flow@example.test");
    const redirect = "https://agent.example/cb";
    const reg = await api("/oauth/register", { method: "POST", body: { client_name: "Flow agent", redirect_uris: [redirect] } });
    const clientId = reg.body.client_id as string;
    const verifier = b64u(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = b64u(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    const q = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirect,
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "s",
    });
    const page = await api(`/oauth/authorize?${q}`, { as: me });
    const reqToken = /name="req" value="([^"]+)"/.exec(page.text)![1];
    const approved = await form("/oauth/authorize", { req: reqToken, decision: "approve", scope: "read" }, me.cookie);
    const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
    expect(code).toBeTruthy();

    const tok = await form("/oauth/token", {
      grant_type: "authorization_code",
      code,
      redirect_uri: redirect,
      client_id: clientId,
      code_verifier: verifier,
    });
    expect(tok.status).toBe(200);
    const first = (await tok.json()) as { refresh_token: string };
    const signedIn = (await ok("/api/oauth/grants", { as: me })).grants[0].signed_in_at as string;

    await new Promise((r) => setTimeout(r, 5));
    const refreshed = await form("/oauth/token", { grant_type: "refresh_token", refresh_token: first.refresh_token, client_id: clientId });
    expect(refreshed.status).toBe(200);

    const after = (await ok("/api/oauth/grants", { as: me })).grants;
    expect(after).toHaveLength(1);
    expect(after[0].signed_in_at).toBe(signedIn);
    expect(after[0].connected_at).toBe(signedIn);
  });
});

// A browser sends `Origin: null` on a form POST from a page served with
// `Referrer-Policy: no-referrer`, and authorizePost refuses a null Origin: the
// consent page must therefore never use that policy, or no real user could approve.
describe("the consent page keeps a real Origin on its form", () => {
  it("is not served with Referrer-Policy: no-referrer", async () => {
    const reg = await api("/oauth/register", { method: "POST", body: { client_name: "Referrer agent", redirect_uris: ["https://agent.example/cb"] } });
    const q = new URLSearchParams({
      client_id: reg.body.client_id as string,
      redirect_uri: "https://agent.example/cb",
      response_type: "code",
      code_challenge: "A".repeat(43),
      code_challenge_method: "S256",
    });
    const page = await api(`/oauth/authorize?${q}`);
    expect(page.status).toBe(200);
    expect(page.text).toContain('name="req"'); // the consent form itself
    expect(page.headers.get("referrer-policy")).toBe("same-origin");
  });

  it("still refuses a submission with a null Origin", async () => {
    const res = await exports.default.fetch(
      new Request(`${BASE}/oauth/authorize`, {
        method: "POST",
        headers: { Origin: "null", "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "10.78.0.1" },
        body: new URLSearchParams({ req: "x", decision: "approve" }),
        redirect: "manual",
      }),
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Cross-origin submission blocked");
  });
});
