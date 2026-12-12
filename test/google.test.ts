// "Continue with Google" (worker/routes/google.ts). Google's token endpoint is mocked
// here: every other outbound fetch throws, as in the isolation tests.
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GOOGLE_TOKEN_URL, STATE_COOKIE } from "../worker/routes/google.ts";
import { capturedEmails } from "../worker/lib/email.ts";
import { addMember, api, BASE, createApiKey, login, ok, PASSWORD, register, TERMS, waitForEmail, type Session } from "./helpers.ts";

const CLIENT_ID = "test-client.apps.googleusercontent.com";

/** What the mocked token endpoint puts in the next id_token (merged over the defaults). */
let claimsOverride: Record<string, unknown> = {};
/** The identity the next Google sign-in returns. */
let googleUser = { sub: "", email: "" };
/** The form bodies Google's token endpoint received. */
let tokenRequests: URLSearchParams[] = [];
/** The nonce the current flow sent to Google (the mocked id_token echoes it). */
let currentNonce = "";

function b64url(s: string): string {
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function idToken(claims: Record<string, unknown>): string {
  return `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify(claims))}.c2lnbmF0dXJl`;
}

beforeAll(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url !== GOOGLE_TOKEN_URL) throw new Error(`outbound fetch is not allowed: ${url}`);
    const form = new URLSearchParams(String(init?.body ?? ""));
    tokenRequests.push(form);
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iss: "https://accounts.google.com",
      aud: CLIENT_ID,
      azp: CLIENT_ID,
      sub: googleUser.sub,
      email: googleUser.email,
      email_verified: true,
      nonce: currentNonce,
      iat: now,
      exp: now + 3600,
      ...claimsOverride,
    };
    return new Response(JSON.stringify({ access_token: "ya29.test", id_token: idToken(claims), token_type: "Bearer" }), {
      headers: { "content-type": "application/json" },
    });
  });
});

afterAll(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  claimsOverride = {};
  tokenRequests = [];
  googleUser = { sub: `sub-${crypto.randomUUID()}`, email: `g-${crypto.randomUUID().slice(0, 8)}@gmail.test` };
});

let ipSeq = 0;
async function raw(path: string, cookies: string[] = []): Promise<Response> {
  ipSeq += 1;
  const headers: Record<string, string> = { "cf-connecting-ip": `10.77.${(ipSeq >> 8) & 255}.${ipSeq & 255}` };
  if (cookies.length) headers.cookie = cookies.join("; ");
  return exports.default.fetch(new Request(`${BASE}${path}`, { headers, redirect: "manual" }));
}

const setCookies = (res: Response) => res.headers.getSetCookie();
const cookieNamed = (res: Response, name: string) => setCookies(res).find((c) => c.startsWith(`${name}=`));
const SESSION = "__Host-tm_session";

interface Started {
  state: string;
  nonce: string;
  challenge: string;
  /** `name=value` of the state cookie. */
  cookie: string;
  location: URL;
}

async function start(opts: { as?: Session; link?: boolean } = {}): Promise<Started> {
  const res = await raw(`/api/auth/google/start${opts.link ? "?link=1" : ""}`, opts.as ? [opts.as.cookie] : []);
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get("location")!);
  const set = cookieNamed(res, STATE_COOKIE)!;
  expect(set, "state cookie").toBeTruthy();
  currentNonce = location.searchParams.get("nonce")!;
  return {
    state: location.searchParams.get("state")!,
    nonce: currentNonce,
    challenge: location.searchParams.get("code_challenge")!,
    cookie: set.split(";")[0],
    location,
  };
}

async function callback(s: Started, opts: { as?: Session; state?: string; params?: string; cookie?: string | null } = {}) {
  const query = opts.params ?? `code=test-code&state=${encodeURIComponent(opts.state ?? s.state)}`;
  const cookies = [opts.cookie === undefined ? s.cookie : opts.cookie, opts.as?.cookie].filter((c): c is string => !!c);
  const res = await raw(`/api/auth/google/callback?${query}`, cookies);
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get("location")!);
  // The state cookie is single use: cleared on every answer.
  expect(cookieNamed(res, STATE_COOKIE)).toMatch(/Max-Age=0/);
  const session = cookieNamed(res, SESSION);
  return { location, error: location.searchParams.get("google_error"), session: session ? session.split(";")[0] : null };
}

