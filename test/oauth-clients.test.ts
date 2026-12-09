// Dynamic OAuth client registration is open, so the client table is capped. A full table
// must never cost anyone a connected app: only a client nobody uses may be evicted, and
// with none left registration answers 503. One login can connect a limited number of apps,
// so self-approved clients cannot make the whole table "in use".
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { api, BASE, register } from "./helpers.ts";

const CAP = 20_000;
const future = new Date(Date.now() + 30 * 86_400_000).toISOString();

async function fill(prefix: string, n: number, userId: string, live: boolean): Promise<void> {
  // One statement per table: a recursive counter generates the rows.
  await env.DB.prepare(
    `WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ?)
     INSERT INTO oauth_clients (client_id, client_name, redirect_uris, created_at)
     SELECT ? || i, 'filler', '["https://x.example/cb"]', strftime('%Y-%m-%dT%H:%M:%fZ', '2026-01-01', '+' || i || ' seconds') FROM k`,
  )
    .bind(n, prefix)
    .run();
  if (live) {
    await env.DB.prepare(
      `WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ?)
       INSERT INTO oauth_tokens (id, access_hash, refresh_hash, client_id, user_id, scopes, access_expires_at, refresh_expires_at)
       SELECT ? || 't' || i, ? || 'a' || i, ? || 'r' || i, ? || i, ?, 'read', ?, ? FROM k`,
    )
      .bind(n, prefix, prefix, prefix, prefix, userId, future, future)
      .run();
  }
}

const clientCount = async () => (await env.DB.prepare("SELECT COUNT(*) n FROM oauth_clients").first<{ n: number }>())!.n;
const registerClient = () =>
  api("/oauth/register", { method: "POST", body: { client_name: "New agent", redirect_uris: ["https://agent.example/cb"] } });

describe("a full client table", () => {
  it("never evicts a connected app: registration answers 503 instead", async () => {
    const me = await register("oauth-cap-live@example.test");
    await env.DB.prepare("DELETE FROM oauth_clients").run();
    await fill("live-", CAP, me.id, true);

    const r = await registerClient();
    expect(r.status).toBe(503);
    expect(r.headers.get("retry-after")).toBe("3600");
    expect(await clientCount()).toBe(CAP);
    const live = await env.DB.prepare("SELECT COUNT(*) n FROM oauth_tokens WHERE client_id LIKE 'live-%'").first<{ n: number }>();
    expect(live?.n).toBe(CAP);
  });

  it("evicts only an unused client to make room", async () => {
    const me = await register("oauth-cap-mixed@example.test");
    await env.DB.prepare("DELETE FROM oauth_tokens WHERE client_id LIKE 'live-%'").run();
    await env.DB.prepare("DELETE FROM oauth_clients").run();
    await fill("used-", CAP - 1, me.id, true);
    await fill("idle-", 1, me.id, false); // the newest one, but the only one unused

    const r = await registerClient();
    expect(r.status).toBe(201);
    expect(await clientCount()).toBe(CAP);
    const idle = await env.DB.prepare("SELECT COUNT(*) n FROM oauth_clients WHERE client_id = 'idle-1'").first<{ n: number }>();
    expect(idle?.n).toBe(0);
    const used = await env.DB.prepare("SELECT COUNT(*) n FROM oauth_clients WHERE client_id LIKE 'used-%'").first<{ n: number }>();
    expect(used?.n).toBe(CAP - 1);

    await env.DB.prepare("DELETE FROM oauth_tokens WHERE client_id LIKE 'used-%'").run();
    await env.DB.prepare("DELETE FROM oauth_clients WHERE client_id LIKE 'used-%'").run();
  });
});

describe("connected apps per login", () => {
  it("a login with 20 connected apps cannot approve a 21st", async () => {
    const me = await register("oauth-cap-user@example.test");
    await fill("mine-", 20, me.id, true);
    const redirect = "https://agent.example/cb";
    const reg = await registerClient();
    expect(reg.status).toBe(201);
    const clientId = reg.body.client_id as string;
    const q = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirect,
      response_type: "code",
      code_challenge: "A".repeat(43),
      code_challenge_method: "S256",
      state: "s",
    });
    const page = await api(`/oauth/authorize?${q}`, { as: me });
    const reqToken = /name="req" value="([^"]+)"/.exec(page.text)![1];
    const res = await exports.default.fetch(
      new Request(`${BASE}/oauth/authorize`, {
        method: "POST",
        headers: { Origin: BASE, "content-type": "application/x-www-form-urlencoded", cookie: me.cookie, "cf-connecting-ip": "10.81.0.1" },
        body: new URLSearchParams({ req: reqToken, decision: "approve", scope: "read" }),
        redirect: "manual",
      }),
    );
    expect(res.status).toBe(200); // the consent page again, with the message
    expect(await res.text()).toContain("20 apps connected");
    const codes = await env.DB.prepare("SELECT COUNT(*) n FROM oauth_codes WHERE client_id = ?").bind(clientId).first<{ n: number }>();
    expect(codes?.n).toBe(0);
  });
});

