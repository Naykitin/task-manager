// Local days and months across clock changes (worker/lib/zone.ts) in everything that takes
// ?tz=: timesheet, reports, own entries, budgets, CSV import and the MCP tools.
// Madrid is UTC+2 in summer and UTC+1 in winter; the clocks go back on 2026-10-25.
import { beforeAll, describe, expect, it } from "vitest";
import { monthStart } from "../worker/lib/budget.ts";
import { Zone } from "../worker/lib/zone.ts";
import { type AccountData, api, callTool, createApiKey, ok, seedAccount } from "./helpers.ts";

const MADRID = "tz=Europe/Madrid";
const iso = (ms: number) => new Date(ms).toISOString();
let A: AccountData;

async function entry(startIso: string, secs: number) {
  await ok(`/api/tasks/${A.taskId}/time-entries`, {
    method: "POST",
    as: A.owner,
    body: { started_at: startIso, ended_at: iso(Date.parse(startIso) + secs * 1000) },
  });
}

beforeAll(async () => {
  A = await seedAccount("zones");
  await entry("2026-06-30T22:30:00.000Z", 600); // 1 July 00:30 in Madrid
  await entry("2026-10-24T22:30:00.000Z", 700); // 25 October 00:30, still summer time
  await entry("2026-10-25T22:30:00.000Z", 800); // 25 October 23:30, winter time already
  await entry("2026-10-31T23:30:00.000Z", 900); // 1 November 00:30
});

describe("Zone", () => {
  const madrid = Zone.named("Europe/Madrid")!;

  it("knows the offset of each date", () => {
    expect(madrid.date(Date.parse("2026-06-30T22:00:00Z"))).toBe("2026-07-01");
    expect(madrid.date(Date.parse("2026-12-31T22:59:59Z"))).toBe("2026-12-31");
    expect(iso(madrid.moment(Date.UTC(2026, 6, 1)))).toBe("2026-06-30T22:00:00.000Z");
    expect(iso(madrid.moment(Date.UTC(2026, 9, 25)))).toBe("2026-10-24T22:00:00.000Z");
    expect(iso(madrid.moment(Date.UTC(2026, 9, 26)))).toBe("2026-10-25T23:00:00.000Z");
    expect(iso(madrid.moment(Date.UTC(2026, 2, 30)))).toBe("2026-03-29T22:00:00.000Z");
  });

  it("starts a day whose midnight is skipped or comes twice", () => {
    // Santiago skips 00:00-01:00 on 2024-09-08; in Havana 00:00-01:00 came twice on 2024-11-03.
    expect(iso(Zone.named("America/Santiago")!.moment(Date.UTC(2024, 8, 8)))).toBe("2024-09-08T04:00:00.000Z");
    expect(iso(Zone.named("America/Havana")!.moment(Date.UTC(2024, 10, 3)))).toBe("2024-11-03T04:00:00.000Z");
  });

  it("each day begins where its date does, all year, in zones of every kind", () => {
    for (const name of ["Europe/Madrid", "America/Santiago", "Australia/Lord_Howe", "Asia/Kathmandu", "Pacific/Apia"]) {
      const zone = Zone.named(name)!;
      for (let d = 0; d < 366; d++) {
        const wall = Date.UTC(2024, 0, 1 + d);
        const start = zone.moment(wall);
        const day = iso(wall).slice(0, 10);
        expect(zone.date(start), `${name} ${day}`).toBe(day);
        expect(zone.date(start - 1) < day, `${name} before ${day}`).toBe(true);
      }
    }
  });

  it("ends its search on old dates whose offsets have seconds", () => {
    for (const [name, year, month, day] of [["Europe/Madrid", 1900, 11, 31], ["Africa/Monrovia", 1972, 0, 7], ["Europe/Paris", 1911, 2, 11]] as const) {
      const wall = Date.UTC(year, month, day);
      const zone = Zone.named(name)!;
      expect(zone.date(zone.moment(wall)), name).toBe(iso(wall).slice(0, 10));
    }
  });

  it("takes any junk as an offset", () => {
    for (const bad of [{ toString: 1, valueOf: 1 }, [], true, null, NaN, "x"]) {
      expect(Zone.of(null, bad).date(Date.parse("2026-07-01T23:59:00Z"))).toBe("2026-07-01");
    }
  });

  it("starts the month with the offset of its first day", () => {
    expect(monthStart(madrid, Date.parse("2026-10-28T12:00:00Z"))).toBe("2026-09-30T22:00:00.000Z");
    expect(monthStart(Zone.fixed(60), Date.parse("2026-10-31T23:30:00Z"))).toBe("2026-10-31T23:00:00.000Z");
  });

  it("falls back to the offset for a name nobody knows", () => {
    for (const bad of [null, "", "Mars/Base", "x".repeat(1000), 5, {}]) {
      expect(Zone.of(bad, 60).date(Date.parse("2026-07-01T23:30:00Z"))).toBe("2026-07-02");
    }
  });
});

