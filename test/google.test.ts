// "Continue with Google" (worker/routes/google.ts). Google's token endpoint is mocked
// here: every other outbound fetch throws, as in the isolation tests.
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GOOGLE_TOKEN_URL, STATE_COOKIE } from "../worker/routes/google.ts";
import { hashToken } from "../worker/routes/email.ts";
import { capturedEmails } from "../worker/lib/email.ts";
import {
  addMember,
  api,
  BASE,
  createApiKey,
  login,
  ok,
  PASSWORD,
  register,
  seedAnthropicKey,
  TERMS,
  waitForEmail,
  type Session,
} from "./helpers.ts";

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
  googleUser = { sub: `sub-${crypto.randomUUID()}`, email: `g-${crypto.randomUUID().slice(0, 8)}@gmail.com` };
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

/**
 * Starts a flow: a sign-in (GET start), or with `link` a connect for `as` through the
 * re-authenticating POST (its password unless `password` says otherwise).
 */
async function start(opts: { as?: Session; link?: boolean; password?: string | null; query?: string } = {}): Promise<Started> {
  let location: URL;
  let set: string | undefined;
  if (opts.link) {
    const password = opts.password === undefined ? PASSWORD : opts.password;
    const r = await api("/api/account/sign-in-methods/google/link", {
      method: "POST",
      as: opts.as,
      body: password === null ? {} : { password },
    });
    expect(r.status, r.text).toBe(200);
    location = new URL(r.body.url);
    set = r.headers.getSetCookie().find((c) => c.startsWith(`${STATE_COOKIE}=`));
  } else {
    const res = await raw(`/api/auth/google/start${opts.query ?? ""}`, opts.as ? [opts.as.cookie] : []);
    expect(res.status).toBe(302);
    location = new URL(res.headers.get("location")!);
    set = cookieNamed(res, STATE_COOKIE);
  }
  expect(set, "state cookie").toBeTruthy();
  currentNonce = location.searchParams.get("nonce")!;
  return {
    state: location.searchParams.get("state")!,
    nonce: currentNonce,
    challenge: location.searchParams.get("code_challenge")!,
    cookie: set!.split(";")[0],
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

const uid = () => crypto.randomUUID().slice(0, 8);
const linkGoogle = (s: Session, email = s.email, sub = `sub-${s.id}`) =>
  env.DB.prepare("INSERT INTO user_identities (provider, subject, user_id, email) VALUES ('google', ?, ?, ?)").bind(sub, s.id, email).run();
const googleLinkOf = (userId: string) =>
  env.DB.prepare("SELECT subject FROM user_identities WHERE user_id = ? AND provider = 'google'").bind(userId).first<{ subject: string }>();

describe("sign-in and sign-up", () => {
  it("a new address makes a new owner account: Free, verified, no password, Terms asked", async () => {
    // Any verified address may sign up, not only Google's own.
    googleUser.email = `new-${uid()}@example.test`;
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

  it("?return=account comes back to Settings > Account", async () => {
    const r = await callback(await start({ query: "?return=account" }));
    expect(r.session).toBeTruthy();
    expect(r.location.href).toBe(`${BASE}/settings/account`);
    // Anything else is ignored: no open redirect.
    const other = await callback(await start({ query: "?return=https://evil.example" }));
    expect(other.location.href).toBe(`${BASE}/`);
  });

  it("a verified owner on a Gmail address is linked, keeps password, sessions and keys, and is told", async () => {
    const owner = await register(`verified-${uid()}@gmail.com`);
    await createApiKey(owner);
    capturedEmails().length = 0;
    // Google's address in another case: emails compare case-insensitively.
    googleUser.email = owner.email.toUpperCase();
    const r = await googleSignIn();
    expect(r.session!.id).toBe(owner.id);
    expect((await identityOf(googleUser.sub))?.email).toBe(owner.email);
    expect((await api("/api/auth/me", { as: owner })).status).toBe(200);
    await login(owner.email);
    const keys = await env.DB.prepare("SELECT revoked_at FROM api_keys WHERE user_id = ?").bind(owner.id).all<{ revoked_at: string | null }>();
    expect(keys.results.every((k) => k.revoked_at === null)).toBe(true);
    const alert = await waitForEmail((m) => m.to === owner.email && m.subject.startsWith("Google sign-in was connected"));
    expect(alert.text).toMatch(/signed in with the Google account/);
    expect(alert.text).not.toMatch(/password was removed/);
  });

  it("an existing login on another domain is not linked automatically (link_manually)", async () => {
    const owner = await register(`corp-${uid()}@example.test`);
    googleUser.email = owner.email;
    const r = await googleSignIn();
    expect(r.error).toBe("link_manually");
    expect(r.session).toBeNull();
    expect(await identityOf(googleUser.sub)).toBeNull();
    await login(owner.email);
  });

  it("a Google Workspace account (hd claim) on that domain is linked", async () => {
    const owner = await register(`ws-${uid()}@example.test`);
    googleUser.email = owner.email;
    claimsOverride = { hd: "example.test" };
    const r = await googleSignIn();
    expect(r.session!.id).toBe(owner.id);
  });

  it("PRE-HIJACK: an owner who never verified the email loses password, sessions, keys, apps, client links and the Anthropic key", async () => {
    // Someone registered the victim's address with a password they know.
    const squatter = await register(`victim-${uid()}@gmail.com`, { verified: false });
    await createApiKey(squatter);
    const clientId = `client-${crypto.randomUUID()}`;
    const acme = await ok("/api/clients", { method: "POST", as: squatter, body: { name: "Acme" } });
    await seedAnthropicKey(squatter.id);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO oauth_clients (client_id, client_name, redirect_uris) VALUES (?, 'App', ?)").bind(
        clientId,
        JSON.stringify(["https://client.example/cb"]),
      ),
      env.DB.prepare(
        `INSERT INTO oauth_tokens (id, access_hash, refresh_hash, client_id, user_id, scopes, access_expires_at, refresh_expires_at)
         VALUES (?, ?, ?, ?, ?, 'read', '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z')`,
      ).bind(crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), clientId, squatter.id),
      // A public client link (creating one needs a confirmed owner now, so seeded).
      env.DB.prepare("INSERT INTO client_links (id, account_id, client_id, token_hash) VALUES (?, ?, ?, ?)").bind(
        crypto.randomUUID(),
        squatter.id,
        acme.client.id,
        crypto.randomUUID(),
      ),
    ]);

    capturedEmails().length = 0;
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
              (SELECT COUNT(*) FROM email_tokens WHERE user_id = u.id) AS links,
              (SELECT COUNT(*) FROM client_links WHERE account_id = u.id) AS client_links,
              (SELECT anthropic_key_enc FROM user_settings WHERE user_id = u.id) AS anthropic
         FROM users u WHERE u.id = ?`,
    )
      .bind(squatter.id)
      .first<{ email_verified_at: string | null; keys: number; tokens: number; links: number; client_links: number; anthropic: string | null }>();
    expect(row!.email_verified_at).not.toBeNull();
    expect(row!.keys).toBe(0);
    expect(row!.tokens).toBe(0);
    expect(row!.links).toBe(0);
    expect(row!.client_links).toBe(0);
    expect(row!.anthropic).toBeNull();
    // The person who owns the mailbox is in, and can set a password through a reset.
    expect((await api("/api/auth/me", { as: r.session })).status).toBe(200);
    expect((await ok("/api/account/sign-in-methods", { as: r.session })).has_password).toBe(false);
    const alert = await waitForEmail((m) => m.to === squatter.email && m.subject.startsWith("Google sign-in was connected"));
    expect(alert.text).toMatch(/password was removed/);
  });

  it("an unverified owner with members or viewers is not taken over (link_manually)", async () => {
    const owner = await register(`team-${uid()}@gmail.com`, { plan: "team" });
    await addMember(owner, `team-member-${uid()}@example.test`, "member");
    await env.DB.prepare("UPDATE users SET email_verified_at = NULL WHERE id = ?").bind(owner.id).run();
    googleUser.email = owner.email;
    const r = await googleSignIn();
    expect(r.error).toBe("link_manually");
    expect(await identityOf(googleUser.sub)).toBeNull();
    await login(owner.email); // nothing was cut
  });

  it("a verified member is linked without touching the password", async () => {
    const owner = await register(`owner-${uid()}@example.test`, { plan: "team" });
    const member = await addMember(owner, `member-${uid()}@gmail.com`, "member");
    await env.DB.prepare("UPDATE users SET email_verified_at = ? WHERE id = ?").bind(new Date().toISOString(), member.id).run();
    googleUser.email = member.email;
    const r = await googleSignIn();
    expect(r.session!.id).toBe(member.id);
    expect((await ok("/api/auth/me", { as: r.session })).user.role).toBe("member");
    expect((await api("/api/auth/me", { as: member })).status).toBe(200);
    await login(member.email);
    expect((await ok("/api/account/sign-in-methods", { as: member })).has_password).toBe(true);
  });

  it("an unverified member or viewer is refused (email_in_team)", async () => {
    const owner = await register(`owner-${uid()}@example.test`, { plan: "team" });
    const viewer = await addMember(owner, `viewer-${uid()}@gmail.com`, "viewer", { scope: "all" });
    await env.DB.prepare("UPDATE users SET email_verified_at = NULL WHERE id = ?").bind(viewer.id).run();
    googleUser.email = viewer.email;
    const r = await googleSignIn();
    expect(r.error).toBe("email_in_team");
    expect(await identityOf(googleUser.sub)).toBeNull();
    await login(viewer.email);
  });

  it("a login already connected to another Google account is not linked to a second one", async () => {
    const owner = await register(`two-${uid()}@gmail.com`);
    await linkGoogle(owner, owner.email, `sub-first-${owner.id}`);
    googleUser.email = owner.email;
    const r = await googleSignIn();
    expect(r.error).toBe("linked_other");
    expect(r.session).toBeNull();
    expect(await identityOf(googleUser.sub)).toBeNull();
  });
});

describe("connect while signed in", () => {
  it("needs the password, then links the login (even another address) and sends a security alert", async () => {
    const owner = await register(`connect-${uid()}@example.test`);
    const noPw = await api("/api/account/sign-in-methods/google/link", { method: "POST", as: owner, body: {} });
    expect(noPw.status).toBe(403);
    const wrong = await api("/api/account/sign-in-methods/google/link", { method: "POST", as: owner, body: { password: "wrong one!" } });
    expect(wrong.status).toBe(403);
    expect(wrong.headers.getSetCookie().some((c) => c.startsWith(STATE_COOKIE))).toBe(false);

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
    // A second connect is refused while one is connected.
    const again = await api("/api/account/sign-in-methods/google/link", { method: "POST", as: owner, body: { password: PASSWORD } });
    expect(again.status).toBe(409);
  });

  it("verifies the login's address on connect only where Google vouches for it (gmail or hd)", async () => {
    const verifiedAt = async (id: string) =>
      (await env.DB.prepare("SELECT email_verified_at AS v FROM users WHERE id = ?").bind(id).first<{ v: string | null }>())!.v;
    // Same non-Gmail address, no hd: linked, but the address stays unconfirmed.
    const corp = await register(`corp-connect-${uid()}@example.test`, { verified: false });
    googleUser.email = corp.email;
    expect((await callback(await start({ as: corp, link: true }), { as: corp })).error).toBeNull();
    expect((await identityOf(googleUser.sub))?.user_id).toBe(corp.id);
    expect(await verifiedAt(corp.id)).toBeNull();
    // A Workspace account (hd claim) on the same address confirms it.
    googleUser = { sub: `sub-${crypto.randomUUID()}`, email: "" };
    const ws = await register(`ws-connect-${uid()}@example.test`, { verified: false });
    googleUser.email = ws.email;
    claimsOverride = { hd: "example.test" };
    expect((await callback(await start({ as: ws, link: true }), { as: ws })).error).toBeNull();
    expect(await verifiedAt(ws.id)).not.toBeNull();
  });

  it("the old GET start?link=1 is only a sign-in, never a connect", async () => {
    const owner = await register(`oldlink-${uid()}@example.test`);
    const r = await callback(await start({ as: owner, query: "?link=1" }), { as: owner });
    expect(r.location.pathname).toBe("/");
    // It signed in (or up) the Google account itself, not linked it to `owner`.
    expect((await identityOf(googleUser.sub))?.user_id).not.toBe(owner.id);
    expect(await googleLinkOf(owner.id)).toBeNull();
  });

  it("refuses a Google account that opens another login", async () => {
    const other = await googleSignIn();
    const owner = await register(`taken-${uid()}@example.test`);
    const s = await start({ as: owner, link: true });
    const r = await callback(s, { as: owner });
    expect(r.error).toBe("taken");
    expect(r.location.pathname).toBe("/settings/account");
    expect((await identityOf(googleUser.sub))?.user_id).toBe(other.session!.id);
  });

  it("needs the same login at the end as at the start", async () => {
    const a = await register(`link-a-${uid()}@example.test`);
    const b = await register(`link-b-${uid()}@example.test`);
    const s = await start({ as: a, link: true });
    expect((await callback(s, { as: b })).error).toBe("signin_required");
    expect((await callback(s)).error).toBe("signin_required");
    expect(await identityOf(googleUser.sub)).toBeNull();
  });
});

describe("disconnect", () => {
  it("works for a login with a password, then answers 404", async () => {
    const owner = await register(`dis-${uid()}@example.test`);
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
    // Nor can a password be changed without one.
    const change = await api("/api/account/password", {
      method: "POST",
      as: r.session,
      body: { current_password: "whatever-it-is", new_password: "a new passphrase 42" },
    });
    expect(change.status).toBe(403);
    expect(change.body.error).toMatch(/no password yet/);
  });
});

describe("cutting access removes Google links", () => {
  it("a password change with 'also revoke' removes the link and says so; without it, keeps it", async () => {
    const owner = await register(`cut-${uid()}@example.test`);
    await linkGoogle(owner);
    const keep = await api("/api/account/password", {
      method: "POST",
      as: owner,
      body: { current_password: PASSWORD, new_password: "kept passphrase 42", revoke_api_keys: false },
    });
    expect(keep.status, keep.text).toBe(200);
    expect(keep.body.revoked.google).toBe(0);
    expect(await googleLinkOf(owner.id)).not.toBeNull();
    // This device's new session (the old one was cut with the change).
    const session = { ...owner, cookie: keep.headers.getSetCookie()[0].split(";")[0] };
    capturedEmails().length = 0;
    const cut = await ok("/api/account/password", {
      method: "POST",
      as: session,
      body: { current_password: "kept passphrase 42", new_password: "another passphrase 42", revoke_api_keys: true },
    });
    expect(cut.revoked.google).toBe(1);
    expect(await googleLinkOf(owner.id)).toBeNull();
    // The first change's email (no Google line) may still arrive: wait for this one.
    await waitForEmail(
      (m) => m.to === owner.email && m.subject.startsWith("Your Naykit password was changed") && /Google sign-in was disconnected/.test(m.text),
      "password email that mentions Google",
    );
  });

  it("sign out everywhere with 'also revoke' removes it, but never the only way in", async () => {
    const owner = await register(`soe-${uid()}@example.test`);
    await linkGoogle(owner);
    const r = await ok("/api/account/sign-out-everywhere", { method: "POST", as: owner, body: { revoke_api_keys: true } });
    expect(r.revoked.google).toBe(1);
    expect(await googleLinkOf(owner.id)).toBeNull();

    const g = await googleSignIn(); // a login without a password
    await ok("/api/account/terms", { method: "POST", as: g.session, body: { version: TERMS } });
    const out = await ok("/api/account/sign-out-everywhere", { method: "POST", as: g.session, body: { revoke_api_keys: true } });
    expect(out.revoked.google).toBe(0);
    expect(await googleLinkOf(g.session!.id)).not.toBeNull();
  });

  it("a password reset removes it and the email says so", async () => {
    const owner = await register(`reset-${uid()}@example.test`);
    await linkGoogle(owner);
    const token = `reset-token-${crypto.randomUUID()}`.replace(/[^A-Za-z0-9_-]/g, "");
    await env.DB.prepare("INSERT INTO email_tokens (token_hash, user_id, purpose, expires_at) VALUES (?, ?, 'reset', ?)")
      .bind(await hashToken(token), owner.id, new Date(Date.now() + 600_000).toISOString())
      .run();
    capturedEmails().length = 0;
    const r = await api("/api/auth/password-reset/confirm", { method: "POST", body: { token, password: "reset passphrase 42", revoke_api_keys: false } });
    expect(r.status, r.text).toBe(200);
    expect(await googleLinkOf(owner.id)).toBeNull();
    const mail = await waitForEmail((m) => m.to === owner.email && m.subject.startsWith("Your Naykit password was changed"));
    expect(mail.text).toMatch(/Google sign-in was disconnected/);
  });
});

describe("deleting a login without a password", () => {
  async function googleOnly(): Promise<Session> {
    const r = await googleSignIn();
    await ok("/api/account/terms", { method: "POST", as: r.session, body: { version: TERMS } });
    return r.session!;
  }
  const ageSessions = (userId: string, signedInAt: string | null) =>
    env.DB.prepare("UPDATE sessions SET signed_in_at = ? WHERE user_id = ?").bind(signedInAt, userId).run();

  it("works right after signing in with Google, without a password", async () => {
    const s = await googleOnly();
    const r = await api("/api/account/delete", { method: "POST", as: s, body: { confirm: "DELETE" } });
    expect(r.status, r.text).toBe(200);
    expect(await env.DB.prepare("SELECT 1 FROM users WHERE id = ?").bind(s.id).first()).toBeNull();
  });

  it("asks to sign in with Google again when the sign-in is older than 10 minutes", async () => {
    const s = await googleOnly();
    await ageSessions(s.id, new Date(Date.now() - 11 * 60_000).toISOString());
    const r = await api("/api/account/delete", { method: "POST", as: s, body: { confirm: "DELETE" } });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe("reauth_required");
    expect(r.body.error).toMatch(/Sign in with Google again/);
    expect(await env.DB.prepare("SELECT 1 FROM users WHERE id = ?").bind(s.id).first()).not.toBeNull();
  });

  it("a session handed over by 'sign out everywhere' does not count as a sign-in", async () => {
    const s = await googleOnly();
    const out = await api("/api/account/sign-out-everywhere", { method: "POST", as: s, body: {} });
    const cookie = out.headers.getSetCookie()[0].split(";")[0];
    const r = await api("/api/account/delete", { method: "POST", as: { ...s, cookie }, body: { confirm: "DELETE" } });
    expect(r.body.code).toBe("reauth_required");
  });

  it("still needs DELETE typed, and a login with a password still needs it", async () => {
    const s = await googleOnly();
    expect((await api("/api/account/delete", { method: "POST", as: s, body: {} })).status).toBe(400);
    const owner = await register(`pwdel-${uid()}@example.test`);
    expect((await api("/api/account/delete", { method: "POST", as: owner, body: { confirm: "DELETE" } })).status).toBe(400);
  });
});

describe("turned off", () => {
  async function offWith(values: Record<string, string | undefined>) {
    const e = env as unknown as Record<string, string | undefined>;
    const saved = Object.fromEntries(Object.keys(values).map((k) => [k, e[k]]));
    const owner = await register(`off-${uid()}@example.test`);
    expect((await ok("/api/auth/config")).google_enabled).toBe(true);
    for (const [k, v] of Object.entries(values)) {
      if (v === undefined) delete e[k];
      else e[k] = v;
    }
    try {
      expect((await ok("/api/auth/config")).google_enabled).toBe(false);
      for (const path of ["/api/auth/google/start", "/api/auth/google/callback?code=x&state=y"]) {
        const res = await raw(path);
        expect(res.status, path).toBe(404);
        expect(cookieNamed(res, STATE_COOKIE)).toBeUndefined();
      }
      expect((await api("/api/account/sign-in-methods", { as: owner })).status).toBe(404);
      expect((await api("/api/account/sign-in-methods/google", { method: "DELETE", as: owner })).status).toBe(404);
      const link = await api("/api/account/sign-in-methods/google/link", { method: "POST", as: owner, body: { password: PASSWORD } });
      expect(link.status).toBe(404);
      expect(tokenRequests).toHaveLength(0);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete e[k];
        else e[k] = v;
      }
    }
  }

  it("without the client secret every route answers 404", () => offWith({ GOOGLE_CLIENT_SECRET: undefined }));
  it("without email flows too (no way to set a password, no verified emails)", () => offWith({ EMAIL_FLOWS: undefined }));
});

describe("keep me signed in", () => {
  /** A whole Google sign-in started with `query`; the full Set-Cookie of the session. */
  async function signInWith(query: string): Promise<{ cookie: string; state: Record<string, unknown> }> {
    const s = await start({ query });
    // The choice travels in the signed state cookie (its body is base64url JSON).
    const body = s.cookie.slice(`${STATE_COOKIE}=`.length).split(".")[0];
    const state = JSON.parse(atob(body.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
    const res = await raw(`/api/auth/google/callback?code=test-code&state=${encodeURIComponent(s.state)}`, [s.cookie]);
    expect(res.status).toBe(302);
    const cookie = cookieNamed(res, SESSION);
    expect(cookie, "session cookie").toBeTruthy();
    return { cookie: cookie!, state };
  }

  it("without remember=1 the session cookie ends with the browser", async () => {
    const { cookie, state } = await signInWith("");
    expect(state.k).toBeUndefined();
    expect(cookie).not.toMatch(/Max-Age|Expires/i);
    for (const flag of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/"]) expect(cookie).toContain(flag);
  });

  it("remember=1 is carried through Google and gives a 30-day cookie, stored on the session", async () => {
    const { cookie, state } = await signInWith("?remember=1");
    expect(state.k).toBe(true);
    expect(cookie).toContain(`Max-Age=${60 * 60 * 24 * 30}`);
    const row = await env.DB.prepare("SELECT s.persistent FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.email = ?")
      .bind(googleUser.email)
      .first<{ persistent: number }>();
    expect(row?.persistent).toBe(1);
  });

  it.each([["?remember=yes"], ["?remember=true"], ["?remember=01"], ["?remember="]])("%s is not remember=1", async (query) => {
    const { cookie, state } = await signInWith(query);
    expect(state.k).toBeUndefined();
    expect(cookie).not.toMatch(/Max-Age/i);
  });
});

describe("from the OAuth consent page", () => {
  const authorize = (extra: Record<string, string> = {}) =>
    `/oauth/authorize?${new URLSearchParams({
      client_id: "naykit-windows",
      redirect_uri: "http://127.0.0.1:50123/callback",
      response_type: "code",
      code_challenge: "A".repeat(43),
      code_challenge_method: "S256",
      state: "app-state",
      ...extra,
    })}`;
  const googleLink = (html: string) => /href="(\/api\/auth\/google\/start[^"]+)"/.exec(html)?.[1].replace(/&amp;/g, "&");

  it.each([
    ["Windows", "naykit-windows", "http://127.0.0.1:50123/callback"],
    ["Android", "naykit-android", "com.naykit.app:/oauth/callback"],
    ["iOS", "naykit-ios", "com.naykit.app:/oauth/callback"],
    ["Mac", "naykit-macos", "com.naykit.app:/oauth/callback"],
  ])("signs in with Google, comes back and still asks for consent (%s)", async (name, client_id, redirect_uri) => {
    // A login with no password, its Terms accepted.
    const first = await callback(await start());
    const as = { id: "", email: googleUser.email, cookie: first.session! } as Session;
    await ok("/api/account/terms", { method: "POST", as, body: { version: TERMS } });

    const link = googleLink(await (await raw(authorize({ client_id, redirect_uri }))).text())!;
    const s = await start({ query: link.slice("/api/auth/google/start".length) });
    const r = await callback(s);
    expect(r.location.origin + r.location.pathname).toBe(`${BASE}/oauth/authorize`);
    expect(r.error).toBeNull();

    const page = await (await raw(r.location.pathname + r.location.search, [r.session!])).text();
    expect(page).toContain(googleUser.email);
    expect(page).toContain(`Sign in to Naykit for ${name}`);
    expect(googleLink(page)).toBeUndefined();
    const req = /name="req" value="([^"]+)"/.exec(page)![1];
    const done = await exports.default.fetch(
      new Request(`${BASE}/oauth/authorize`, {
        method: "POST",
        headers: { Origin: BASE, cookie: r.session!, "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "10.78.0.1" },
        body: new URLSearchParams({ req, decision: "approve" }),
        redirect: "manual",
      }),
    );
    expect(done.headers.get("location")!.split("?")[0]).toBe(redirect_uri);
    const to = new URL(done.headers.get("location")!);
    expect(to.searchParams.get("state")).toBe("app-state");
    expect(to.searchParams.get("code")).toBeTruthy();
  });

  it("a refusal at Google comes back to the consent page with the reason", async () => {
    const link = googleLink(await (await raw(authorize())).text())!;
    const s = await start({ query: link.slice("/api/auth/google/start".length) });
    const r = await callback(s, { params: `error=access_denied&state=${s.state}` });
    expect(r.location.pathname).toBe("/oauth/authorize");
    const page = await (await raw(r.location.pathname + r.location.search)).text();
    expect(page).toContain("Google sign-in was cancelled.");
    expect(googleLink(page)).toBeTruthy();
  });

  it("comes back only for a request this server signed", async () => {
    for (const req of ["", "https://evil.example/", "a.b.c"]) {
      const res = await raw(`/api/auth/google/start?return=oauth&req=${encodeURIComponent(req)}`);
      const to = new URL(res.headers.get("location")!);
      expect(to.origin + to.pathname).toBe(`${BASE}/`);
      expect(to.searchParams.get("google_error")).toBe("expired");
      expect((await raw(`/oauth/authorize?req=${encodeURIComponent(req)}`)).status).toBe(400);
    }
    const odd = await raw(`/oauth/authorize?req=x&google_error=<script>`);
    expect(await odd.text()).not.toContain("<script>");
  });

  it("the longest request offered fits in a cookie; a longer one gets no Google link", async () => {
    let offered = 0;
    for (const n of [100, 800, 1200, 1500, 3000]) {
      const link = googleLink(await (await raw(authorize({ state: "s".repeat(n) }))).text());
      if (!link) continue;
      offered = n;
      const s = await start({ query: link.slice("/api/auth/google/start".length) });
      expect(s.cookie.length).toBeLessThan(4000);
      expect((await callback(s)).location.pathname).toBe("/oauth/authorize");
    }
    expect(offered).toBeGreaterThanOrEqual(800);
    expect(offered).toBeLessThan(3000);
  });
});
