// Native apps (worker/nativeAuth.ts): sign-in as a built-in OAuth client, /api with an
// "app" token, one grant per device, and what such a token must never do.
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { addMember, api, BASE, createApiKey, ok, PASSWORD, register, seedAccount, snapshot, waitForEmail, type Session } from "./helpers.ts";
import { consentUrl, parseAuthStart } from "../src/connect.ts";

const CLIENT = "naykit-windows";
const sha = async (s: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");
const REDIRECT = "http://127.0.0.1:49731/callback";
let ip = 0;
const nextIp = () => `10.92.${(++ip >> 8) & 255}.${ip & 255}`;

const b64u = (buf: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function form(path: string, body: Record<string, string>, cookie?: string): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": nextIp() };
  if (cookie !== undefined) headers.Origin = BASE; // the consent form ("" = signed out)
  if (cookie) headers.cookie = cookie;
  return exports.default.fetch(new Request(`${BASE}${path}`, { method: "POST", headers, body: new URLSearchParams(body), redirect: "manual" }));
}

interface Tokens {
  access_token: string;
  refresh_token: string;
  scope: string;
}

async function connect(as: Session, opts: { clientId?: string; redirect?: string; scope?: string; formScope?: string; device?: string } = {}) {
  const clientId = opts.clientId ?? CLIENT;
  const redirect = opts.redirect ?? REDIRECT;
  const verifier = b64u(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64u(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const q = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirect,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "s",
    ...(opts.scope ? { scope: opts.scope } : {}),
  });
  const page = await api(`/oauth/authorize?${q}`, { as });
  const req = /name="req" value="([^"]+)"/.exec(page.text)![1];
  const approved = await form("/oauth/authorize", { req, decision: "approve", ...(opts.formScope ? { scope: opts.formScope } : {}) }, as.cookie);
  const location = approved.headers.get("location");
  if (!location) return { page: page.text, tokens: null as Tokens | null };
  const code = new URL(location).searchParams.get("code")!;
  const res = await form("/oauth/token", {
    grant_type: "authorization_code",
    code,
    redirect_uri: redirect,
    client_id: clientId,
    code_verifier: verifier,
    ...(opts.device ? { device_name: opts.device } : {}),
  });
  expect(res.status).toBe(200);
  return { page: page.text, tokens: (await res.json()) as Tokens };
}

const signIn = async (as: Session, device?: string): Promise<Tokens> => (await connect(as, { device })).tokens!;
const refresh = (token: string) => form("/oauth/token", { grant_type: "refresh_token", refresh_token: token, client_id: CLIENT });

