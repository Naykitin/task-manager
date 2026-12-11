// The operator CLI (scripts/admin): its SQL runs here against a real D1.
// The deletion script is recorded from the app's own deletion code and must
// do exactly what the app does.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { literal, recordingDb, render } from "../scripts/admin/sql.ts";
import {
  auditSql,
  deletionStatements,
  findSql,
  grantSql,
  planCountsSql,
  renderAll,
  revokeSql,
  statsSql,
  untilToIso,
  weeklySql,
} from "../scripts/admin/queries.ts";
import { addMember, api, ok, register, seedAccount, type AccountData, type Session } from "./helpers.ts";
import { removeMemberLogin } from "../worker/routes/members.ts";

beforeAll(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("unexpected outbound fetch in tests");
  });
});

/** Runs a rendered script the way wrangler does: statement after statement. */
async function runScript(statements: string[]): Promise<void> {
  for (const s of statements) await env.DB.prepare(s).run();
}

/** Every row of every table holding user data (as in account-deletion.test.ts). */
async function dumpAll(): Promise<Record<string, string[]>> {
  const skip = new Set(["admin_audit", "deleted_accounts", "email_send_counts", "email_recipient_counts", "oauth_clients", "d1_migrations"]);
  const { results } = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
  ).all<{ name: string }>();
  const out: Record<string, string[]> = {};
  for (const { name } of results) {
    if (skip.has(name)) continue;
    const rows = await env.DB.prepare(`SELECT * FROM "${name}"`).all();
    out[name] = rows.results.map((r) => JSON.stringify(r)).sort();
  }
  return out;
}

describe("sql helpers", () => {
  it("writes literals safely", () => {
    expect(literal("o'brien")).toBe("'o''brien'");
    expect(literal("x'; DROP TABLE users; --")).toBe("'x''; DROP TABLE users; --'");
    expect(literal(null)).toBe("NULL");
    expect(literal(42)).toBe("42");
    expect(literal(-5)).toBe("(-5)");
    expect(render("SELECT 10 -? AS x, ?2", [-5, "a"])).toBe("SELECT 10 -(-5) AS x, 'a'");
    expect(() => literal("a\0b")).toThrow();
    expect(() => literal(Number.NaN)).toThrow();
  });

  it("numbers placeholders like SQLite and leaves quoted text alone", () => {
    expect(render("SELECT ?1, ?, ?1", ["a", "b"])).toBe("SELECT 'a', 'b', 'a'");
    expect(render("SELECT '?', ? -- why?\n", [1])).toBe("SELECT '?', 1 -- why?\n");
    expect(render("SELECT /* it's ? */ ?, [odd?name] FROM t", [1])).toBe("SELECT /* it's ? */ 1, [odd?name] FROM t");
    expect(render("SELECT 'it''s ?', ?", [1])).toBe("SELECT 'it''s ?', 1");
    for (const named of ["SELECT :id", "SELECT @id", "SELECT $id"]) expect(() => render(named, [])).toThrow(/named/);
    expect(() => render("SELECT ?", [])).toThrow();
    expect(() => render("SELECT ?", [1, 2])).toThrow();
  });

  it("a hostile email stays one string", async () => {
    const r = await env.DB.prepare(findSql("x' OR '1'='1")).all();
    expect(r.results).toEqual([]);
  });

  it("the recording database refuses reads unless asked", async () => {
    const { db } = recordingDb([/FROM allowed/]);
    await expect(db.prepare("SELECT 1").first()).rejects.toThrow();
    await expect(db.prepare("SELECT * FROM allowed").first()).resolves.toBeNull();
  });
});

