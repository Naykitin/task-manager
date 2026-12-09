// The read-only client link (worker/routes/share.ts): what the public page shows and
// hides, and every way a link stops working. Probes for other accounts and roles are
// in isolation.accounts.test.ts and isolation.roles.test.ts.
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../worker/apikeys.ts";
import { type AccountData, addMember, api, BASE, ok, register, seedAccount, type Session } from "./helpers.ts";

let A: AccountData;
let member: Session;
let privateBoardId: string;

const tokenOf = (url: string) => url.slice(url.indexOf("#") + 1);
const view = (token: unknown, extra: Record<string, unknown> = {}) =>
  api("/api/share", { method: "POST", body: { token, ...extra } });
const putLink = (body: Record<string, unknown> = {}, as: Session = A.owner, clientId = A.clientId) =>
  api(`/api/clients/${clientId}/link`, { method: "PUT", as, body });

beforeAll(async () => {
  A = await seedAccount("share");
  member = await addMember(A.owner, "member-share@example.test", "member");
  await ok("/api/account/profile", { method: "PATCH", as: member, body: { display_name: "Anna" } });
  await ok(`/api/tasks/${A.taskId}`, { method: "PATCH", as: A.owner, body: { assignee_id: member.id } });
  // A private board of the same client: never on the page.
  const pb = await ok("/api/boards", { method: "POST", as: A.owner, body: { name: `Private ${A.marker}`, client_id: A.clientId, private: true } });
  privateBoardId = pb.board.id;
  const pc = await ok("/api/columns", { method: "POST", as: A.owner, body: { board_id: privateBoardId, name: "P" } });
  const pt = await ok("/api/tasks", { method: "POST", as: A.owner, body: { column_id: pc.column.id, title: `Hidden task ${A.marker}` } });
  await ok(`/api/tasks/${pt.task.id}/time-entries`, {
    method: "POST",
    as: A.owner,
    body: { started_at: "2026-11-03T09:00:00.000Z", ended_at: "2026-11-03T14:00:00.000Z" },
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("outbound fetch is not allowed in client link tests");
  });
});

afterAll(() => {
  vi.restoreAllMocks();
});

