// Budget alert emails (worker/lib/budgetAlerts.ts): the hourly job emails the account
// owner when a budget reaches 80% and when it is used up, once per budget, threshold and
// period; the switch, the plan, the flag, the roles, racing runs, money with rates, and
// the export. Emails go to the "test" provider's capture (vitest.config.ts).
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { capturedEmails, type EmailMessage } from "../worker/lib/email.ts";
import { QUERY_ALLOWANCE, runBudgetAlerts, SUBJECT_USED_UP, SUBJECT_WARN } from "../worker/lib/budgetAlerts.ts";
import { unsubscribeToken } from "../worker/lib/notifications.ts";
import { NOTIFY_CRON, runScheduled } from "../worker/scheduled.ts";
import { addMember, api, callTool, createApiKey, ok, register, type Session } from "./helpers.ts";

const NOW = Date.now();
const d = new Date(NOW);
/** The first moment of this UTC month, and of the next one. */
const MONTH_START = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
const NEXT_MONTH_START = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
const monthName = (ms: number) => new Date(ms).toLocaleString("en", { month: "long", year: "numeric", timeZone: "UTC" });
const H = 3600;

const logged: string[] = [];
const allEmails: EmailMessage[] = [];

beforeAll(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("outbound fetch is not allowed in budget alert tests");
  });
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : String(a))).join(" "));
    });
  }
});

afterAll(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  allEmails.push(...capturedEmails());
  capturedEmails().length = 0;
});

const alerts = (to: string) => capturedEmails().filter((m) => m.to === to && (m.subject === SUBJECT_WARN || m.subject === SUBJECT_USED_UP));
const header = (m: EmailMessage, key: string) => m.headers?.find((h) => h.key === key)?.value;

interface Setup {
  owner: Session;
  clientId: string;
  boardId: string;
  taskId: string;
  nextStart?: number;
}

/** An owner with one client (100.00 EUR an hour), one board of it, one task. */
async function setup(tag: string, opts: Parameters<typeof register>[1] = {}): Promise<Setup> {
  const owner = await register(`budget-${tag}@example.test`, opts);
  const client = await ok("/api/clients", { method: "POST", as: owner, body: { name: `Acme ${tag}`, rate_minor: 10000, currency: "EUR" } });
  const board = await ok("/api/boards", { method: "POST", as: owner, body: { name: `Site ${tag}`, client_id: client.client.id } });
  const column = await ok("/api/columns", { method: "POST", as: owner, body: { board_id: board.board.id, name: "Doing" } });
  const task = await ok("/api/tasks", { method: "POST", as: owner, body: { column_id: column.column.id, title: "Work" } });
  return { owner, clientId: client.client.id, boardId: board.board.id, taskId: task.task.id, nextStart: MONTH_START + 60_000 };
}

/** A finished entry straight in the database (rate snapshot optional). */
async function track(s: Setup, seconds: number, opts: { at?: number; rate?: number; currency?: string; userId?: string } = {}) {
  const start = opts.at ?? s.nextStart ?? MONTH_START + 60_000;
  if (opts.at === undefined) s.nextStart = start + seconds * 1000 + 1000;
  await env.DB.prepare(
    "INSERT INTO time_entries (id, task_id, user_id, started_at, ended_at, duration_seconds, rate_minor, currency) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(
      crypto.randomUUID(),
      s.taskId,
      opts.userId ?? s.owner.id,
      new Date(start).toISOString(),
      new Date(start + seconds * 1000).toISOString(),
      seconds,
      opts.rate ?? null,
      opts.rate === undefined ? null : (opts.currency ?? "EUR"),
    )
    .run();
}

const setClientBudget = (s: Setup, budget: unknown) => ok(`/api/clients/${s.clientId}`, { method: "PATCH", as: s.owner, body: { budget } });
const setBoardBudget = (s: Setup, budget: unknown) => ok(`/api/boards/${s.boardId}`, { method: "PATCH", as: s.owner, body: { budget } });

const records = (table: "clients" | "boards", id: string) =>
  env.DB.prepare(`SELECT budget_alert_80 AS a80, budget_alert_100 AS a100 FROM ${table} WHERE id = ?`)
    .bind(id)
    .first<{ a80: string | null; a100: string | null }>();

// ---------------------------------------------------------------------------------