describe("find and stats", () => {
  let A: AccountData;
  let member: Session;

  beforeAll(async () => {
    A = await seedAccount("adm-find");
    member = await addMember(A.owner, "adm-find-member@example.test", "member");
  });

  it("find: ids, dates and counts, no content", async () => {
    const row = (await env.DB.prepare(findSql(`  ${A.owner.email.toUpperCase()} `)).first())!;
    expect(row.id).toBe(A.owner.id);
    expect(row.role).toBe("owner");
    expect(row.account_id).toBeNull();
    expect(row.members).toBe(1);
    expect(row.boards).toBeGreaterThan(0);
    expect(row.tasks).toBeGreaterThan(0);
    expect(row.last_activity).toBeTruthy();
    expect(JSON.stringify(row)).not.toContain(A.marker);

    const m = (await env.DB.prepare(findSql(member.email)).first())!;
    expect(m.role).toBe("member");
    expect(m.account_id).toBe(A.owner.id);
    // Only the email that was asked for: the owner appears by id.
    expect(JSON.stringify(m)).not.toContain(A.owner.email);
    // A member sees the account's boards in its numbers.
    expect(m.boards).toBe(row.boards);
  });

  it("stats and weekly run and count", async () => {
    const s = (await env.DB.prepare(statsSql()).first())!;
    expect(s.accounts).toBeGreaterThan(0);
    expect(s.member_logins).toBeGreaterThan(0);
    expect(s.new_accounts_7d).toBeGreaterThan(0);
    expect(s.active_accounts_7d).toBeGreaterThan(0);
    const w = await env.DB.prepare(weeklySql()).all();
    expect(w.results.length).toBeGreaterThan(0);
  });

  it("audit rows hold ids only", async () => {
    await env.DB.prepare(
      "INSERT INTO admin_audit (at, action) VALUES (strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-800 days'), 'old')",
    ).run();
    await env.DB.exec(auditSql("find", A.owner.id));
    const old = await env.DB.prepare("SELECT COUNT(*) AS n FROM admin_audit WHERE action = 'old'").first<{ n: number }>();
    expect(old!.n).toBe(0);
    const r = (await env.DB.prepare("SELECT action, target_id FROM admin_audit ORDER BY id DESC LIMIT 1").first())!;
    expect(r).toEqual({ action: "find", target_id: A.owner.id });
  });
});

