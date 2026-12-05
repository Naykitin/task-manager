// Races: the same request twice at once (double click, retry, two tabs, an agent and a
// person). Each check must hold in the database, not only in code that reads first and
// writes later; a refused duplicate answers a clean 4xx, never 500.
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { api, BASE, ok, PASSWORD, register, seedAccount, TERMS } from "./helpers.ts";

const statuses = (rs: { status: number }[]) => rs.map((r) => r.status).sort();

describe("duplicates created at the same moment", () => {
  it("two registrations with one email: one account, the other 409", async () => {
    const email = "race-register@example.test";
    const body = { email, password: PASSWORD, terms_version: TERMS };
    const rs = await Promise.all([
      api("/api/auth/register", { method: "POST", body }),
      api("/api/auth/register", { method: "POST", body }),
    ]);
    expect(statuses(rs)).toEqual([201, 409]);
    const n = await env.DB.prepare("SELECT COUNT(*) n FROM users WHERE email = ?").bind(email).first<{ n: number }>();
    expect(n?.n).toBe(1);
    // The loser left no starter board behind.
    const orphans = await env.DB.prepare(
      "SELECT COUNT(*) n FROM boards WHERE user_id NOT IN (SELECT id FROM users)",
    ).first<{ n: number }>();
    expect(orphans?.n).toBe(0);
  });

  it("two invitations of one email: one login, the other 409", async () => {
    const owner = await register("race-invite-owner@example.test");
    const body = { email: "race-invitee@example.test", password: PASSWORD, role: "member" };
    const rs = await Promise.all([
      api("/api/account/members", { method: "POST", as: owner, body }),
      api("/api/account/members", { method: "POST", as: owner, body }),
    ]);
    expect(statuses(rs)).toEqual([201, 409]);
  });

  it("two clients with one name: one client, the other 409", async () => {
    const owner = await register("race-client-owner@example.test");
    const body = { name: "Acme race", currency: "EUR" };
    const rs = await Promise.all([
      api("/api/clients", { method: "POST", as: owner, body }),
      api("/api/clients", { method: "POST", as: owner, body: { ...body, name: "ACME RACE" } }),
    ]);
    expect(statuses(rs)).toEqual([201, 409]);
    const n = await env.DB.prepare("SELECT COUNT(*) n FROM clients WHERE user_id = ? AND lower(name) = 'acme race'")
      .bind(owner.id)
      .first<{ n: number }>();
    expect(n?.n).toBe(1);
  });
});

describe("Free limits under parallel requests", () => {
  it("parallel board creations stay within the limit", async () => {
    const owner = await register("race-free-boards@example.test", { plan: "free" });
    const rs = await Promise.all(
      [1, 2, 3, 4].map((i) => api("/api/boards", { method: "POST", as: owner, body: { name: `Race board ${i}` } })),
    );
    for (const r of rs) expect([201, 403]).toContain(r.status);
    const n = await env.DB.prepare("SELECT COUNT(*) n FROM boards WHERE user_id = ?").bind(owner.id).first<{ n: number }>();
    expect(n?.n).toBeLessThanOrEqual(1);
  });

  it("parallel client creations stay within the limit", async () => {
    const owner = await register("race-free-clients@example.test", { plan: "free" });
    const rs = await Promise.all(
      [1, 2, 3, 4].map((i) => api("/api/clients", { method: "POST", as: owner, body: { name: `Race client ${i}` } })),
    );
    for (const r of rs) expect([201, 403]).toContain(r.status);
    const n = await env.DB.prepare("SELECT COUNT(*) n FROM clients WHERE user_id = ?").bind(owner.id).first<{ n: number }>();
    expect(n?.n).toBe(1);
  });
});