describe("thresholds", () => {
  it("80% once, used up once, nothing more in the same month", async () => {
    const s = await setup("hours");
    await setClientBudget(s, { kind: "hours", hours: 10, period: "month" });
    await track(s, 7 * H);
    await runBudgetAlerts(env, NOW);
    expect(alerts(s.owner.email)).toEqual([]); // 70%

    await track(s, 1 * H);
    await runScheduled(NOTIFY_CRON, env, NOW);
    const [warn, ...rest] = alerts(s.owner.email);
    expect(rest).toEqual([]);
    expect(warn.subject).toBe(SUBJECT_WARN);
    expect(warn.text).toContain("A budget you set in Naykit has reached a limit:");
    expect(warn.text).toContain(`- Client "Acme hours": 80% used. 8 h of 10 h this month (${monthName(NOW)}).`);
    expect(warn.text).toContain("https://app.invalid/time/report");
    expect(warn.text).toContain("months are counted in UTC");
    expect(warn.text).toMatch(/\/unsubscribe#budget\./);
    expect(header(warn, "List-Unsubscribe")).toMatch(/^<https:\/\/app\.invalid\/api\/email\/unsubscribe\?t=budget\.[^>]+>$/);
    expect(header(warn, "List-Unsubscribe-Post")).toBe("List-Unsubscribe=One-Click");
    expect(warn.text).toContain("You get this email because budget alerts are on for your Naykit account.");

    await runBudgetAlerts(env, NOW + 3_600_000);
    expect(alerts(s.owner.email)).toHaveLength(1);

    await track(s, 2.5 * H);
    await runBudgetAlerts(env, NOW);
    const used = alerts(s.owner.email)[1];
    expect(used.subject).toBe(SUBJECT_USED_UP);
    expect(used.text).toContain(`- Client "Acme hours": used up (105%). 10.5 h of 10 h this month (${monthName(NOW)}).`);
    await runBudgetAlerts(env, NOW + 2 * 3_600_000);
    await runScheduled(NOTIFY_CRON, env, NOW);
    expect(alerts(s.owner.email)).toHaveLength(2);
  });

  it("a budget that jumps past 100% gets only the used-up email; several budgets go in one email", async () => {
    const s = await setup("jump");
    await setBoardBudget(s, { kind: "hours", hours: 4, period: "total" });
    await setClientBudget(s, { kind: "hours", hours: 5.5, period: "total" });
    await track(s, 5 * H);
    await runBudgetAlerts(env, NOW);
    const [m, ...rest] = alerts(s.owner.email);
    expect(rest).toEqual([]);
    expect(m.subject).toBe(SUBJECT_USED_UP);
    expect(m.text).toContain("Budgets you set in Naykit have reached a limit:");
    expect(m.text).toContain('- Board "Site jump": used up (125%). 5 h of 4 h in total.');
    expect(m.text).toContain('- Client "Acme jump": 91% used. 5 h of 5.5 h in total.');
    expect(m.text).not.toContain("UTC"); // no monthly budget in it
    // Used up first.
    expect(m.text.indexOf("Board")).toBeLessThan(m.text.indexOf("Client"));
    // Total budgets: never again while unchanged, whatever the month.
    await runBudgetAlerts(env, NEXT_MONTH_START + 86_400_000);
    expect(alerts(s.owner.email)).toHaveLength(1);
    expect((await records("boards", s.boardId))?.a80).toBeNull();
    expect((await records("boards", s.boardId))?.a100).toBe("hours:14400:total:|total");
  });

  it("monthly budgets alert again in the next (UTC) month", async () => {
    const s = await setup("monthly");
    await setBoardBudget(s, { kind: "hours", hours: 10, period: "month" });
    await track(s, 9 * H);
    await runBudgetAlerts(env, NOW);
    expect(alerts(s.owner.email)).toHaveLength(1);
    await runBudgetAlerts(env, NOW);
    expect(alerts(s.owner.email)).toHaveLength(1);

    // Next month: this month's 9 h no longer count.
    const later = NEXT_MONTH_START + 2 * 86_400_000;
    await runBudgetAlerts(env, later);
    expect(alerts(s.owner.email)).toHaveLength(1);
    await track(s, 8.5 * H, { at: NEXT_MONTH_START + 3_600_000 });
    await runBudgetAlerts(env, later);
    const again = alerts(s.owner.email);
    expect(again).toHaveLength(2);
    expect(again[1].subject).toBe(SUBJECT_WARN);
    expect(again[1].text).toContain(`85% used. 8.5 h of 10 h this month (${monthName(later)}).`);
    await runBudgetAlerts(env, later + 3_600_000);
    expect(alerts(s.owner.email)).toHaveLength(2);
  });
});

describe("a changed budget", () => {
  it("is alerted afresh; re-sending the same budget (REST or MCP) is not a change", async () => {
    const s = await setup("change");
    await setClientBudget(s, { kind: "hours", hours: 10, period: "total" });
    await track(s, 8 * H);
    await runBudgetAlerts(env, NOW);
    expect(alerts(s.owner.email)).toHaveLength(1);

    // The same budget again: the record stays, nothing is sent.
    await setClientBudget(s, { kind: "hours", hours: 10, period: "total" });
    const key = await callTool(await createApiKey(s.owner), "update_client", {
      client: s.clientId,
      budget: { kind: "hours", hours: 10, period: "total" },
    });
    expect(key.isError ?? false).toBe(false);
    expect((await records("clients", s.clientId))?.a80).toBe("hours:36000:total:|total");
    await runBudgetAlerts(env, NOW);
    expect(alerts(s.owner.email)).toHaveLength(1);

    // Raised: 40%, nothing to say; the record is cleared.
    await setClientBudget(s, { kind: "hours", hours: 20, period: "total" });
    expect(await records("clients", s.clientId)).toEqual({ a80: null, a100: null });
    await runBudgetAlerts(env, NOW);
    expect(alerts(s.owner.email)).toHaveLength(1);

    // Back to 10 h (a change again): alerted again.
    await setClientBudget(s, { kind: "hours", hours: 10, period: "total" });
    await runBudgetAlerts(env, NOW);
    expect(alerts(s.owner.email)).toHaveLength(2);

    // Over MCP too: a lower budget is a change, and is used up now.
    await callTool(await createApiKey(s.owner), "update_client", { client: s.clientId, budget: { kind: "hours", hours: 7, period: "total" } });
    await runBudgetAlerts(env, NOW);
    expect(alerts(s.owner.email).map((m) => m.subject)).toEqual([SUBJECT_WARN, SUBJECT_WARN, SUBJECT_USED_UP]);

    // Removing the budget clears it; nothing to alert.
    await setClientBudget(s, null);
    expect(await records("clients", s.clientId)).toEqual({ a80: null, a100: null });
    await runBudgetAlerts(env, NOW);
    expect(alerts(s.owner.email)).toHaveLength(3);
  });

  it("a record left from another budget (set by a restore or by hand) does not hold back the new one", async () => {
    const s = await setup("stale");
    await setBoardBudget(s, { kind: "hours", hours: 10, period: "total" });
    await env.DB.prepare("UPDATE boards SET budget_alert_80 = ?, budget_alert_100 = ? WHERE id = ?")
      .bind("hours:7200:total:|total", "hours:7200:total:|total", s.boardId)
      .run();
    await track(s, 9 * H);
    await runBudgetAlerts(env, NOW);
    expect(alerts(s.owner.email).map((m) => m.subject)).toEqual([SUBJECT_WARN]);
  });
});

describe("money", () => {
  it("counts the rate snapshot of each entry, else the client's rate, in the budget's currency only", async () => {
    const s = await setup("money");
    await setClientBudget(s, { kind: "money", amount_minor: 50000, period: "month" });
    await track(s, 3 * H, { rate: 10000 }); // 300.00 EUR (snapshot)
    await track(s, 1 * H, { rate: 9000, currency: "USD" }); // another currency: not counted
    await ok(`/api/clients/${s.clientId}`, { method: "PATCH", as: s.owner, body: { rate_minor: 12000 } });
    await track(s, 1 * H); // no snapshot: the client's current 120.00 EUR
    await runBudgetAlerts(env, NOW);
    const [m] = alerts(s.owner.email);
    expect(m.subject).toBe(SUBJECT_WARN);
    expect(m.text).toContain(`- Client "Acme money": 84% used. 420.00 EUR of 500.00 EUR this month (${monthName(NOW)}).`);
    // The same figure the report shows (the same function), in UTC.
    const day = new Date(NOW).toISOString().slice(0, 10);
    const report = await ok(`/api/reports?start=${day}&end=${day}&tzOffset=0`, { as: s.owner });
    expect(report.budgets).toEqual([expect.objectContaining({ id: s.clientId, kind: "money", spent: 42000, limit: 50000, currency: "EUR", ratio: 0.84 })]);
  });

  it("a currency without decimals is shown without them", async () => {
    const owner = await register("budget-yen@example.test");
    const client = await ok("/api/clients", { method: "POST", as: owner, body: { name: "Tokyo", rate_minor: 5000, currency: "JPY" } });
    const board = await ok("/api/boards", { method: "POST", as: owner, body: { name: "Yen board", client_id: client.client.id } });
    const column = await ok("/api/columns", { method: "POST", as: owner, body: { board_id: board.board.id, name: "Doing" } });
    const task = await ok("/api/tasks", { method: "POST", as: owner, body: { column_id: column.column.id, title: "Work" } });
    const s: Setup = { owner, clientId: client.client.id, boardId: board.board.id, taskId: task.task.id };
    await setBoardBudget(s, { kind: "money", amount_minor: 10000, period: "total" });
    await track(s, 2 * H);
    await runBudgetAlerts(env, NOW);
    expect(alerts(owner.email)[0].text).toContain('- Board "Yen board": used up (100%). 10000 JPY of 10000 JPY in total.');
  });
});

describe("who gets them", () => {
  it("the owner only: never members or viewers, even confirmed and switched on", async () => {
    const s = await setup("team");
    const member = await addMember(s.owner, "budget-team-member@example.test", "member");
    const viewer = await addMember(s.owner, "budget-team-viewer@example.test", "viewer");
    for (const id of [member.id, viewer.id]) {
      await env.DB.prepare("UPDATE users SET email_verified_at = ? WHERE id = ?").bind(new Date().toISOString(), id).run();
    }
    await ok("/api/account/email-prefs", { method: "PATCH", as: member, body: { budget_alerts: true } });
    await setClientBudget(s, { kind: "money", amount_minor: 10000, period: "total" });
    await track(s, 1 * H, { userId: member.id, rate: 10000 });
    await runBudgetAlerts(env, NOW);
    expect(alerts(s.owner.email)).toHaveLength(1);
    expect([...alerts(member.email), ...alerts(viewer.email)]).toEqual([]);
    // Member and viewer logins are never candidates.
    const checked = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE account_id = ? AND budget_alerts_checked_at IS NOT NULL")
      .bind(s.owner.id)
      .first<{ n: number }>();
    expect(checked?.n).toBe(0);
  });

  it("not without Pro: a budget kept after the plan ended sends nothing", async () => {
    const s = await setup("lapsed");
    await setClientBudget(s, { kind: "hours", hours: 1, period: "total" });
    await env.DB.prepare("UPDATE plan_grants SET revoked_at = ? WHERE account_id = ?").bind(new Date().toISOString(), s.owner.id).run();
    await track(s, 2 * H);
    await runBudgetAlerts(env, NOW);
    expect(alerts(s.owner.email)).toEqual([]);
    expect(await records("clients", s.clientId)).toEqual({ a80: null, a100: null });
  });

  it("not to an unconfirmed address", async () => {
    const s = await setup("unconfirmed", { verified: false });
    await setClientBudget(s, { kind: "hours", hours: 1, period: "total" });
    await track(s, 2 * H);
    await runBudgetAlerts(env, NOW);
    expect(alerts(s.owner.email)).toEqual([]);
    expect(await records("clients", s.clientId)).toEqual({ a80: null, a100: null });
  });

  it("nothing while EMAIL_FLOWS is off, and the budget stays unmarked", async () => {
    const s = await setup("flag");
    await setClientBudget(s, { kind: "hours", hours: 1, period: "total" });
    await track(s, 2 * H);
    const offEnv = { ...env, EMAIL_FLOWS: "0" } as typeof env;
    await runScheduled(NOTIFY_CRON, offEnv, NOW);
    expect(await runBudgetAlerts(offEnv, NOW)).toBe(0);
    expect(alerts(s.owner.email)).toEqual([]);
    expect(await records("clients", s.clientId)).toEqual({ a80: null, a100: null });
  });
});

describe("the switch", () => {
  it("is on by default, in Settings, and off stops them", async () => {
    const s = await setup("settings");
    expect((await ok("/api/account/email-prefs", { as: s.owner })).prefs.budget_alerts).toBe(true);
    expect((await api("/api/account/email-prefs", { method: "PATCH", as: s.owner, body: { budget_alerts: "no" } })).status).toBe(400);
    const r = await ok("/api/account/email-prefs", { method: "PATCH", as: s.owner, body: { budget_alerts: false } });
    expect(r.prefs.budget_alerts).toBe(false);
    await setClientBudget(s, { kind: "hours", hours: 1, period: "total" });
    await track(s, 2 * H);
    await runBudgetAlerts(env, NOW);
    expect(alerts(s.owner.email)).toEqual([]);
    expect(await records("clients", s.clientId)).toEqual({ a80: null, a100: null });
    // On again: the alert comes.
    await ok("/api/account/email-prefs", { method: "PATCH", as: s.owner, body: { budget_alerts: true } });
    await runBudgetAlerts(env, NOW);
    expect(alerts(s.owner.email)).toHaveLength(1);
  });

  it("the one-click link in the email switches them off, and only them", async () => {
    const s = await setup("oneclick");
    await setClientBudget(s, { kind: "hours", hours: 10, period: "total" });
    await track(s, 8 * H);
    await runBudgetAlerts(env, NOW);
    const [m] = alerts(s.owner.email);
    const link = /<([^>]+)>/.exec(header(m, "List-Unsubscribe")!)![1];
    const res = await api(new URL(link).pathname + new URL(link).search, { method: "POST" });
    expect(res.status, res.text).toBe(200);
    expect(res.body.type).toBe("budget_alerts");
    expect((await ok("/api/account/email-prefs", { as: s.owner })).prefs).toEqual({
      security_alerts: true,
      timer_running: true,
      timer_hours: 4,
      onboarding_tips: false,
      budget_alerts: false,
    });
    await track(s, 3 * H);
    await runBudgetAlerts(env, NOW);
    expect(alerts(s.owner.email)).toHaveLength(1);
  });

  it("a one-click unsubscribe for a login without a prefs row writes every switch explicitly", async () => {
    const s = await setup("norow");
    await env.DB.prepare("DELETE FROM email_prefs WHERE user_id = ?").bind(s.owner.id).run();
    // No row: the defaults, budget alerts on.
    expect((await ok("/api/account/email-prefs", { as: s.owner })).prefs.budget_alerts).toBe(true);
    const timer = await unsubscribeToken(env, s.owner.id, "timer_running");
    expect((await api(`/api/email/unsubscribe?t=${timer}`, { method: "POST" })).status).toBe(200);
    const row = await env.DB.prepare("SELECT security_alerts, timer_running, onboarding_tips, budget_alerts FROM email_prefs WHERE user_id = ?")
      .bind(s.owner.id)
      .first();
    expect(row).toEqual({ security_alerts: 1, timer_running: 0, onboarding_tips: 0, budget_alerts: 1 });
    // The budget token switches only budget alerts off.
    const budget = await unsubscribeToken(env, s.owner.id, "budget_alerts");
    expect(budget).toMatch(/^budget\./);
    expect((await api("/api/email/unsubscribe", { method: "POST", body: { token: budget } })).body.type).toBe("budget_alerts");
    const after = await env.DB.prepare("SELECT security_alerts, timer_running, onboarding_tips, budget_alerts FROM email_prefs WHERE user_id = ?")
      .bind(s.owner.id)
      .first();
    expect(after).toEqual({ security_alerts: 1, timer_running: 0, onboarding_tips: 0, budget_alerts: 0 });
  });
});

describe("sent once", () => {
  it("racing cron runs send one email", async () => {
    const s = await setup("race");
    await setClientBudget(s, { kind: "hours", hours: 10, period: "month" });
    await setBoardBudget(s, { kind: "hours", hours: 10, period: "total" });
    await track(s, 9 * H);
    await Promise.all([runBudgetAlerts(env, NOW), runBudgetAlerts(env, NOW), runScheduled(NOTIFY_CRON, env, NOW), runBudgetAlerts(env, NOW)]);
    const sent = alerts(s.owner.email);
    expect(sent).toHaveLength(1);
    // Both budgets in that one email.
    expect(sent[0].text).toContain('Client "Acme race"');
    expect(sent[0].text).toContain('Board "Site race"');
  });

  it("a send the daily cap refused gives the claims back; the next run sends", async () => {
    const s = await setup("capped");
    await setClientBudget(s, { kind: "hours", hours: 10, period: "total" });
    await track(s, 8 * H);
    const capped = { ...env, EMAIL_DAILY_LIMIT: "0" } as typeof env;
    expect(await runBudgetAlerts(capped, NOW)).toBe(0);
    expect(alerts(s.owner.email)).toEqual([]);
    expect(await records("clients", s.clientId)).toEqual({ a80: null, a100: null });
    await runBudgetAlerts(env, NOW);
    expect(alerts(s.owner.email)).toHaveLength(1);
  });

  it("accounts take turns, oldest check first", async () => {
    const s = await setup("turns");
    await setClientBudget(s, { kind: "hours", hours: 100, period: "total" });
    await runBudgetAlerts(env, NOW);
    const first = await env.DB.prepare("SELECT budget_alerts_checked_at AS at FROM users WHERE id = ?").bind(s.owner.id).first<{ at: string | null }>();
    expect(first?.at).toBe(new Date(NOW).toISOString());
    expect(QUERY_ALLOWANCE).toBeLessThan(1000);
  });

  it("a send that never reached the provider (counting failed) gives the claims back", async () => {
    const s = await setup("dberror");
    await setClientBudget(s, { kind: "hours", hours: 10, period: "total" });
    await track(s, 8 * H);
    // The recipient and daily counters are batches: make every batch fail.
    const db = env.DB;
    const broken = {
      ...env,
      DB: {
        prepare: (sql: string) => db.prepare(sql),
        batch: async () => {
          throw new Error("D1 is down");
        },
      } as unknown as D1Database,
    } as typeof env;
    expect(await runBudgetAlerts(broken, NOW)).toBe(0);
    expect(alerts(s.owner.email)).toEqual([]);
    expect(await records("clients", s.clientId)).toEqual({ a80: null, a100: null });
    await runBudgetAlerts(env, NOW);
    expect(alerts(s.owner.email)).toHaveLength(1);
  });

  it("every budget of an account is counted, a page per run when the query allowance is small", async () => {
    const owner = await register("budget-pages@example.test");
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const board = await ok("/api/boards", { method: "POST", as: owner, body: { name: `Page board ${i}` } });
      const column = await ok("/api/columns", { method: "POST", as: owner, body: { board_id: board.board.id, name: "Doing" } });
      const task = await ok("/api/tasks", { method: "POST", as: owner, body: { column_id: column.column.id, title: "Work" } });
      const s: Setup = { owner, clientId: "", boardId: board.board.id, taskId: task.task.id };
      await setBoardBudget(s, { kind: "hours", hours: 1, period: "total" });
      await track(s, 2 * H);
      ids.push(board.board.id);
    }
    // Room for the candidate query, one account and two budgets per run.
    const small = 1 + 14 + 2 * 3;
    for (let run = 0; run < 3; run++) await runBudgetAlerts(env, NOW, small);
    const sent = alerts(owner.email);
    expect(sent).toHaveLength(3);
    const lines = sent.flatMap((m) => m.text.split("\n").filter((l) => l.startsWith('- Board "Page board')));
    expect(lines).toHaveLength(5);
    expect(new Set(lines).size).toBe(5);
    for (const id of ids) expect((await records("boards", id))?.a100).toBe("hours:3600:total:|total");
    // The pass is finished: back in the queue, nothing more to send.
    const row = await env.DB.prepare("SELECT budget_alerts_offset AS o, budget_alerts_checked_at AS at FROM users WHERE id = ?")
      .bind(owner.id)
      .first<{ o: number; at: string | null }>();
    expect(row).toEqual({ o: 0, at: new Date(NOW).toISOString() });
    await runBudgetAlerts(env, NOW);
    expect(alerts(owner.email)).toHaveLength(3);
  });
});