/** A call as the native app makes it: Bearer, no Origin, no cookie (unless given). */
async function call(token: string, path: string, method = "GET", body?: unknown, extra: Record<string, string> = {}) {
  const res = await exports.default.fetch(
    new Request(`${BASE}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "cf-connecting-ip": nextIp(),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...extra,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  );
  const text = await res.text();
  return { status: res.status, text, body: text ? JSON.parse(text) : null };
}

describe("signing in", () => {
  it("gives a token that reads and writes as the login", async () => {
    const me = await register("native-basic@example.test");
    const { page, tokens } = await connect(me, { device: "Office PC" });
    expect(page).toContain("Sign in to Naykit for Windows");
    expect(page).not.toContain('name="scope"');
    expect(tokens!.scope).toBe("app");
    expect((await call(tokens!.access_token, "/api/auth/me")).body.user.id).toBe(me.id);
    const made = await call(tokens!.access_token, "/api/boards", "POST", { name: "From Windows" });
    expect(made.status).toBe(201);
    expect((await ok("/api/boards", { as: me })).boards.map((b: { name: string }) => b.name)).toContain("From Windows");
    const mail = await waitForEmail((m) => m.to === me.email && m.subject.includes("from an app"));
    expect(mail.text).toContain("Office PC");
  });

  it("only a loopback redirect is accepted", async () => {
    const q = new URLSearchParams({
      client_id: CLIENT,
      redirect_uri: "https://evil.example/callback",
      response_type: "code",
      code_challenge: "A".repeat(43),
      code_challenge_method: "S256",
    });
    const r = await api(`/oauth/authorize?${q}`);
    expect(r.status).toBe(400);
    expect(r.text).toContain("does not match");
  });

  it("a registered client cannot get scope app, by request or by form", async () => {
    const me = await register("native-fake@example.test");
    const redirect = "https://agent.example/cb";
    const reg = await api("/oauth/register", {
      method: "POST",
      body: { client_name: "Naykit for Windows", redirect_uris: [redirect], first_party: 1, scope: "app" },
    });
    const clientId = reg.body.client_id as string;
    expect((await connect(me, { clientId, redirect, scope: "app", formScope: "app" })).tokens).toBeNull();
    const { tokens } = await connect(me, { clientId, redirect, scope: "app read", formScope: "read" });
    expect(tokens!.scope).toBe("read");
    expect((await call(tokens!.access_token, "/api/boards")).status).toBe(401);
  });

  it("does not use up the connected-apps limit", async () => {
    const me = await register("native-cap@example.test", { plan: "free" });
    const redirect = "https://agent.example/cb";
    await signIn(me);
    for (let i = 0; i < 5; i++) {
      const reg = await api("/oauth/register", { method: "POST", body: { client_name: `A${i}`, redirect_uris: [redirect] } });
      expect((await connect(me, { clientId: reg.body.client_id, redirect, formScope: "read" })).tokens).not.toBeNull();
    }
    expect((await signIn(me)).scope).toBe("app"); // and a full list does not block the app
  });
});

describe("Naykit for Android", () => {
  const ANDROID = "naykit-android";
  const RELEASE = "com.naykit.app:/oauth/callback";
  const authorize = (redirect: string | null, as?: Session, clientId = ANDROID) =>
    api(
      `/oauth/authorize?${new URLSearchParams({
        client_id: clientId,
        ...(redirect === null ? {} : { redirect_uri: redirect }),
        response_type: "code",
        code_challenge: "A".repeat(43),
        code_challenge_method: "S256",
        state: "app-state_1",
      })}`,
      { as },
    );
  const requestOf = (html: string) => /name="req" value="([^"]+)"/.exec(html)![1];
  const submit = (body: Record<string, string>, cookie = "") => form("/oauth/authorize", body, cookie);

  it("signs in, refreshes and signs out", async () => {
    const me = await register("android@example.test");
    const { page, tokens } = await connect(me, { clientId: ANDROID, redirect: RELEASE, device: "Pixel 8" });
    expect(page).toContain("Sign in to Naykit for Android");
    expect(page).not.toMatch(/computer|page that opens next/);
    expect(page).toContain("We cannot check which app is asking");
    expect(page).toContain("never send its address to anyone");
    expect(tokens!.scope).toBe("app");
    expect((await call(tokens!.access_token, "/api/auth/me")).body.user.id).toBe(me.id);
    const { apps } = await ok("/api/account/sessions", { as: me });
    expect(apps.map((x: { app_name: string; device_name: string }) => [x.app_name, x.device_name])).toEqual([["Naykit for Android", "Pixel 8"]]);
    const mail = await waitForEmail((m) => m.to === me.email && m.subject.includes("from an app"));
    expect(mail.text).toContain("Naykit for Android was signed in");
    expect(mail.text).toContain('on a device named "Pixel 8"');

    const again = (token: string, client_id: string) => form("/oauth/token", { grant_type: "refresh_token", refresh_token: token, client_id });
    expect((await again(tokens!.refresh_token, CLIENT)).status).toBe(400); // another app's id
    const res = await again(tokens!.refresh_token, ANDROID);
    expect(res.status).toBe(200);
    const next = (await res.json()) as Tokens;
    expect((await call(tokens!.access_token, "/api/boards")).status).toBe(401);
    expect((await call(next.access_token, "/api/boards")).status).toBe(200);

    await form("/oauth/revoke", { token: next.refresh_token, client_id: CLIENT }); // not this client's: no effect
    expect((await call(next.access_token, "/api/boards")).status).toBe(200);
    expect((await form("/oauth/revoke", { token: next.refresh_token, client_id: ANDROID })).status).toBe(200);
    expect((await call(next.access_token, "/api/boards")).status).toBe(401);
    expect((await again(next.refresh_token, ANDROID)).status).toBe(400);
  });

  it("signs in with email and password on the consent page", async () => {
    const me = await register("android-password@example.test");
    const req = requestOf((await authorize(RELEASE)).text);
    const wrong = await submit({ req, decision: "approve", email: me.email, password: "not the password" });
    expect(wrong.status).toBe(200);
    expect(wrong.headers.get("content-security-policy")).toContain("form-action 'self' com.naykit.app:;");
    const done = await submit({ req, decision: "approve", email: me.email, password: PASSWORD });
    expect(done.status).toBe(303);
    expect(done.headers.get("location")).toMatch(/^com\.naykit\.app:\/oauth\/callback\?code=tmc_[^&]+&state=app-state_1&iss=/);
  });

  describe("use another account", () => {
    const count = async (id: string) =>
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND revoked_at IS NULL").bind(id).first<{ n: number }>())!.n;

    it("signs the app in as the other login and leaves the browser as it was", async () => {
      const mine = await register("android-other-a@example.test");
      const other = await register("android-other-b@example.test");
      const first = (await authorize(RELEASE, mine)).text;
      expect(first).toContain(mine.email);
      expect(first).not.toContain('name="password"');
      expect(first).not.toContain("Create an account");
      const link = /href="([^"]+)">Use another account/.exec(first)![1].replace(/&amp;/g, "&");
      const page = await api(link, { as: mine });
      expect(page.text).toContain('name="password"');
      expect(page.text).not.toContain(mine.email);
      expect(page.text).not.toContain("Create an account"); // would open this browser's board

      const req = requestOf(page.text);
      const before = [await count(mine.id), await count(other.id)];
      // The browser's own session never stands in for the password.
      const none = await submit({ req, decision: "approve" }, mine.cookie);
      expect(none.status).toBe(200);
      const wrong = await submit({ req, decision: "approve", email: other.email, password: "not the password" }, mine.cookie);
      const again = await wrong.text();
      expect(again).toContain("Invalid email or password.");
      expect(again).toContain('name="password"');
      expect(again).toContain(`value="${other.email}"`);

      const done = await submit({ req: requestOf(again), decision: "approve", email: other.email, password: PASSWORD }, mine.cookie);
      expect(done.status).toBe(303);
      expect(done.headers.get("set-cookie")).toBeNull();
      expect([await count(mine.id), await count(other.id)]).toEqual(before);
      const code = new URL(done.headers.get("location")!).searchParams.get("code")!;
      const row = await env.DB.prepare("SELECT user_id FROM oauth_codes WHERE code_hash = ?").bind(await sha(code)).first<{ user_id: string }>();
      expect(row!.user_id).toBe(other.id);
    });

    it("prompt=login asks who it is although the browser is signed in", async () => {
      const mine = await register("android-other-d@example.test");
      const q = new URLSearchParams({
        client_id: ANDROID,
        redirect_uri: RELEASE,
        response_type: "code",
        code_challenge: "A".repeat(43),
        code_challenge_method: "S256",
        prompt: "login",
      });
      const page = await api(`/oauth/authorize?${q}`, { as: mine });
      expect(page.text).toContain('name="password"');
      expect(page.text).not.toContain(mine.email);
      expect((await submit({ req: requestOf(page.text), decision: "approve" }, mine.cookie)).status).toBe(200);
    });

    it("opened again without it, the request is the signed-in login's", async () => {
      const mine = await register("android-other-c@example.test");
      const link = /href="([^"]+)">Use another account/.exec((await authorize(RELEASE, mine)).text)![1].replace(/&amp;/g, "&");
      const req = requestOf((await api(link, { as: mine })).text);
      expect((await api(`/oauth/authorize?req=${encodeURIComponent(req)}`, { as: mine })).text).toContain(mine.email);
      const cancelled = await api(`/oauth/authorize?req=${encodeURIComponent(req)}&google_error=cancelled`, { as: mine });
      expect(cancelled.text).toContain('name="password"');
      expect(cancelled.text).toContain("Google sign-in was cancelled.");
    });
  });

  it("a password typed for one login never signs in the one the browser has meanwhile", async () => {
    const mine = await register("android-tab-a@example.test");
    const other = await register("android-tab-b@example.test");
    const req = requestOf((await authorize(RELEASE)).text);
    const r = await submit({ req, decision: "approve", email: other.email, password: PASSWORD }, mine.cookie);
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("signed in to another account now");
    expect((await submit({ req, decision: "approve", email: mine.email, password: PASSWORD }, mine.cookie)).status).toBe(303);
  });

  it("somebody without an account can make one and come back to the same request", async () => {
    const page = (await authorize(RELEASE)).text;
    const token = decodeURIComponent(/href="\/#connect=([^"]+)"/.exec(page)![1]);
    expect(parseAuthStart(`#connect=${token}`)).toEqual({ mode: "register", request: token });
    const me = await register("android-new@example.test");
    const back = await api(consentUrl(token), { as: me });
    expect(back.text).toContain(me.email);
    expect((await submit({ req: requestOf(back.text), decision: "approve" }, me.cookie)).status).toBe(303);
  });

  it("the web app takes nothing but a signed request from the address", () => {
    for (const bad of ["", "#connect=", "#connect=https://evil.example/", "#connect=a.b", "#connect=a.b.c&x=1", "#connect=//evil.example", "#other"]) {
      expect(parseAuthStart(bad), bad).toEqual({ mode: "login", request: null });
    }
    expect(parseAuthStart("#forgot")).toEqual({ mode: "forgot", request: null });
  });

  it("the Terms are asked for by the app itself, which gets no board before", async () => {
    const me = await register("android-terms@example.test");
    await env.DB.prepare("DELETE FROM terms_acceptances WHERE user_id = ?").bind(me.id).run();
    const { tokens } = await connect(me, { clientId: ANDROID, redirect: RELEASE });
    const refused = await call(tokens!.access_token, "/api/boards");
    expect([refused.status, refused.body.code]).toEqual([403, "terms_pending"]);
    // An assistant is still refused at the door.
    const redirect = "https://agent.example/cb";
    const reg = await api("/oauth/register", { method: "POST", body: { client_name: "Agent", redirect_uris: [redirect] } });
    expect((await connect(me, { clientId: reg.body.client_id, redirect, formScope: "read" })).tokens).toBeNull();
  });

  it("Deny goes back to the app with the error and the state", async () => {
    const r = await submit({ req: requestOf((await authorize(RELEASE)).text), decision: "deny" });
    expect(r.status).toBe(303);
    const location = r.headers.get("location")!;
    expect(location.split("?")[0]).toBe(RELEASE);
    expect(Object.fromEntries(new URL(location).searchParams)).toEqual({ error: "access_denied", state: "app-state_1", iss: BASE });
  });

  it("only the one exact redirect is accepted, each app its own", async () => {
    const refused = [
      "com.naykit.app:/oauth/callback2",
      "com.naykit.app:/oauth/callback/",
      "com.naykit.app:/oauth/callback ",
      "com.naykit.app:/oauth/callback?x=1",
      "com.naykit.app:/oauth/callback?",
      "com.naykit.app:/oauth/callback#x",
      "com.naykit.app:/oauth/other",
      "com.naykit.app:/",
      "com.naykit.app:oauth/callback",
      "com.naykit.app://oauth/callback",
      "com.naykit.app:///oauth/callback",
      "com.naykit.app:/oauth/../oauth/callback",
      "COM.NAYKIT.APP:/oauth/callback",
      "com.naykit.app.evil:/oauth/callback",
      "com.naykit.app.staging:/oauth/callback", // free for any app to claim: never registered
      "com.naykit.ap:/oauth/callback",
      "https://com.naykit.app/oauth/callback",
      REDIRECT,
      "http://127.0.0.1/callback",
    ];
    for (const redirect of refused) {
      const r = await authorize(redirect);
      expect(r.status, redirect).toBe(400);
      expect(r.text, redirect).toContain("does not match");
    }
    expect((await authorize(RELEASE, undefined, CLIENT)).status).toBe(400);
  });

  it("a code is not exchanged with another redirect", async () => {
    const me = await register("android-swap@example.test");
    const verifier = "v".repeat(43);
    const challenge = b64u(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    for (const sent of [{ redirect_uri: REDIRECT }, { redirect_uri: RELEASE + "/" }]) {
      const page = await api(
        `/oauth/authorize?${new URLSearchParams({ client_id: ANDROID, redirect_uri: RELEASE, response_type: "code", code_challenge: challenge, code_challenge_method: "S256" })}`,
        { as: me },
      );
      const done = await submit({ req: requestOf(page.text), decision: "approve" }, me.cookie);
      const code = new URL(done.headers.get("location")!).searchParams.get("code")!;
      const r = await form("/oauth/token", { grant_type: "authorization_code", code, client_id: ANDROID, code_verifier: verifier, ...sent });
      expect(r.status).toBe(400);
      expect(((await r.json()) as { error: string }).error).toBe("invalid_grant");
    }
  });

  it("the consent page may send its form to this app's scheme and nowhere else", async () => {
    const formAction = async (redirect: string, clientId?: string) =>
      /form-action [^;]*/.exec((await authorize(redirect, undefined, clientId)).headers.get("content-security-policy")!)?.[0];
    expect(await formAction(RELEASE)).toBe("form-action 'self' com.naykit.app:");
    expect(await formAction(REDIRECT, CLIENT)).toBeUndefined(); // as before
  });

  it("a registered client gains nothing from the app's name, id or redirect", async () => {
    const me = await register("android-fake@example.test");
    const reg = await api("/oauth/register", {
      method: "POST",
      body: { client_id: ANDROID, client_name: "Naykit for Android", redirect_uris: [RELEASE], first_party: 1, scope: "app" },
    });
    const clientId = reg.body.client_id as string;
    expect(clientId).not.toBe(ANDROID);
    const { page, tokens } = await connect(me, { clientId, redirect: RELEASE, scope: "app", formScope: "app" });
    expect(tokens).toBeNull();
    expect(page).toContain("not verified");
    expect((await connect(me, { clientId, redirect: RELEASE, scope: "app read", formScope: "read" })).tokens!.scope).toBe("read");
    const row = await env.DB.prepare("SELECT client_name, redirect_uris, first_party FROM oauth_clients WHERE client_id = ?").bind(ANDROID).first();
    expect(row).toEqual({ client_name: "Naykit for Android", redirect_uris: JSON.stringify([RELEASE]), first_party: 1 });
  });
});