describe("moving cards at the same moment", () => {
  it("no card is lost or duplicated, and each column's order is consistent afterwards", async () => {
    const A = await seedAccount("race-moves");
    const col2 = (await ok("/api/columns", { method: "POST", as: A.owner, body: { board_id: A.boardId, name: "Race target" } })).column.id;
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) {
      ids.push((await ok("/api/tasks", { method: "POST", as: A.owner, body: { column_id: A.columnId, title: `Race card ${i}` } })).task.id);
    }
    await Promise.all(
      ids.map((id, i) =>
        api(`/api/tasks/${id}/move`, { method: "PATCH", as: A.owner, body: { column_id: i % 2 ? col2 : A.columnId, position: 0 } }),
      ),
    );
    const rows = (
      await env.DB.prepare(`SELECT id, column_id, position FROM tasks WHERE id IN (${ids.map(() => "?").join(",")})`)
        .bind(...ids)
        .all<{ id: string; column_id: string; position: number }>()
    ).results;
    expect(rows).toHaveLength(6);
    expect(rows.filter((r) => r.column_id === col2)).toHaveLength(3);
    // Positions are sparse since the move rewrite: a race may leave two cards on the same
    // position (order then falls back to created_at, and the next insert between them
    // renumbers the column). What must hold: the board shows each card once, and a later
    // move puts the card exactly where it was asked.
    await ok(`/api/tasks/${ids[1]}/move`, { method: "PATCH", as: A.owner, body: { column_id: col2, position: 1 } });
    const board = (await ok(`/api/boards/${A.boardId}`, { as: A.owner })).board;
    const shown = board.columns.find((c: { id: string }) => c.id === col2).tasks.map((t: { id: string }) => t.id) as string[];
    expect(new Set(shown).size).toBe(3);
    expect(shown[1]).toBe(ids[1]);
  });
});

describe("OAuth refresh token used twice at once", () => {
  const b64u = (buf: ArrayBuffer | Uint8Array) =>
    btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const form = (path: string, body: Record<string, string>, cookie?: string) => {
    const headers: Record<string, string> = {
      Origin: BASE,
      "content-type": "application/x-www-form-urlencoded",
      "cf-connecting-ip": `10.79.0.${Math.floor(Math.random() * 250) + 1}`,
    };
    if (cookie) headers.cookie = cookie;
    return exports.default.fetch(new Request(`${BASE}${path}`, { method: "POST", headers, body: new URLSearchParams(body), redirect: "manual" }));
  };

  it("exactly one refresh succeeds", async () => {
    const me = await register("race-oauth@example.test");
    const redirect = "https://agent.example/cb";
    const reg = await api("/oauth/register", { method: "POST", body: { client_name: "Race agent", redirect_uris: [redirect] } });
    const clientId = reg.body.client_id as string;
    const verifier = b64u(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = b64u(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    const q = new URLSearchParams({ client_id: clientId, redirect_uri: redirect, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state: "s" });
    const page = await api(`/oauth/authorize?${q}`, { as: me });
    const reqToken = /name="req" value="([^"]+)"/.exec(page.text)![1];
    const approved = await form("/oauth/authorize", { req: reqToken, decision: "approve", scope: "read" }, me.cookie);
    const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
    const tok = await form("/oauth/token", { grant_type: "authorization_code", code, redirect_uri: redirect, client_id: clientId, code_verifier: verifier });
    const { refresh_token } = (await tok.json()) as { refresh_token: string };

    const rs = await Promise.all(
      [1, 2, 3].map(() => form("/oauth/token", { grant_type: "refresh_token", refresh_token, client_id: clientId })),
    );
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
    for (const r of rs) expect([200, 400]).toContain(r.status);
  });
});