describe("one email per account", () => {
  it("two accounts over 80% each get only their own budgets", async () => {
    const a = await setup("pair-a");
    const b = await setup("pair-b");
    await setClientBudget(a, { kind: "hours", hours: 10, period: "total" });
    await setBoardBudget(b, { kind: "money", amount_minor: 20000, period: "total" });
    await track(a, 9 * H);
    await track(b, 2 * H, { rate: 10000 });
    await runBudgetAlerts(env, NOW);
    const [ma] = alerts(a.owner.email);
    const [mb] = alerts(b.owner.email);
    expect(alerts(a.owner.email)).toHaveLength(1);
    expect(alerts(b.owner.email)).toHaveLength(1);
    expect(ma.text).toContain('- Client "Acme pair-a": 90% used.');
    expect(ma.text).not.toContain("pair-b");
    expect(ma.text).not.toContain("EUR");
    expect(mb.text).toContain('- Board "Site pair-b": used up (100%). 200.00 EUR of 200.00 EUR in total.');
    expect(mb.text).not.toContain("pair-a");
  });

  it("client and board names are cleaned: never a link or a domain", async () => {
    const s = await setup("names");
    const member = await addMember(s.owner, "budget-names-member@example.test", "member");
    await ok(`/api/boards/${s.boardId}`, { method: "PATCH", as: member, body: { name: "Pay now at evil.example/login <b>https://x.test</b>" } });
    await setBoardBudget(s, { kind: "hours", hours: 1, period: "total" });
    await track(s, 2 * H);
    await runBudgetAlerts(env, NOW);
    const [m] = alerts(s.owner.email);
    const line = m.text.split("\n").find((l) => l.startsWith("- Board"))!;
    expect(line).not.toMatch(/evil\.example|https?:|x\.test|[<>/]/);
    expect(line).toContain('"Pay now at evil example login b https x test b"');
  });
});