describe.each([
  ["iOS", "naykit-ios", "iPhone"],
  ["Mac", "naykit-macos", "Mac"],
])("Naykit for %s", (name, APP, device) => {
  const REDIRECT_APPLE = "com.naykit.app:/oauth/callback";

  it("signs in, refreshes and signs out, apart from the Android app with the same redirect", async () => {
    const me = await register(`${APP}@example.test`);
    const { page, tokens } = await connect(me, { clientId: APP, redirect: REDIRECT_APPLE, device });
    expect(page).toContain(`Sign in to Naykit for ${name}`);
    expect(page).toContain("We cannot check which app is asking");
    expect(tokens!.scope).toBe("app");
    const { apps } = await ok("/api/account/sessions", { as: me });
    expect(apps.map((x: { app_name: string; device_name: string }) => [x.app_name, x.device_name])).toEqual([[`Naykit for ${name}`, device]]);

    const again = (token: string, client_id: string) => form("/oauth/token", { grant_type: "refresh_token", refresh_token: token, client_id });
    expect((await again(tokens!.refresh_token, "naykit-android")).status).toBe(400);
    const res = await again(tokens!.refresh_token, APP);
    expect(res.status).toBe(200);
    const next = (await res.json()) as Tokens;
    await form("/oauth/revoke", { token: next.refresh_token, client_id: "naykit-android" }); // not this client's: no effect
    expect((await call(next.access_token, "/api/boards")).status).toBe(200);
    await form("/oauth/revoke", { token: next.refresh_token, client_id: APP });
    expect((await call(next.access_token, "/api/boards")).status).toBe(401);
  });

  it("accepts only its one exact redirect", async () => {
    const ask = (redirect_uri: string) =>
      api(`/oauth/authorize?${new URLSearchParams({ client_id: APP, redirect_uri, response_type: "code", code_challenge: "A".repeat(43), code_challenge_method: "S256" })}`);
    expect((await ask(REDIRECT_APPLE)).status).toBe(200);
    for (const bad of [REDIRECT, "com.naykit.app://oauth/callback", "com.naykit.app:/oauth/callback/", "com.naykit.ios:/oauth/callback", "https://app.naykit.com/oauth/callback"]) {
      expect((await ask(bad)).status, bad).toBe(400);
    }
  });
});