describe("owner creates and reads the link", () => {
  let token: string;

  it("creates a 256-bit link with everything optional off", async () => {
    const r = await putLink();
    expect(r.status, r.text).toBe(201);
    const link = r.body.link;
    expect(link.url).toMatch(new RegExp(`^${BASE}/share#[A-Za-z0-9_-]{43}$`));
    expect(link).toMatchObject({ show_money: false, show_people: false, show_descriptions: false, expires_at: null });
    token = tokenOf(link.url);
  });

  it("stores only a hash and an encrypted copy, never the link", async () => {
    const row = await env.DB.prepare("SELECT token_hash, token_enc FROM client_links WHERE client_id = ?")
      .bind(A.clientId)
      .first<{ token_hash: string; token_enc: string }>();
    expect(row!.token_hash).toBe(await sha256Hex(token));
    expect(row!.token_enc).toMatch(/^v2\./);
    expect(row!.token_enc).not.toContain(token);
  });

  it("can copy the same link again", async () => {
    const r = await ok(`/api/clients/${A.clientId}/link`, { as: A.owner });
    expect(tokenOf(r.link.url)).toBe(token);
  });

  it("a second create keeps the link and changes only the options", async () => {
    const r = await putLink({ show_descriptions: true });
    expect(r.status).toBe(200);
    expect(tokenOf(r.body.link.url)).toBe(token);
    expect(r.body.link.show_descriptions).toBe(true);
    await putLink({ show_descriptions: false });
  });

  it("refuses bad options", async () => {
    expect((await putLink({ show_money: "yes" })).status).toBe(400);
    expect((await putLink({ expires_at: "2020-01-01T00:00:00.000Z" })).status).toBe(400);
    expect((await putLink({ expires_at: new Date(Date.now() + 400 * 86_400_000).toISOString() })).status).toBe(400);
    expect((await putLink({ expires_at: "soon" })).status).toBe(400);
  });

  describe("the public view by default", () => {
    let r: Awaited<ReturnType<typeof view>>;
    beforeAll(async () => {
      r = await view(token);
    });

    it("answers without a session and sets no cookie", () => {
      expect(r.status, r.text).toBe(200);
      expect(r.headers.get("set-cookie")).toBeNull();
    });

    it("tells search engines and the browser to keep it to themselves", () => {
      expect(r.headers.get("x-robots-tag")).toBe("noindex, nofollow");
      expect(r.headers.get("referrer-policy")).toBe("no-referrer");
      expect(r.headers.get("cache-control")).toBe("no-store");
    });

    it("shows the client's shared board, tasks, steps and hours", () => {
      expect(r.body.client.name).toBe(`Client ${A.marker}`);
      expect(r.body.boards.map((b: { name: string }) => b.name)).toEqual([`Board ${A.marker}`]);
      const tasks = r.body.boards[0].columns.flatMap((c: { tasks: unknown[] }) => c.tasks);
      const task = tasks.find((t: { title: string }) => t.title === `Task ${A.marker}`);
      expect(task).toMatchObject({ seconds: 5400, steps_done: 0, steps_total: 1 });
      expect(r.body.totals.seconds).toBe(5400);
    });

    it("hides money, people, descriptions, private boards and other clients", () => {
      expect(r.body.totals.amounts).toBeUndefined();
      expect(r.text).not.toContain("Secret");
      expect(r.text).not.toContain("Anna");
      expect(r.text).not.toContain("example.test");
      expect(r.text).not.toContain("Private");
      expect(r.text).not.toContain("Hidden task");
      expect(r.text).not.toContain("Other ");
      expect(r.text).not.toContain(A.owner.id);
      expect(r.text).not.toContain(member.id);
      expect(r.text).not.toContain(A.boardId);
      expect(r.text).not.toContain(A.taskId);
    });
  });

  it("with money, people and descriptions on, shows them (names, never emails)", async () => {
    await putLink({ show_money: true, show_people: true, show_descriptions: true });
    const r = await view(token);
    const task = r.body.boards[0].columns.flatMap((c: { tasks: unknown[] }) => c.tasks)[0];
    expect(task).toMatchObject({ assignee: "Anna", description: `Secret ${A.marker}` });
    // 1.5 h at 50.00 EUR
    expect(r.body.totals.amounts).toEqual([{ currency: "EUR", amount_minor: 7500 }]);
    expect(r.text).not.toContain("example.test");
    expect(r.text).not.toContain("Hidden task");
    await putLink({ show_money: false, show_people: false, show_descriptions: false });
  });

  it("an hours budget shows; a money budget only with money on", async () => {
    await ok(`/api/clients/${A.clientId}`, { method: "PATCH", as: A.owner, body: { budget: { kind: "hours", hours: 10 } } });
    expect((await view(token)).body.budget).toEqual({ kind: "hours", period: "total", limit: 36_000, spent: 5400 });
    await ok(`/api/clients/${A.clientId}`, { method: "PATCH", as: A.owner, body: { budget: { kind: "money", amount_minor: 100_000 } } });
    expect((await view(token)).body.budget).toBeNull();
    await putLink({ show_money: true });
    expect((await view(token)).body.budget).toMatchObject({ kind: "money", limit: 100_000, spent: 7500, currency: "EUR" });
    await putLink({ show_money: false });
    await ok(`/api/clients/${A.clientId}`, { method: "PATCH", as: A.owner, body: { budget: null } });
  });

  it("a new link replaces the old one", async () => {
    const r = await ok(`/api/clients/${A.clientId}/link/rotate`, { method: "POST", as: A.owner });
    const fresh = tokenOf(r.link.url);
    expect(fresh).not.toBe(token);
    expect((await view(token)).status).toBe(404);
    expect((await view(fresh)).status).toBe(200);
    token = fresh;
  });

  it("an expired link answers 404; a new expiry brings it back", async () => {
    await env.DB.prepare("UPDATE client_links SET expires_at = ? WHERE client_id = ?")
      .bind(new Date(Date.now() - 1000).toISOString(), A.clientId)
      .run();
    expect((await view(token)).status).toBe(404);
    await putLink({ expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString() });
    expect((await view(token)).status).toBe(200);
    await putLink({ expires_at: null });
  });

  it("losing Pro turns the page off, getting it back turns it on", async () => {
    await env.DB.prepare("UPDATE plan_grants SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE account_id = ?")
      .bind(A.owner.id)
      .run();
    expect((await view(token)).status).toBe(404);
    expect((await putLink()).body.code).toBe("plan_required");
    await env.DB.prepare("UPDATE plan_grants SET revoked_at = NULL WHERE account_id = ?").bind(A.owner.id).run();
    expect((await view(token)).status).toBe(200);
  });

  it("a board made private, or moved to another client, leaves the page at once", async () => {
    const before = await view(token);
    expect(before.text).toContain(`Board ${A.marker}`);
    await ok(`/api/boards/${A.boardId}`, { method: "PATCH", as: A.owner, body: { private: true } });
    let r = await view(token);
    expect(r.text).not.toContain(`Board ${A.marker}`);
    expect(r.text).not.toContain(`Task ${A.marker}`);
    expect(r.body.totals.seconds).toBe(0);
    await ok(`/api/boards/${A.boardId}`, { method: "PATCH", as: A.owner, body: { private: false, client_id: A.otherClientId } });
    r = await view(token);
    expect(r.text).not.toContain(`Task ${A.marker}`);
    await ok(`/api/boards/${A.boardId}`, { method: "PATCH", as: A.owner, body: { client_id: A.clientId } });
    expect((await view(token)).text).toContain(`Task ${A.marker}`);
  });

  it("time on another client's board never counts, money on or off", async () => {
    await ok(`/api/tasks/${A.otherTaskId}/time-entries`, {
      method: "POST",
      as: A.owner,
      body: { started_at: "2026-11-05T09:00:00.000Z", ended_at: "2026-11-05T12:00:00.000Z" },
    });
    await putLink({ show_money: true });
    const r = await view(token);
    expect(r.body.totals.seconds).toBe(5400);
    expect(r.body.totals.amounts).toEqual([{ currency: "EUR", amount_minor: 7500 }]);
    expect(r.text).not.toContain("Other task");
    await putLink({ show_money: false });
  });

  it("an archived client's page is off until it is restored", async () => {
    await ok(`/api/clients/${A.clientId}`, { method: "PATCH", as: A.owner, body: { archived: true } });
    const r = await view(token);
    expect(r.status).toBe(404);
    expect(r.body).toEqual((await view("A".repeat(43))).body);
    await ok(`/api/clients/${A.clientId}`, { method: "PATCH", as: A.owner, body: { archived: false } });
    expect((await view(token)).status).toBe(200);
  });

  it("an owner who lost Pro can still revoke for good", async () => {
    const r = await ok(`/api/clients/${A.clientId}/link/rotate`, { method: "POST", as: A.owner });
    const t = tokenOf(r.link.url);
    await env.DB.prepare("UPDATE plan_grants SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE account_id = ?")
      .bind(A.owner.id)
      .run();
    expect((await ok(`/api/clients/${A.clientId}/link`, { as: A.owner })).link).not.toBeNull();
    expect((await api(`/api/clients/${A.clientId}/link/rotate`, { method: "POST", as: A.owner })).body.code).toBe("plan_required");
    await ok(`/api/clients/${A.clientId}/link`, { method: "DELETE", as: A.owner });
    await env.DB.prepare("UPDATE plan_grants SET revoked_at = NULL WHERE account_id = ?").bind(A.owner.id).run();
    expect((await view(t)).status).toBe(404);
    // Fresh link for the revoke test below.
    token = tokenOf((await putLink()).body.link.url);
  });

  it("revoking answers 404 from then on", async () => {
    await ok(`/api/clients/${A.clientId}/link`, { method: "DELETE", as: A.owner });
    expect((await view(token)).status).toBe(404);
    expect((await ok(`/api/clients/${A.clientId}/link`, { as: A.owner })).link).toBeNull();
    expect((await api(`/api/clients/${A.clientId}/link/rotate`, { method: "POST", as: A.owner })).status).toBe(404);
  });
});