describe("reports with a time zone", () => {
  it("the timesheet puts entries on their local days on both sides of a clock change", async () => {
    const july = await ok(`/api/timesheet?start=2026-07-01&end=2026-07-31&${MADRID}&tzOffset=60`, { as: A.owner });
    expect(july.days.map((d: { date: string; total_seconds: number }) => [d.date, d.total_seconds])).toEqual([["2026-07-01", 600]]);
    const october = await ok(`/api/timesheet?start=2026-10-01&end=2026-10-31&${MADRID}`, { as: A.owner });
    expect(october.days.map((d: { date: string; total_seconds: number }) => [d.date, d.total_seconds])).toEqual([["2026-10-25", 1500]]);
  });

  it("the report and the CSV count the same period", async () => {
    const report = await ok(`/api/reports?start=2026-10-25&end=2026-10-25&${MADRID}`, { as: A.owner });
    expect(report.totals.seconds).toBe(1500);
    const csv = await api(`/api/timesheet/export?start=2026-07-01&end=2026-07-01&${MADRID}`, { as: A.owner });
    expect(csv.status).toBe(200);
    expect(csv.text).toContain("2026-07-01,");
  });

  it("an app that sends only tzOffset gets what it got before", async () => {
    const july = await ok("/api/timesheet?start=2026-07-01&end=2026-07-31&tzOffset=60", { as: A.owner });
    expect(july.days).toEqual([]);
  });

  it("92 days with the extra autumn hour are still 92 days", async () => {
    const period = `start=2026-10-01&end=2026-12-31&${MADRID}`;
    expect((await api(`/api/time-entries?${period}`, { as: A.owner })).status).toBe(200);
    expect((await api(`/api/time-entries?start=2026-09-30&end=2026-12-31&${MADRID}`, { as: A.owner })).status).toBe(400);
  });

  it("MCP takes time_zone, and says when it is wrong", async () => {
    const key = await createApiKey(A.owner, ["read"]);
    const args = { start: "2026-07-01", end: "2026-07-31", time_zone: "Europe/Madrid" };
    expect(JSON.stringify(await callTool(key, "get_timesheet", args))).toContain("2026-07-01");
    expect(JSON.stringify(await callTool(key, "get_report", args))).toContain("600");
    expect(JSON.stringify(await callTool(key, "get_report", { ...args, time_zone: "Mars/Base" }))).toContain("IANA");
  });

  it("an imported timesheet row lands at 09:00 of its own day", async () => {
    const csv = "date,board,task,duration_seconds\n2026-07-15,Zone import,Row,3600";
    await ok("/api/time-entries/import", { method: "POST", as: A.owner, body: { csv, time_zone: "Europe/Madrid", tz_offset_minutes: 60 } });
    const { entries } = await ok(`/api/time-entries?start=2026-07-15&end=2026-07-15&${MADRID}`, { as: A.owner });
    expect(entries.map((e: { started_at: string }) => e.started_at)).toEqual(["2026-07-15T07:00:00.000Z"]);
  });
});
