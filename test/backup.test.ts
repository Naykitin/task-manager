// Daily D1 backup (worker/lib/backup.ts): the dump must restore into an empty
// database, statement by statement with foreign keys enforced (as D1 imports),
// and give back exactly the same rows.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { BACKUP_PREFIX, runBackup } from "../worker/lib/backup.ts";
import { decryptBackup } from "../worker/lib/backupCrypto.ts";
import { addMember, ok, seedAccount } from "./helpers.ts";

async function tables(): Promise<string[]> {
  const { results } = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
  ).all<{ name: string }>();
  return results.map((r) => r.name);
}

async function dumpRows(): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const t of await tables()) {
    const { results } = await env.DB.prepare(`SELECT * FROM "${t}"`).all();
    out[t] = results.map((r) => JSON.stringify(r)).sort();
  }
  return out;
}

async function indexes(): Promise<string[]> {
  const { results } = await env.DB.prepare(
    // Triggers too: the task totals (migrations/0029) must come back, after the rows, so
    // the restored totals are not counted twice (dumpRows compares them).
    "SELECT type || ':' || name AS name FROM sqlite_master WHERE type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY type, name",
  ).all<{ name: string }>();
  return results.map((r) => r.name);
}

/** Splits SQL text into statements on `;` outside quotes and comments. */
function splitSql(sql: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (quote) {
      cur += ch;
      if (ch === quote) {
        if (sql[i + 1] === quote) cur += sql[++i];
        else quote = null;
      }
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    if (ch === ";") {
      // A trigger body holds statements of its own: it ends at "END;" (as in sqlite3_complete,
      // which `wrangler d1 execute` follows).
      if (/^\s*CREATE\s+(TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i.test(cur) && !/\bEND\s*$/i.test(cur)) {
        cur += ch;
        continue;
      }
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

async function gunzip(buf: ArrayBuffer): Promise<string> {
  return new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
}

beforeAll(async () => {
  const A = await seedAccount("bk-a");
  await seedAccount("bk-b");
  // A member references the owner (users.account_id): the dump must order them.
  const m = await addMember(A.owner, "member-bk@example.test", "member");
  await ok(`/api/tasks/${A.taskId}/time-entries`, {
    method: "POST",
    as: m,
    body: { started_at: "2026-11-10T09:00:00.000Z", ended_at: "2026-11-10T10:00:00.000Z" },
  });
  // Awkward content: quotes, a semicolon, newlines, non-ASCII and a NUL
  // character (quote() alone would cut the text there) must survive.
  await ok(`/api/tasks/${A.taskId}`, {
    method: "PATCH",
    as: A.owner,
    body: { description: "it's \"quoted\"; with\nnew lines -- and ñ, ü, 漢字 and a\u0000NUL inside" },
  });
  await env.DB.prepare("INSERT INTO deleted_accounts (id) VALUES ('gone-1')").run();
});

describe("retention", () => {
  it("removes dumps older than 30 days and nothing else", async () => {
    const put = (k: string) => env.BACKUPS!.put(k, "x");
    await Promise.all([
      put(`${BACKUP_PREFIX}2026-10-01.sql.gz`),
      put(`${BACKUP_PREFIX}2026-11-02.sql.gz`),
      put(`${BACKUP_PREFIX}2026-11-20.sql.gz`),
      put(`${BACKUP_PREFIX}2026-10-05.sql.gz.enc`),
      put("elsewhere/2020-01-01.sql.gz"),
    ]);
    const r = await runBackup(env, new Date("2026-12-03T03:17:00.000Z"));
    expect(r.deleted.sort()).toEqual([`${BACKUP_PREFIX}2026-10-01.sql.gz`, `${BACKUP_PREFIX}2026-10-05.sql.gz.enc`, `${BACKUP_PREFIX}2026-11-02.sql.gz`]);
    const keys = (await env.BACKUPS!.list()).objects.map((o) => o.key).sort();
    expect(keys).toEqual([
      `${BACKUP_PREFIX}2026-11-20.sql.gz`,
      `${BACKUP_PREFIX}2026-12-03.sql.gz.enc`,
      "elsewhere/2020-01-01.sql.gz",
    ]);
  });
});

describe("encryption", () => {
  it("refuses to write a backup without BACKUP_ENCRYPTION_KEY", async () => {
    await expect(runBackup({ ...env, BACKUP_ENCRYPTION_KEY: undefined }, new Date("2026-12-05T03:17:00.000Z"))).rejects.toThrow(
      /BACKUP_ENCRYPTION_KEY/,
    );
    expect(await env.BACKUPS!.get(`${BACKUP_PREFIX}2026-12-05.sql.gz.enc`)).toBeNull();
  });

  it("refuses a key shorter than 32 characters before reading the database", async () => {
    await expect(runBackup({ ...env, BACKUP_ENCRYPTION_KEY: "short" }, new Date("2026-12-07T03:17:00.000Z"))).rejects.toThrow(/32/);
  });

  it("a changed header fails like a changed body", async () => {
    const r = await runBackup(env, new Date("2026-12-08T03:17:00.000Z"));
    const file = new Uint8Array(await (await env.BACKUPS!.get(r.key))!.arrayBuffer());
    const tampered = file.slice();
    tampered[10] ^= 1; // inside the IV, part of the authenticated header
    await expect(decryptBackup(env.BACKUP_ENCRYPTION_KEY!, tampered)).rejects.toThrow(/damaged/);
  });

  it("a backup opens only with its own key, and not after a change", async () => {
    const r = await runBackup(env, new Date("2026-12-06T03:17:00.000Z"));
    const file = new Uint8Array(await (await env.BACKUPS!.get(r.key))!.arrayBuffer());
    await expect(decryptBackup("another-backup-key-of-32-characters!!", file)).rejects.toThrow(/different/);
    const tampered = file.slice();
    tampered[tampered.length - 1] ^= 1;
    await expect(decryptBackup(env.BACKUP_ENCRYPTION_KEY!, tampered)).rejects.toThrow(/damaged/);
  });
});

describe("scheduled handler", () => {
  it("fails loudly when the bucket is not bound", async () => {
    const worker = (await import("../worker/index.ts")).default;
    const controller = { cron: "17 3 * * *", scheduledTime: Date.now(), noRetry() {} } as ScheduledController;
    const ctx = createExecutionContext();
    await expect(worker.scheduled!(controller, { ...env, BACKUPS: undefined }, ctx)).rejects.toThrow(/BACKUPS/);
    await waitOnExecutionContext(ctx);
  });
});

describe("restore", () => {
  it("restores an empty database to exactly the same rows", async () => {
    const before = await dumpRows();
    const indexesBefore = await indexes();
    const r = await runBackup(env, new Date("2026-12-04T03:17:00.000Z"));
    expect(r.key).toBe(`${BACKUP_PREFIX}2026-12-04.sql.gz.enc`);
    expect(r.rows).toBeGreaterThan(20);

    const obj = await env.BACKUPS!.get(r.key);
    expect(obj?.customMetadata?.rows).toBe(String(r.rows));
    const file = new Uint8Array(await obj!.arrayBuffer());
    // Encrypted at rest: no gzip header, no readable SQL.
    expect([file[0], file[1]]).not.toEqual([0x1f, 0x8b]);
    expect(new TextDecoder().decode(file)).not.toContain("CREATE TABLE");
    const sql = await gunzip(await decryptBackup(env.BACKUP_ENCRYPTION_KEY!, file));

    // Wipe: drop every table, children first.
    for (let pass = 0; pass < 5 && (await tables()).length; pass++) {
      for (const t of await tables()) {
        await env.DB.prepare(`DROP TABLE "${t}"`).run().catch(() => undefined);
      }
    }
    expect(await tables()).toEqual([]);

    // Restore the way D1 imports: one statement at a time, foreign keys on.
    for (const stmt of splitSql(sql)) await env.DB.prepare(stmt).run();

    expect(await dumpRows()).toEqual(before);
    expect(await indexes()).toEqual(indexesBefore);
    const { results } = await env.DB.prepare("PRAGMA foreign_key_check").all();
    expect(results).toEqual([]);
  });
});

describe("task totals and board task counts in a dump that is not one snapshot", () => {
  it("are recomputed from the restored rows", async () => {
    // A total read before a late entry: simulate it by making the stored totals wrong.
    await env.DB.prepare("UPDATE tasks SET tracked_seconds = tracked_seconds + 777, pomodoro_total = pomodoro_total + 3").run();
    await env.DB.prepare("UPDATE boards SET task_count = task_count + 5").run();
    const r = await runBackup(env, new Date("2026-12-04T05:00:00.000Z"));
    const sql = await gunzip(await decryptBackup(env.BACKUP_ENCRYPTION_KEY!, new Uint8Array(await (await env.BACKUPS!.get(r.key))!.arrayBuffer())));
    for (let pass = 0; pass < 5 && (await tables()).length; pass++) {
      for (const t of await tables()) await env.DB.prepare(`DROP TABLE "${t}"`).run().catch(() => undefined);
    }
    for (const stmt of splitSql(sql)) await env.DB.prepare(stmt).run();
    const drift = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM tasks t
        WHERE t.tracked_seconds <> COALESCE((SELECT SUM(duration_seconds) FROM time_entries te WHERE te.task_id = t.id AND te.ended_at IS NOT NULL), 0)
           OR t.pomodoro_total <> (SELECT COUNT(*) FROM pomodoro_done pd WHERE pd.task_id = t.id)`,
    ).first<{ n: number }>();
    expect(drift!.n).toBe(0);
    const boardDrift = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM boards b
        WHERE b.task_count <> (SELECT COUNT(*) FROM tasks t JOIN columns c ON c.id = t.column_id WHERE c.board_id = b.id)`,
    ).first<{ n: number }>();
    expect(boardDrift!.n).toBe(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM tasks").first<{ n: number }>()).toMatchObject({ n: expect.any(Number) });
  });
});

describe("a dump taken while the app is being written to", () => {
  it("still restores, skipping rows whose parent was written after its table was read", async () => {
    // Simulate it: drop the boards rows from a real dump, so columns and tasks
    // point to boards that are not in the file.
    const r = await runBackup(env, new Date("2026-12-05T03:17:00.000Z"));
    const sql = await gunzip(await decryptBackup(env.BACKUP_ENCRYPTION_KEY!, new Uint8Array(await (await env.BACKUPS!.get(r.key))!.arrayBuffer())));
    const torn = splitSql(sql).filter((s) => !/^INSERT INTO "boards"/.test(s));
    const tablesBefore = await tables();

    // Runs last in this file: it wipes the database and restores the torn dump.
    const counts = async () =>
      env.DB.prepare(
        "SELECT (SELECT COUNT(*) FROM boards) b, (SELECT COUNT(*) FROM columns) c, (SELECT COUNT(*) FROM tasks) t, (SELECT COUNT(*) FROM users) u",
      ).first<{ b: number; c: number; t: number; u: number }>();
    const before = await counts();
    for (let pass = 0; pass < 5 && (await tables()).length; pass++) {
      for (const t of await tables()) await env.DB.prepare(`DROP TABLE "${t}"`).run().catch(() => undefined);
    }
    for (const stmt of torn) await env.DB.prepare(stmt).run(); // must not throw

    expect(await tables()).toEqual(tablesBefore);
    const after = await counts();
    expect(after).toEqual({ b: 0, c: 0, t: 0, u: before!.u });
    const { results } = await env.DB.prepare("PRAGMA foreign_key_check").all();
    expect(results).toEqual([]);
  });
});