describe("the public endpoint", () => {
  it("answers every bad token the same way", async () => {
    const wrong = await view("A".repeat(43));
    expect(wrong.status).toBe(404);
    for (const t of [undefined, "", "short", "A".repeat(44), 42, { a: 1 }, "../../etc/passwd"]) {
      const r = await view(t);
      expect(r.status).toBe(404);
      expect(r.body).toEqual(wrong.body);
    }
    const junk = await exports.default.fetch(
      new Request(`${BASE}/api/share`, { method: "POST", headers: { Origin: BASE, "content-type": "application/json" }, body: "{not json" }),
    );
    expect(junk.status).toBe(404);
  });

  it("refuses a cross-site request", async () => {
    const res = await exports.default.fetch(
      new Request(`${BASE}/api/share`, {
        method: "POST",
        headers: { Origin: "https://evil.example", "content-type": "application/json" },
        body: JSON.stringify({ token: "A".repeat(43) }),
      }),
    );
    expect(res.status).toBe(403);
  });

  it("ignores a session cookie: the link alone decides", async () => {
    const r = await putLink();
    const token = tokenOf(r.body.link.url);
    const other = await register("stranger-share@example.test");
    const asStranger = await api("/api/share", { method: "POST", as: other, body: { token } });
    expect(asStranger.status).toBe(200);
    expect(asStranger.text).not.toContain(other.email);
  });

  it("goes with its client", async () => {
    const r = await putLink({}, A.owner, A.otherClientId);
    const token = tokenOf(r.body.link.url);
    expect((await view(token)).status).toBe(200);
    await ok(`/api/clients/${A.otherClientId}`, { method: "DELETE", as: A.owner });
    expect((await view(token)).status).toBe(404);
    const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM client_links WHERE client_id = ?").bind(A.otherClientId).first<{ n: number }>();
    expect(left!.n).toBe(0);
  });
});