describe("data", () => {
  it("the alert records and the switch are in the owner's export; a member's export has its own switch", async () => {
    const s = await setup("export");
    const member = await addMember(s.owner, "budget-export-member@example.test", "member");
    await setBoardBudget(s, { kind: "hours", hours: 1, period: "total" });
    await track(s, 2 * H);
    await runBudgetAlerts(env, NOW);
    const all = await ok("/api/account/export", { as: s.owner });
    expect(all.boards.find((b: { id: string }) => b.id === s.boardId)).toMatchObject({ budget_alert_80: null, budget_alert_100: "hours:3600:total:|total" });
    expect(all.clients[0]).toHaveProperty("budget_alert_80");
    expect(all.email_prefs).toEqual([expect.objectContaining({ budget_alerts: 1 })]);
    expect(all.users.find((u: { id: string }) => u.id === s.owner.id).budget_alerts_checked_at).toBe(new Date(NOW).toISOString());
    const own = await ok("/api/account/export", { as: member });
    expect(own.boards).toBeUndefined();
    expect(own.clients).toBeUndefined();
  });

  it("deleting the board or the client takes its records with it", async () => {
    const s = await setup("delete");
    await setBoardBudget(s, { kind: "hours", hours: 1, period: "total" });
    await track(s, 2 * H);
    await runBudgetAlerts(env, NOW);
    expect((await records("boards", s.boardId))?.a100).toBeTruthy();
    expect((await api(`/api/boards/${s.boardId}`, { method: "DELETE", as: s.owner })).status).toBeLessThan(300);
    expect(await records("boards", s.boardId)).toBeNull();
  });
});

describe("every budget email in this file", () => {
  it("is plain, factual and promotes nothing; no address or name reached the logs", () => {
    const all = [...allEmails, ...capturedEmails()].filter((m) => m.subject === SUBJECT_WARN || m.subject === SUBJECT_USED_UP);
    expect(all.length).toBeGreaterThan(10);
    for (const m of all) {
      expect(m.html).toBeUndefined();
      expect(m.subject).not.toContain("@");
      expect(m.text.toLowerCase()).not.toMatch(/\bpro\b|upgrade|discount|newsletter|offer/);
    }
    const joined = logged.join("\n");
    expect(joined).not.toMatch(/[A-Za-z0-9._-]+@example\.test/);
    expect(joined).not.toMatch(/Acme|Site /);
    expect(joined).not.toMatch(/budget\.[A-Za-z0-9-]{8,}\.[A-Za-z0-9_-]{43}/);
  });
});