describe("credentials stay apart", () => {
  it("/api refuses API keys, /mcp refuses app tokens", async () => {
    const me = await register("native-apart@example.test");
    const key = await createApiKey(me);
    expect((await call(key, "/api/boards")).status).toBe(401);
    const { access_token } = await signIn(me);
    const r = await call(access_token, "/mcp", "POST", { jsonrpc: "2.0", id: 1, method: "tools/list" }, { accept: "application/json, text/event-stream" });
    expect(r.status).toBe(401);
  });

  it("a bad Authorization header is a 401 even with a valid cookie", async () => {
    const me = await register("native-mixed@example.test");
    // (An empty header never reaches the Worker: the runtime drops it.)
    for (const authorization of ["Bearer tmo_nope", "Bearer ", "Basic abc"]) {
      expect((await call("", "/api/boards", "GET", undefined, { authorization, cookie: me.cookie })).status).toBe(401);
    }
  });

  it("a page on another site is still refused", async () => {
    const { access_token } = await signIn(await register("native-origin@example.test"));
    expect((await call(access_token, "/api/boards", "POST", { name: "x" }, { Origin: "https://evil.example" })).status).toBe(403);
  });

  it("an expired token is refused", async () => {
    const me = await register("native-expired@example.test");
    const { access_token } = await signIn(me);
    await env.DB.prepare("UPDATE oauth_tokens SET access_expires_at = '2020-01-01T00:00:00.000Z' WHERE user_id = ?").bind(me.id).run();
    expect((await call(access_token, "/api/boards")).status).toBe(401);
  });
});