describe("switched off (CLIENT_LINKS unset)", () => {
  it("answers 404 everywhere, the public view with its usual body", async () => {
    const created = await putLink({}, A.owner, A.clientId);
    const token = tokenOf(created.body.link.url);
    const usual = await view("A".repeat(43));
    const saved = env.CLIENT_LINKS;
    (env as { CLIENT_LINKS?: string }).CLIENT_LINKS = undefined;
    try {
      const r = await view(token);
      expect(r.status).toBe(404);
      expect(r.body).toEqual(usual.body);
      expect((await api(`/api/clients/${A.clientId}/link`, { as: A.owner })).status).toBe(404);
      expect((await putLink()).status).toBe(404);
      expect((await ok("/api/auth/me", { as: A.owner })).user.client_links).toBeUndefined();
    } finally {
      (env as { CLIENT_LINKS?: string }).CLIENT_LINKS = saved;
    }
    expect((await view(token)).status).toBe(200);
  });
});

describe("plans", () => {
  it("Free is refused with plan_required, and its own client is not revealed as missing", async () => {
    const free = await register("free-share@example.test", { plan: "free" });
    const client = await ok("/api/clients", { method: "POST", as: free, body: { name: "Mine" } });
    const r = await putLink({}, free, client.client.id);
    expect(r.status).toBe(403);
    expect(r.body.code).toBe("plan_required");
    // Another account's client: 404 before the plan check.
    expect((await putLink({}, free, A.clientId)).status).toBe(404);
  });
});

describe("the me endpoint", () => {
  it("tells the app the feature is on", async () => {
    expect((await ok("/api/auth/me", { as: A.owner })).user.client_links).toBe(true);
  });
});

describe("audit follow-ups", () => {
  it("a body of null, a number or an array is a 404, not a 500", async () => {
    const usual = await view("A".repeat(43));
    for (const raw of ["null", "42", "[]", '"x"']) {
      const res = await exports.default.fetch(
        new Request(`${BASE}/api/share`, { method: "POST", headers: { Origin: BASE, "content-type": "application/json" }, body: raw }),
      );
      expect(res.status, raw).toBe(404);
      expect(await res.json()).toEqual(usual.body);
    }
  });

  it("each view also spends a budget of its own link, not only of the caller's IP", async () => {
    const token = tokenOf((await putLink()).body.link.url);
    const spy = vi.spyOn(env.MCP_LIMITER!, "limit");
    try {
      expect((await view(token)).status).toBe(200);
      const keys = spy.mock.calls.map((c) => (c[0] as { key: string }).key);
      expect(keys).toContain(`share-link:${await sha256Hex(token)}`);
    } finally {
      spy.mockRestore();
    }
  });

  it("a link made before an encryption-key rotation can still be copied after it", async () => {
    const token = tokenOf((await ok(`/api/clients/${A.clientId}/link/rotate`, { method: "POST", as: A.owner })).link.url);
    const e = env as { SETTINGS_ENCRYPTION_KEY?: string; SETTINGS_ENCRYPTION_KEY_PREVIOUS?: string };
    const oldKey = e.SETTINGS_ENCRYPTION_KEY;
    try {
      e.SETTINGS_ENCRYPTION_KEY_PREVIOUS = oldKey;
      e.SETTINGS_ENCRYPTION_KEY = "rotated-test-key-not-used-anywhere-else";
      // Read once during the rotation: stored again with the new key.
      expect(tokenOf((await ok(`/api/clients/${A.clientId}/link`, { as: A.owner })).link.url)).toBe(token);
      e.SETTINGS_ENCRYPTION_KEY_PREVIOUS = undefined;
      expect(tokenOf((await ok(`/api/clients/${A.clientId}/link`, { as: A.owner })).link.url)).toBe(token);
    } finally {
      e.SETTINGS_ENCRYPTION_KEY = oldKey;
      e.SETTINGS_ENCRYPTION_KEY_PREVIOUS = undefined;
    }
  });
});