describe("renaming a client to a taken name", () => {
  it("the name rule holds inside the UPDATE itself (not only in the check before it)", async () => {
    const { casUpdate } = await import("../worker/lib/editConflict.ts");
    const owner = await register("race-rename@example.test");
    const a = (await ok("/api/clients", { method: "POST", as: owner, body: { name: "Rename A" } })).client.id;
    await ok("/api/clients", { method: "POST", as: owner, body: { name: "Rename B" } });
    // What a request that passed the check just before the other rename landed would run.
    const r = await casUpdate(env as never, {
      table: "clients",
      id: a,
      writes: [
        {
          field: "name",
          cols: ["name"],
          values: ["rename b"],
          guard: {
            sql: "NOT EXISTS (SELECT 1 FROM clients d WHERE d.user_id = ? AND lower(d.name) = lower(?) AND d.id <> ?)",
            binds: [owner.id, "rename b", a],
          },
        },
      ],
    });
    expect(r).toMatchObject({ ok: false, guard: "name" });
    const n = await env.DB.prepare("SELECT COUNT(*) n FROM clients WHERE user_id = ? AND lower(name) = 'rename b'")
      .bind(owner.id)
      .first<{ n: number }>();
    expect(n?.n).toBe(1);
  });

  it("over the API it answers 409", async () => {
    const owner = await register("race-rename-api@example.test");
    const a = (await ok("/api/clients", { method: "POST", as: owner, body: { name: "Api A" } })).client.id;
    await ok("/api/clients", { method: "POST", as: owner, body: { name: "Api B" } });
    const r = await api(`/api/clients/${a}`, { method: "PATCH", as: owner, body: { name: "API B" } });
    expect(r.status).toBe(409);
  });
});

describe("applying one voice note twice", () => {
  it("creates its tasks once; the second apply answers 409", async () => {
    const A = await seedAccount("race-voice-apply");
    const body = { new_tasks: [{ title: "Voice race task", column_id: A.columnId }] };
    const rs = await Promise.all([
      api(`/api/voice-notes/${A.voiceNoteId}/apply`, { method: "POST", as: A.owner, body }),
      api(`/api/voice-notes/${A.voiceNoteId}/apply`, { method: "POST", as: A.owner, body }),
    ]);
    expect(statuses(rs)).toEqual([200, 409]);
    const again = await api(`/api/voice-notes/${A.voiceNoteId}/apply`, { method: "POST", as: A.owner, body });
    expect(again.status).toBe(409);
    const n = await env.DB.prepare("SELECT COUNT(*) n FROM tasks WHERE title = 'Voice race task'").first<{ n: number }>();
    expect(n?.n).toBe(1);
  });

  it("a refused apply gives the note back to the inbox", async () => {
    const A = await seedAccount("race-voice-refused");
    // A link to a task that does not exist is refused before anything is written.
    const r = await api(`/api/voice-notes/${A.voiceNoteId}/apply`, {
      method: "POST",
      as: A.owner,
      body: { new_tasks: [{ title: "x", column_id: "no-such-column" }] },
    });
    expect(r.status).toBeGreaterThanOrEqual(400);
    const note = await env.DB.prepare("SELECT status FROM voice_notes WHERE id = ?").bind(A.voiceNoteId).first<{ status: string }>();
    expect(note?.status).toBe("pending");
  });
});

describe("editing a running entry while it is stopped", () => {
  it("does not restart the timer", async () => {
    const A = await seedAccount("race-entry-edit");
    const started = await ok(`/api/tasks/${A.taskId}/timer/start`, { method: "POST", as: A.owner });
    const entryId = started.entry.id as string;
    const earlier = new Date(Date.now() - 600_000).toISOString();
    await Promise.all([
      api(`/api/time-entries/${entryId}`, { method: "PATCH", as: A.owner, body: { started_at: earlier } }),
      api(`/api/tasks/${A.taskId}/timer/stop`, { method: "POST", as: A.owner }),
    ]);
    const row = await env.DB.prepare("SELECT ended_at FROM time_entries WHERE id = ?").bind(entryId).first<{ ended_at: string | null }>();
    expect(row?.ended_at).not.toBeNull();
  });
});

describe("a voice note gets one decision", () => {
  it("discarding an applied note answers 409 and keeps it reviewed", async () => {
    const A = await seedAccount("race-voice-discard");
    await ok(`/api/voice-notes/${A.voiceNoteId}/apply`, { method: "POST", as: A.owner, body: { new_tasks: [{ title: "Decided", column_id: A.columnId }] } });
    const r = await api(`/api/voice-notes/${A.voiceNoteId}/discard`, { method: "POST", as: A.owner });
    expect(r.status).toBe(409);
    const note = await env.DB.prepare("SELECT status FROM voice_notes WHERE id = ?").bind(A.voiceNoteId).first<{ status: string }>();
    expect(note?.status).toBe("reviewed");
  });
});