describe("the same access rules as the browser", () => {
  it("another account's data is 404 and unchanged; a viewer cannot write", async () => {
    const a = await seedAccount("native-a");
    const { access_token: stranger } = await signIn(await register("native-stranger@example.test"));
    const before = await snapshot(a.owner.id);
    const probes: [string, string, unknown?][] = [
      ["GET", `/api/boards/${a.boardId}`],
      ["PATCH", `/api/boards/${a.boardId}`, { name: "x" }],
      ["DELETE", `/api/boards/${a.boardId}`],
      ["PATCH", `/api/tasks/${a.taskId}`, { title: "x" }],
      ["DELETE", `/api/tasks/${a.taskId}`],
      ["POST", `/api/tasks/${a.taskId}/timer/start`, {}],
      ["GET", `/api/tasks/${a.taskId}/time-entries`],
      ["DELETE", `/api/time-entries/${a.entryId}`],
      ["PATCH", `/api/clients/${a.clientId}`, { name: "x" }],
      ["PATCH", `/api/checklist/${a.checklistItemId}`, { done: true }],
    ];
    for (const [method, path, body] of probes) {
      const r = await call(stranger, path, method, body);
      expect(r.status, `${method} ${path}`).toBe(404);
      expect(r.body.error, `${method} ${path} hit no route`).not.toBe("Not found");
      expect(r.text).not.toContain(a.marker);
    }

    const viewer = await addMember(a.owner, "native-viewer@example.test", "viewer", { scope: "selected", clientIds: [a.clientId] });
    const { access_token } = await signIn(viewer);
    expect((await call(access_token, `/api/boards/${a.boardId}`)).status).toBe(200);
    expect((await call(access_token, `/api/boards/${a.otherBoardId}`)).status).toBe(404);
    expect((await call(access_token, `/api/tasks/${a.taskId}`, "PATCH", { title: "x" })).status).toBe(403);
    expect((await call(access_token, "/api/clients")).text).not.toContain("rate_minor");
    expect(await snapshot(a.owner.id)).toEqual(before);
  });

  it("removing the member ends the app's access", async () => {
    const owner = await register("native-owner@example.test");
    const member = await addMember(owner, "native-member@example.test", "member");
    const t = await signIn(member);
    expect((await call(t.access_token, "/api/boards")).status).toBe(200);
    await ok(`/api/account/members/${member.id}`, { method: "DELETE", as: owner, body: { password: PASSWORD } });
    expect((await call(t.access_token, "/api/boards")).status).toBe(401);
    expect((await refresh(t.refresh_token)).status).toBe(400);
  });

  it("credentials and access are managed in the browser only", async () => {
    const me = await register("native-browser@example.test");
    const { access_token } = await signIn(me);
    const blocked: [string, string][] = [
      ["POST", "/api/account/password"],
      ["POST", "/api/account/sign-out-everywhere"],
      ["POST", "/api/account/delete"],
      ["POST", "/api/account/members"],
      ["PATCH", "/api/account/members/x"],
      ["DELETE", "/api/account/members/x"],
      ["PATCH", "/api/account/email-prefs"],
      ["DELETE", "/api/account/sessions/x"],
      ["POST", "/api/account/sign-in-methods/google/link"],
      ["DELETE", "/api/account/sign-in-methods/google"],
      ["POST", "/api/account/some-future-route"],
      ["POST", "/api/api-keys"],
      ["DELETE", "/api/api-keys/x"],
      ["DELETE", "/api/oauth/grants/x"],
      ["PUT", "/api/settings/anthropic-key"],
      ["DELETE", "/api/settings/anthropic-key"],
      ["GET", "/api/clients/x/link"],
      ["PUT", "/api/clients/x/link"],
      ["DELETE", "/api/clients/x/link"],
      ["POST", "/api/clients/x/link/rotate"],
      ["POST", "/api/billing/checkout"],
      ["POST", "/api/billing/preview"],
      ["POST", "/api/billing/change"],
      ["POST", "/api/billing/portal"],
      ["POST", "/api/billing/refresh"],
    ];
    for (const [method, path] of blocked) {
      const r = await call(access_token, path, method, method === "GET" ? undefined : {});
      expect(r.status, `${method} ${path}`).toBe(403);
      expect(r.body.code, `${method} ${path}`).toBe("browser_required");
    }
    for (const field of ["members_see_money", "members_see_activity"]) {
      const r = await call(access_token, "/api/settings", "PATCH", { [field]: true, auto_stop_hours: 5 });
      expect([r.status, r.body.code], field).toEqual([403, "browser_required"]);
    }
    expect((await ok("/api/settings", { as: me })).auto_stop_hours).not.toBe(5);
    expect((await call(access_token, "/api/settings", "PATCH", { auto_stop_hours: 5 })).status).toBe(200);
    expect((await call(access_token, "/api/account/profile", "PATCH", { display_name: "Me" })).status).toBe(200);
  });
});