describe("delete on request", () => {
  it("the owner script removes the whole account and nothing else", async () => {
    await seedAccount("adm-keep");
    const before = await dumpAll();
    const A = await seedAccount("adm-del");
    await addMember(A.owner, "adm-del-member@example.test", "member");
    await addMember(A.owner, "adm-del-viewer@example.test", "viewer", { scope: "all" });

    await runScript(renderAll(await deletionStatements({ id: A.owner.id, account_id: null })));

    expect(await dumpAll()).toEqual(before);
    const gone = await env.DB.prepare("SELECT COUNT(*) AS n FROM deleted_accounts WHERE id = ?").bind(A.owner.id).first<{ n: number }>();
    expect(gone!.n).toBe(1);
    expect((await api("/api/boards", { as: A.owner })).status).toBe(401);
  });

  it("the member script closes a running timer and moves the hours to the owner", async () => {
    const A = await seedAccount("adm-mem");
    const m = await addMember(A.owner, "adm-mem-member@example.test", "member");
    await ok(`/api/tasks/${A.taskId}/timer/start`, { method: "POST", as: m });
    const entries = async (userId: string) =>
      (await env.DB.prepare("SELECT COUNT(*) AS n, SUM(ended_at IS NULL) AS open FROM time_entries WHERE user_id = ?")
        .bind(userId)
        .first<{ n: number; open: number | null }>())!;
    const memberBefore = await entries(m.id);
    const ownerBefore = await entries(A.owner.id);
    expect(memberBefore.open).toBe(1);

    const script = renderAll(await deletionStatements({ id: m.id, account_id: A.owner.id }));
    await runScript(script);

    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE id = ?").bind(m.id).first<{ n: number }>())!.n).toBe(0);
    const ownerAfter = await entries(A.owner.id);
    expect(ownerAfter.n).toBe(ownerBefore.n + memberBefore.n);
    expect(ownerAfter.open ?? 0).toBe(ownerBefore.open ?? 0);
    // The owner's account is otherwise intact.
    expect((await api("/api/boards", { as: A.owner })).status).toBe(200);
    // Running it again changes nothing (a failed run can be repeated).
    const after = await dumpAll();
    await runScript(script);
    expect(await dumpAll()).toEqual(after);
  });

  it("the member script does exactly what the app does (auto-stop cap, hours, rows)", async () => {
    // Two identical setups: a member with a 2 h auto-stop and a timer started 5 h ago.
    async function setup(tag: string) {
      const A = await seedAccount(tag);
      const m = await addMember(A.owner, `${tag}-member@example.test`, "member");
      await ok("/api/settings", { method: "PATCH", as: m, body: { auto_stop_hours: 2 } });
      await ok(`/api/tasks/${A.taskId}/timer/start`, { method: "POST", as: m });
      await env.DB.prepare("UPDATE time_entries SET started_at = '2026-01-01T08:00:00.000Z' WHERE user_id = ? AND ended_at IS NULL")
        .bind(m.id)
        .run();
      return { A, m };
    }
    /** What the account holds afterwards, with ids that differ between the twins left out. */
    async function state(ownerId: string, memberId: string) {
      const q = async (sql: string) => (await env.DB.prepare(sql).bind(ownerId, memberId).all()).results;
      return {
        users: await q("SELECT COUNT(*) AS n FROM users WHERE id IN (?1, ?2)"),
        time: await q(
          "SELECT started_at, ended_at, duration_seconds, rate_minor, currency FROM time_entries WHERE user_id IN (?1, ?2) ORDER BY started_at, duration_seconds",
        ),
        perLogin: await q(`SELECT
            (SELECT COUNT(*) FROM user_settings WHERE user_id = ?2) AS settings,
            (SELECT COUNT(*) FROM terms_acceptances WHERE user_id = ?2) AS terms,
            (SELECT COUNT(*) FROM api_keys WHERE user_id = ?2) AS keys,
            (SELECT COUNT(*) FROM pomodoro_done WHERE user_id IN (?1, ?2)) AS pomodoros,
            (SELECT COUNT(*) FROM deleted_accounts WHERE id = ?2) AS logged,
            (SELECT COUNT(*) FROM time_entries WHERE user_id = ?1 AND ended_at IS NULL) AS open_for_owner`),
      };
    }

    const real = await setup("adm-twin-real");
    await removeMemberLogin(env, real.m.id, real.A.owner.id);

    const script = await setup("adm-twin-script");
    await runScript(renderAll(await deletionStatements({ id: script.m.id, account_id: script.A.owner.id })));

    const a = await state(real.A.owner.id, real.m.id);
    const b = await state(script.A.owner.id, script.m.id);
    expect(b).toEqual(a);
    // And the cap really applied: 08:00 + 2 h.
    expect(a.time.some((t) => t.ended_at === "2026-01-01T10:00:00.000Z" && t.duration_seconds === 7200)).toBe(true);
  });
});

describe("plan grants", () => {
  it("grant, find and revoke work on the account the way the app reads them", async () => {
    const s = await register("admin-plan@example.test", { plan: "free" });
    const plan = async () => (await ok("/api/auth/me", { as: s })).user.plan;
    expect(await plan()).toBe("free");

    await env.DB.prepare(grantSql(s.id, "pro", "owner", null)).run();
    expect(await plan()).toBe("pro");
    const found = await env.DB.prepare(findSql("admin-plan@example.test")).first<{ plan: string; grants: string }>();
    expect(found?.plan).toBe("pro");
    expect(found?.grants).toBe("pro owner until forever");

    const counts = await env.DB.prepare(planCountsSql()).all<{ plan: string; accounts: number }>();
    expect(counts.results.find((r) => r.plan === "pro")?.accounts).toBeGreaterThan(0);

    await env.DB.prepare(revokeSql(s.id)).run();
    expect(await plan()).toBe("free");
  });

  it("refuses unknown plans and reasons, and dates in the past", () => {
    expect(() => grantSql("x", "gold" as never, "owner", null)).toThrow();
    expect(() => grantSql("x", "pro", "friend" as never, null)).toThrow();
    expect(() => untilToIso("2020-01-01")).toThrow();
    expect(() => untilToIso("2099-02-30")).toThrow();
    expect(untilToIso("2099-06-01")).toBe("2099-06-01T23:59:59.999Z");
  });

  it("escapes what it is given", () => {
    expect(grantSql("a'b", "pro", "owner", null, "id1")).toContain("'a''b'");
  });
});