/** A whole sign-in: start, Google, callback. Returns the new session (or the error). */
async function googleSignIn(): Promise<{ session: Session | null; error: string | null; location: URL }> {
  const s = await start();
  const r = await callback(s);
  if (!r.session) return { session: null, error: r.error, location: r.location };
  const me = await api("/api/auth/me", { as: { id: "", email: "", cookie: r.session } });
  expect(me.status, me.text).toBe(200);
  return { session: { id: me.body.user.id, email: me.body.user.email, cookie: r.session }, error: null, location: r.location };
}

const userCount = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first<{ n: number }>())!.n;
const identityOf = (sub: string) =>
  env.DB.prepare("SELECT user_id, email FROM user_identities WHERE provider = 'google' AND subject = ?").bind(sub).first<{ user_id: string; email: string }>();

async function sha256b64url(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return b64url(String.fromCharCode(...d));
}

describe("start", () => {
  it("redirects to Google with PKCE (S256), a nonce and a signed, short-lived state cookie", async () => {
    const res = await raw("/api/auth/google/start");
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("location")!);
    expect(`${loc.origin}${loc.pathname}`).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    const p = loc.searchParams;
    expect(p.get("client_id")).toBe(CLIENT_ID);
    expect(p.get("redirect_uri")).toBe(`${BASE}/api/auth/google/callback`);
    expect(p.get("response_type")).toBe("code");
    expect(p.get("scope")).toBe("openid email");
    expect(p.get("code_challenge_method")).toBe("S256");
    expect(p.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(p.get("prompt")).toBe("select_account");
    expect(p.get("state")!.length).toBeGreaterThanOrEqual(43);
    expect(p.get("nonce")!.length).toBeGreaterThanOrEqual(43);
    const cookie = cookieNamed(res, STATE_COOKIE)!;
    for (const flag of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/", "Max-Age=600"]) expect(cookie).toContain(flag);
    expect(cookie).not.toMatch(/Domain=/i);
    // The verifier itself never leaves in the URL.
    expect(loc.search).not.toContain("code_verifier");
  });

  it("sends the code verifier and client secret to the token endpoint only", async () => {
    const s = await start();
    await callback(s);
    expect(tokenRequests).toHaveLength(1);
    const form = tokenRequests[0];
    expect(form.get("grant_type")).toBe("authorization_code");
    expect(form.get("code")).toBe("test-code");
    expect(form.get("client_id")).toBe(CLIENT_ID);
    expect(form.get("client_secret")).toBe("test-google-secret-not-used-anywhere-else");
    expect(form.get("redirect_uri")).toBe(`${BASE}/api/auth/google/callback`);
    expect(await sha256b64url(form.get("code_verifier")!)).toBe(s.challenge);
  });

  it("goes to APP_HOST first when the request came on another host", async () => {
    const e = env as unknown as Record<string, string | undefined>;
    e.APP_HOST = "app.naykit.test";
    try {
      const res = await raw("/api/auth/google/start");
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("https://app.naykit.test/api/auth/google/start");
      expect(cookieNamed(res, STATE_COOKIE)).toBeUndefined();
    } finally {
      e.APP_HOST = "";
    }
  });
});

describe("callback refuses", () => {
  async function refused(run: (s: Started) => Promise<{ error: string | null; session: string | null }>, code: string) {
    const users = await userCount();
    const s = await start();
    const r = await run(s);
    expect(r.error).toBe(code);
    expect(r.session).toBeNull();
    expect(await userCount()).toBe(users);
    expect(await identityOf(googleUser.sub)).toBeNull();
  }

  it("no state cookie", () => refused((s) => callback(s, { cookie: null }), "expired"));
  it("a different state", () => refused((s) => callback(s, { state: "x".repeat(43) }), "expired"));
  it("a tampered state cookie", () =>
    refused((s) => callback(s, { cookie: s.cookie.replace(/\.(.)/, (_m, c) => `.${c === "A" ? "B" : "A"}`) }), "expired"));
  it("an expired or foreign cookie value", () => refused((s) => callback(s, { cookie: `${STATE_COOKIE}=garbage` }), "expired"));
  it("the person cancelling at Google", () =>
    refused((s) => callback(s, { params: `error=access_denied&state=${encodeURIComponent(s.state)}` }), "cancelled"));

  for (const [label, override, code] of [
    ["another audience", { aud: "someone-else.apps.googleusercontent.com" }, "failed"],
    ["an audience list without our azp", { aud: [CLIENT_ID, "other"], azp: "other" }, "failed"],
    ["another issuer", { iss: "https://evil.example" }, "failed"],
    ["another nonce", { nonce: "not-the-nonce" }, "failed"],
    ["an expired token", { exp: Math.floor(Date.now() / 1000) - 10 }, "failed"],
    ["an unverified email", { email_verified: false }, "unverified"],
    ["email_verified as a string", { email_verified: "true" }, "unverified"],
    ["a missing email", { email: undefined }, "failed"],
  ] as const) {
    it(label, () =>
      refused(async (s) => {
        claimsOverride = { ...override };
        return callback(s);
      }, code),
    );
  }

  it("a token endpoint error", async () => {
    vi.mocked(globalThis.fetch).mockImplementationOnce(async () => new Response('{"error":"invalid_grant"}', { status: 400 }));
    await refused((s) => callback(s), "failed");
  });

  it("the same state twice (the cookie is cleared after use)", async () => {
    const s = await start();
    const first = await callback(s);
    expect(first.session).toBeTruthy();
    // A replay without the cookie (the browser dropped it) is refused.
    const again = await callback(s, { cookie: null });
    expect(again.error).toBe("expired");
  });
});

describe("sign-in and sign-up", () => {
  it("a new address makes a new owner account: Free, verified, no password, Terms asked", async () => {
    const users = await userCount();
    const r = await googleSignIn();
    expect(r.error).toBeNull();
    expect(r.location.href).toBe(`${BASE}/`);
    expect(await userCount()).toBe(users + 1);
    const me = await ok("/api/auth/me", { as: r.session });
    expect(me.user.email).toBe(googleUser.email);
    expect(me.user.role).toBe("owner");
    expect(me.user.plan).toBe("free");
    expect(me.user.email_verified).toBe(true);
    expect(me.user.onboarding_pending).toBe(true);
    // Registration records consent with the sign-up; a Google sign-up has not given it.
    expect(me.user.terms_pending).toBe(TERMS);
    const gated = await api("/api/boards", { as: r.session });
    expect(gated.status).toBe(403);
    expect(gated.body.code).toBe("terms_pending");
    await ok("/api/account/terms", { method: "POST", as: r.session, body: { version: TERMS } });
    const boards = await ok("/api/boards", { as: r.session });
    expect(boards.boards.map((b: { name: string }) => b.name)).toEqual(["My Board"]);
    // No password: a password login fails like a wrong one.
    const pw = await api("/api/auth/login", { method: "POST", body: { email: googleUser.email, password: PASSWORD } });
    expect(pw.status).toBe(401);
    expect((await identityOf(googleUser.sub))?.user_id).toBe(r.session!.id);
    const methods = await ok("/api/account/sign-in-methods", { as: r.session });
    expect(methods.has_password).toBe(false);
    expect(methods.google.email).toBe(googleUser.email);
  });

  it("the same Google account later opens the same login", async () => {
    const first = await googleSignIn();
    const users = await userCount();
    const second = await googleSignIn();
    expect(second.session!.id).toBe(first.session!.id);
    expect(await userCount()).toBe(users);
  });

  it("a verified owner with that email is linked and keeps password, sessions and keys", async () => {
    const owner = await register(`verified-${crypto.randomUUID().slice(0, 8)}@example.test`);
    const key = await createApiKey(owner);
    // Google's address in another case: emails compare case-insensitively.
    googleUser.email = owner.email.toUpperCase();
    const r = await googleSignIn();
    expect(r.session!.id).toBe(owner.id);
    expect((await identityOf(googleUser.sub))?.email).toBe(owner.email);
    expect((await api("/api/auth/me", { as: owner })).status).toBe(200);
    await login(owner.email);
    const keys = await env.DB.prepare("SELECT revoked_at FROM api_keys WHERE user_id = ?").bind(owner.id).all<{ revoked_at: string | null }>();
    expect(keys.results.every((k) => k.revoked_at === null)).toBe(true);
    expect(key).toBeTruthy();
  });

  it("PRE-HIJACK: an owner who never verified the email loses the password, sessions, keys and apps", async () => {
    // Someone registered the victim's address with a password they know.
    const squatter = await register(`victim-${crypto.randomUUID().slice(0, 8)}@example.test`, { verified: false });
    await createApiKey(squatter);
    const clientId = `client-${crypto.randomUUID()}`;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO oauth_clients (client_id, client_name, redirect_uris) VALUES (?, 'App', ?)").bind(
        clientId,
        JSON.stringify(["https://client.example/cb"]),
      ),
      env.DB.prepare(
        `INSERT INTO oauth_tokens (id, access_hash, refresh_hash, client_id, user_id, scopes, access_expires_at, refresh_expires_at)
         VALUES (?, ?, ?, ?, ?, 'read', '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z')`,
      ).bind(crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), clientId, squatter.id),
    ]);

    googleUser.email = squatter.email;
    const r = await googleSignIn();
    expect(r.session!.id).toBe(squatter.id);

    // The squatter's way in is gone: the session, the password, the key and the app.
    expect((await api("/api/auth/me", { as: squatter })).status).toBe(401);
    const pw = await api("/api/auth/login", { method: "POST", body: { email: squatter.email, password: PASSWORD } });
    expect(pw.status).toBe(401);
    const row = await env.DB.prepare(
      `SELECT u.email_verified_at,
              (SELECT COUNT(*) FROM api_keys WHERE user_id = u.id AND revoked_at IS NULL) AS keys,
              (SELECT COUNT(*) FROM oauth_tokens WHERE user_id = u.id AND revoked_at IS NULL) AS tokens,
              (SELECT COUNT(*) FROM email_tokens WHERE user_id = u.id) AS links
         FROM users u WHERE u.id = ?`,
    )
      .bind(squatter.id)
      .first<{ email_verified_at: string | null; keys: number; tokens: number; links: number }>();
    expect(row!.email_verified_at).not.toBeNull();
    expect(row!.keys).toBe(0);
    expect(row!.tokens).toBe(0);
    expect(row!.links).toBe(0);
    // The person who owns the mailbox is in, and can set a password through a reset.
    expect((await api("/api/auth/me", { as: r.session })).status).toBe(200);
    expect((await ok("/api/account/sign-in-methods", { as: r.session })).has_password).toBe(false);
  });

  it("a member is linked without touching the password", async () => {
    const owner = await register(`owner-${crypto.randomUUID().slice(0, 8)}@example.test`, { plan: "team" });
    const member = await addMember(owner, `member-${crypto.randomUUID().slice(0, 8)}@example.test`, "member");
    await env.DB.prepare("UPDATE users SET email_verified_at = NULL WHERE id = ?").bind(member.id).run();
    googleUser.email = member.email;
    const r = await googleSignIn();
    expect(r.session!.id).toBe(member.id);
    expect((await ok("/api/auth/me", { as: r.session })).user.role).toBe("member");
    expect((await api("/api/auth/me", { as: member })).status).toBe(200);
    await login(member.email);
    expect((await ok("/api/account/sign-in-methods", { as: member })).has_password).toBe(true);
  });

  it("a login already connected to another Google account is not linked to a second one", async () => {
    const owner = await register(`two-${crypto.randomUUID().slice(0, 8)}@example.test`);
    await env.DB.prepare("INSERT INTO user_identities (provider, subject, user_id, email) VALUES ('google', ?, ?, ?)")
      .bind(`sub-first-${owner.id}`, owner.id, owner.email)
      .run();
    googleUser.email = owner.email;
    const r = await googleSignIn();
    expect(r.error).toBe("linked_other");
    expect(r.session).toBeNull();
    expect(await identityOf(googleUser.sub)).toBeNull();
  });
});