describe("one grant per device", () => {
  it("signing out one computer leaves the other signed in", async () => {
    const me = await register("native-two@example.test");
    const a = await signIn(me, "A");
    const b = await signIn(me, "B");
    expect((await form("/oauth/revoke", { token: a.refresh_token, client_id: CLIENT })).status).toBe(200);
    expect((await call(a.access_token, "/api/boards")).status).toBe(401);
    expect((await refresh(a.refresh_token)).status).toBe(400);
    expect((await call(b.access_token, "/api/boards")).status).toBe(200);
    expect((await form("/oauth/revoke", { token: "tmr_unknown", client_id: CLIENT })).status).toBe(200);
  });

  it("a refresh keeps the device; reuse after the new token was used ends that device only", async () => {
    const me = await register("native-reuse@example.test");
    const a = await signIn(me, "Laptop");
    const b = await signIn(me, "Desktop");
    const a2 = (await (await refresh(a.refresh_token)).json()) as Tokens;
    expect((await call(a.access_token, "/api/boards")).status).toBe(401); // rotated away
    expect((await call(a2.access_token, "/api/boards")).status).toBe(200);
    const names = await env.DB.prepare("SELECT DISTINCT device_name, grant_id FROM oauth_tokens WHERE user_id = ? ORDER BY device_name").bind(me.id).all();
    expect(names.results.map((r) => r.device_name)).toEqual(["Desktop", "Laptop"]);

    expect((await refresh(a.refresh_token)).status).toBe(400);
    expect((await call(a2.access_token, "/api/boards")).status).toBe(401);
    expect((await call(b.access_token, "/api/boards")).status).toBe(200);
  });

  it("a lost refresh answer can be asked for again, and the lost token is then reuse", async () => {
    const me = await register("native-lost@example.test");
    const first = await signIn(me);
    const lost = (await (await refresh(first.refresh_token)).json()) as Tokens; // never arrived
    const again = await refresh(first.refresh_token);
    expect(again.status).toBe(200);
    const got = (await again.json()) as Tokens;
    expect((await call(lost.access_token, "/api/boards")).status).toBe(401);
    expect((await call(got.access_token, "/api/boards")).status).toBe(200);
    // Whoever holds the "lost" one now shows up as reuse: the device is signed out.
    expect((await refresh(lost.refresh_token)).status).toBe(400);
    expect((await call(got.access_token, "/api/boards")).status).toBe(401);
  });

  it("an old copy of a spent token is reuse, not a lost answer", async () => {
    const me = await register("native-oldcopy@example.test");
    const first = await signIn(me);
    const second = (await (await refresh(first.refresh_token)).json()) as Tokens; // not used yet
    await env.DB.prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NOT NULL")
      .bind(new Date(Date.now() - 11 * 60_000).toISOString(), me.id)
      .run();
    expect((await refresh(first.refresh_token)).status).toBe(400);
    expect((await call(second.access_token, "/api/boards")).status).toBe(401);
  });

  it("two refreshes at once leave one live token", async () => {
    const me = await register("native-race@example.test");
    const t = await signIn(me);
    await Promise.all([refresh(t.refresh_token), refresh(t.refresh_token)]);
    const live = await env.DB.prepare("SELECT COUNT(*) n FROM oauth_tokens WHERE user_id = ? AND revoked_at IS NULL").bind(me.id).first<{ n: number }>();
    expect(live!.n).toBeLessThanOrEqual(1);
  });

  it("the 21st computer signs out the longest unused one", async () => {
    const me = await register("native-many@example.test");
    const oldest = await signIn(me);
    const next = await signIn(me);
    // 18 more, then the 21st through a real sign-in.
    await env.DB.prepare(
      `WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < 18)
       INSERT INTO oauth_tokens (id, access_hash, refresh_hash, client_id, user_id, scopes, access_expires_at, refresh_expires_at, grant_id)
       SELECT 'm' || i, 'ma' || i, 'mr' || i, ?, ?, 'app', '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', 'mg' || i FROM k`,
    )
      .bind(CLIENT, me.id)
      .run();
    const newest = await signIn(me);
    expect((await call(oldest.access_token, "/api/boards")).status).toBe(401);
    expect((await call(next.access_token, "/api/boards")).status).toBe(200);
    expect((await call(newest.access_token, "/api/boards")).status).toBe(200);
  });

  it("a signed-out device cannot come back through the lost-answer path", async () => {
    const t = await signIn(await register("native-gone@example.test"));
    await form("/oauth/revoke", { token: t.refresh_token, client_id: CLIENT });
    expect((await refresh(t.refresh_token)).status).toBe(400);
  });

  it("is listed under devices, not AI apps, and signed out there by its own login only", async () => {
    const me = await register("native-list@example.test");
    const other = await register("native-list-other@example.test");
    const a = await signIn(me, "Laptop");
    const b = await signIn(me, "Desktop");
    expect((await ok("/api/oauth/grants", { as: me })).grants).toEqual([]);
    const { apps } = await ok("/api/account/sessions", { as: me });
    expect(apps.map((x: { device_name: string }) => x.device_name).sort()).toEqual(["Desktop", "Laptop"]);
    expect(JSON.stringify(apps)).not.toMatch(/hash|tm[or]_/);
    const own = (await call(a.access_token, "/api/account/sessions")).body.apps;
    expect(own.find((x: { current: boolean }) => x.current).device_name).toBe("Laptop");
    expect((await ok("/api/account/sessions", { as: other })).apps).toEqual([]);

    const laptop = apps.find((x: { device_name: string }) => x.device_name === "Laptop").id;
    expect((await api(`/api/account/sessions/${laptop}`, { method: "DELETE", as: other })).status).toBe(404);
    expect((await call(a.access_token, "/api/boards")).status).toBe(200);
    await ok(`/api/account/sessions/${laptop}`, { method: "DELETE", as: me });
    expect((await call(a.access_token, "/api/boards")).status).toBe(401);
    expect((await refresh(a.refresh_token)).status).toBe(400);
    expect((await call(b.access_token, "/api/boards")).status).toBe(200);
  });

  it("signing a device out closes its live socket", async () => {
    const me = await register("native-socket@example.test");
    for (const how of ["settings", "app"] as const) {
      const t = await signIn(me);
      const res = await exports.default.fetch(
        new Request(`${BASE}/api/live?cid=c`, {
          headers: { Upgrade: "websocket", authorization: `Bearer ${t.access_token}`, "cf-connecting-ip": nextIp() },
        }),
      );
      expect(res.status).toBe(101);
      const ws = res.webSocket!;
      const closed = new Promise<number>((resolve, reject) => {
        ws.addEventListener("close", (e) => resolve(e.code));
        setTimeout(() => reject(new Error(`${how}: socket still open`)), 3000);
      });
      ws.accept();
      if (how === "app") await form("/oauth/revoke", { token: t.refresh_token, client_id: CLIENT });
      else {
        const { apps } = await ok("/api/account/sessions", { as: me });
        await ok(`/api/account/sessions/${apps[0].id}`, { method: "DELETE", as: me });
      }
      expect(await closed, how).toBe(4001);
    }
  });

  it("sign out everywhere and disconnecting in Settings end every device", async () => {
    const me = await register("native-everywhere@example.test");
    const a = await signIn(me);
    await ok(`/api/oauth/grants/${CLIENT}`, { method: "DELETE", as: me });
    expect((await call(a.access_token, "/api/boards")).status).toBe(401);
    const b = await signIn(me);
    await ok("/api/account/sign-out-everywhere", { method: "POST", as: me, body: {} });
    expect((await call(b.access_token, "/api/boards")).status).toBe(401);
    expect((await refresh(b.refresh_token)).status).toBe(400);
  });
});