describe("approved but not yet exchanged apps count too", () => {
  const b64u = (buf: ArrayBuffer | Uint8Array) =>
    btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

  async function pendingCodes(prefix: string, n: number, userId: string): Promise<void> {
    await fill(prefix, n, userId, false);
    await env.DB.prepare(
      `WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ?)
       INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, scopes, expires_at)
       SELECT ? || 'c' || i, ? || i, ?, 'https://x.example/cb', 'x', 'read', ? FROM k`,
    )
      .bind(n, prefix, prefix, userId, future)
      .run();
  }

  it("20 pending approvals block a 21st consent", async () => {
    const me = await register("oauth-cap-codes@example.test");
    await pendingCodes("pend-", 20, me.id);
    const reg = await registerClient();
    const q = new URLSearchParams({
      client_id: reg.body.client_id as string,
      redirect_uri: "https://agent.example/cb",
      response_type: "code",
      code_challenge: "A".repeat(43),
      code_challenge_method: "S256",
      state: "s",
    });
    const page = await api(`/oauth/authorize?${q}`, { as: me });
    const reqToken = /name="req" value="([^"]+)"/.exec(page.text)![1];
    const res = await exports.default.fetch(
      new Request(`${BASE}/oauth/authorize`, {
        method: "POST",
        headers: { Origin: BASE, "content-type": "application/x-www-form-urlencoded", cookie: me.cookie, "cf-connecting-ip": "10.81.0.2" },
        body: new URLSearchParams({ req: reqToken, decision: "approve", scope: "read" }),
        redirect: "manual",
      }),
    );
    expect(await res.text()).toContain("20 apps connected");
  });

  it("the cap is checked again when a code is exchanged", async () => {
    const me = await register("oauth-cap-exchange@example.test");
    await fill("held-", 20, me.id, true);
    const reg = await registerClient();
    const clientId = reg.body.client_id as string;
    // A code that passed consent before the other apps were connected.
    const verifier = b64u(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = b64u(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    const code = "tmc_" + crypto.randomUUID().replace(/-/g, "");
    const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(code)))]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    await env.DB.prepare(
      "INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, scopes, expires_at) VALUES (?, ?, ?, ?, ?, 'read', ?)",
    )
      .bind(hash, clientId, me.id, "https://agent.example/cb", challenge, future)
      .run();
    const res = await exports.default.fetch(
      new Request(`${BASE}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "10.81.0.3" },
        body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: "https://agent.example/cb", client_id: clientId, code_verifier: verifier }),
      }),
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_grant");
    const tokens = await env.DB.prepare("SELECT COUNT(*) n FROM oauth_tokens WHERE client_id = ?").bind(clientId).first<{ n: number }>();
    expect(tokens?.n).toBe(0);
  });
});

describe("the consent page CSP", () => {
  it("allows its one stylesheet by hash, no inline styles otherwise", async () => {
    const { CONSENT_STYLE, CONSENT_STYLE_HASH } = await import("../worker/oauth.ts");
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(CONSENT_STYLE));
    expect(CONSENT_STYLE_HASH).toBe(`sha256-${btoa(String.fromCharCode(...new Uint8Array(digest)))}`);
    const reg = await registerClient();
    const q = new URLSearchParams({
      client_id: reg.body.client_id as string,
      redirect_uri: "https://agent.example/cb",
      response_type: "code",
      code_challenge: "A".repeat(43),
      code_challenge_method: "S256",
    });
    const page = await api(`/oauth/authorize?${q}`);
    const csp = page.headers.get("content-security-policy")!;
    expect(csp).toContain(`style-src '${CONSENT_STYLE_HASH}'`);
    expect(csp).not.toContain("unsafe-inline");
    // Exactly the hashed text between the tags: the browser hashes the whole element content.
    expect(page.text).toContain(`<style>${CONSENT_STYLE}</style>`);
    expect(page.headers.get("permissions-policy")).toContain("camera=()");
  });
});

describe("connected apps on Free", () => {
  it("a Free login can connect 5 apps", async () => {
    const me = await register("oauth-cap-free@example.test", { plan: "free" });
    await fill("free-", 5, me.id, true);
    const reg = await registerClient();
    const q = new URLSearchParams({
      client_id: reg.body.client_id as string,
      redirect_uri: "https://agent.example/cb",
      response_type: "code",
      code_challenge: "A".repeat(43),
      code_challenge_method: "S256",
      state: "s",
    });
    const page = await api(`/oauth/authorize?${q}`, { as: me });
    const reqToken = /name="req" value="([^"]+)"/.exec(page.text)![1];
    const res = await exports.default.fetch(
      new Request(`${BASE}/oauth/authorize`, {
        method: "POST",
        headers: { Origin: BASE, "content-type": "application/x-www-form-urlencoded", cookie: me.cookie, "cf-connecting-ip": "10.81.0.9" },
        body: new URLSearchParams({ req: reqToken, decision: "approve", scope: "read" }),
        redirect: "manual",
      }),
    );
    expect(await res.text()).toContain("5 apps connected");
  });
});