describe("connect while signed in", () => {
  it("links the signed-in login, even with another Google address, and sends a security alert", async () => {
    const owner = await register(`connect-${crypto.randomUUID().slice(0, 8)}@example.test`);
    capturedEmails().length = 0;
    const s = await start({ as: owner, link: true });
    const r = await callback(s, { as: owner });
    expect(r.error).toBeNull();
    expect(r.location.href).toBe(`${BASE}/settings/account?google=linked`);
    expect(r.session).toBeNull(); // the current session stays
    expect(await identityOf(googleUser.sub)).toEqual({ user_id: owner.id, email: googleUser.email });
    const methods = await ok("/api/account/sign-in-methods", { as: owner });
    expect(methods).toMatchObject({ has_password: true, google: { email: googleUser.email } });
    const alert = await waitForEmail((m) => m.to === owner.email && m.subject.startsWith("Google sign-in was connected"));
    expect(alert.text).not.toContain(googleUser.sub);
    // The Google account now opens this login.
    expect((await googleSignIn()).session!.id).toBe(owner.id);
  });

  it("refuses a Google account that opens another login", async () => {
    const other = await googleSignIn();
    const owner = await register(`taken-${crypto.randomUUID().slice(0, 8)}@example.test`);
    const s = await start({ as: owner, link: true });
    const r = await callback(s, { as: owner });
    expect(r.error).toBe("taken");
    expect(r.location.pathname).toBe("/settings/account");
    expect((await identityOf(googleUser.sub))?.user_id).toBe(other.session!.id);
  });

  it("needs the same login at the end as at the start", async () => {
    const a = await register(`link-a-${crypto.randomUUID().slice(0, 8)}@example.test`);
    const b = await register(`link-b-${crypto.randomUUID().slice(0, 8)}@example.test`);
    const s = await start({ as: a, link: true });
    expect((await callback(s, { as: b })).error).toBe("signin_required");
    expect((await callback(s)).error).toBe("signin_required");
    expect(await identityOf(googleUser.sub)).toBeNull();
    // Starting a connect while signed out goes back with an error, no cookie.
    const res = await raw("/api/auth/google/start?link=1");
    expect(new URL(res.headers.get("location")!).searchParams.get("google_error")).toBe("signin_required");
    expect(cookieNamed(res, STATE_COOKIE)).toBeUndefined();
  });
});