describe("the built-in client", () => {
  it("is in the fresh schema as in the migrations and is never evicted", async () => {
    const row = await env.DB.prepare("SELECT client_name, redirect_uris, first_party FROM oauth_clients WHERE client_id = ?").bind(CLIENT).first();
    expect(row).toEqual({ client_name: "Naykit for Windows", redirect_uris: '["http://127.0.0.1/callback"]', first_party: 1 });
    // The table filled with clients in use (tokens of one login) except the built-in one.
    const me = await register("native-evict@example.test");
    await env.DB.prepare(
      `WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < 20000)
       INSERT INTO oauth_clients (client_id, client_name, redirect_uris) SELECT 'f-' || i, 'f', '["https://x.example/cb"]' FROM k`,
    ).run();
    await env.DB.prepare(
      `INSERT INTO oauth_tokens (id, access_hash, refresh_hash, client_id, user_id, scopes, access_expires_at, refresh_expires_at)
       SELECT 't' || client_id, 'a' || client_id, 'r' || client_id, client_id, ?, 'read', '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z'
         FROM oauth_clients WHERE first_party = 0`,
    )
      .bind(me.id)
      .run();
    await env.DB.prepare("DELETE FROM oauth_tokens WHERE client_id = ?").bind(CLIENT).run();
    const r = await api("/oauth/register", { method: "POST", body: { client_name: "N", redirect_uris: ["https://x.example/cb"] } });
    expect(r.status).toBe(503);
    expect(await env.DB.prepare("SELECT 1 hit FROM oauth_clients WHERE client_id = ?").bind(CLIENT).first()).toEqual({ hit: 1 });
  });
});