describe("disconnect", () => {
  it("works for a login with a password, then answers 404", async () => {
    const owner = await register(`dis-${crypto.randomUUID().slice(0, 8)}@example.test`);
    await callback(await start({ as: owner, link: true }), { as: owner });
    expect((await api("/api/account/sign-in-methods/google", { method: "DELETE", as: owner })).status).toBe(200);
    expect(await identityOf(googleUser.sub)).toBeNull();
    expect((await ok("/api/account/sign-in-methods", { as: owner })).google).toBeNull();
    const again = await api("/api/account/sign-in-methods/google", { method: "DELETE", as: owner });
    expect(again.status).toBe(404);
  });

  it("is refused while the login has no password", async () => {
    const r = await googleSignIn();
    await ok("/api/account/terms", { method: "POST", as: r.session, body: { version: TERMS } });
    const res = await api("/api/account/sign-in-methods/google", { method: "DELETE", as: r.session });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/Forgot password/);
    expect(await identityOf(googleUser.sub)).not.toBeNull();
    // Nor can a password change or account deletion be done without one.
    const change = await api("/api/account/password", {
      method: "POST",
      as: r.session,
      body: { current_password: "whatever-it-is", new_password: "a new passphrase 42" },
    });
    expect(change.status).toBe(403);
    expect(change.body.error).toMatch(/no password yet/);
  });
});

describe("turned off", () => {
  it("without the secret every route answers 404 and the config says so", async () => {
    const e = env as unknown as Record<string, string | undefined>;
    const saved = e.GOOGLE_CLIENT_SECRET;
    const owner = await register(`off-${crypto.randomUUID().slice(0, 8)}@example.test`);
    expect((await ok("/api/auth/config")).google_enabled).toBe(true);
    delete e.GOOGLE_CLIENT_SECRET;
    try {
      expect((await ok("/api/auth/config")).google_enabled).toBe(false);
      for (const path of ["/api/auth/google/start", "/api/auth/google/callback?code=x&state=y"]) {
        const res = await raw(path);
        expect(res.status, path).toBe(404);
        expect(cookieNamed(res, STATE_COOKIE)).toBeUndefined();
      }
      expect((await api("/api/account/sign-in-methods", { as: owner })).status).toBe(404);
      expect((await api("/api/account/sign-in-methods/google", { method: "DELETE", as: owner })).status).toBe(404);
      expect(tokenRequests).toHaveLength(0);
    } finally {
      e.GOOGLE_CLIENT_SECRET = saved;
    }
  });
});
