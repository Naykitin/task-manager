// Request size caps and clean names from the third audit (2026-12-05).
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { api, BASE, createApiKey, ok, seedAccount } from "./helpers.ts";

const RLO = String.fromCharCode(0x202e); // right-to-left override
const ZWSP = String.fromCharCode(0x200b); // zero-width space

describe("request bodies", () => {
  it("a huge JSON body is refused with 413 before it is parsed", async () => {
    const A = await seedAccount("limits3-body");
    const res = await api("/api/tasks", {
      method: "POST",
      as: A.owner,
      body: { column_id: A.columnId, title: "Fine", padding: "x".repeat(2_000_000) },
    });
    expect(res.status).toBe(413);
  });

  it("also without a Content-Length (a streamed body)", async () => {
    const A = await seedAccount("limits3-stream");
    const chunk = new TextEncoder().encode(" ".repeat(64_000));
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent++ < 40) c.enqueue(chunk);
        else {
          c.enqueue(new TextEncoder().encode(JSON.stringify({ column_id: A.columnId, title: "Streamed" })));
          c.close();
        }
      },
    });
    const res = await exports.default.fetch(
      new Request(`${BASE}/api/tasks`, {
        method: "POST",
        headers: { cookie: A.owner.cookie, Origin: BASE, "content-type": "application/json", "cf-connecting-ip": "10.84.0.1" },
        body: stream,
        // @ts-expect-error workerd needs duplex for a stream body
        duplex: "half",
      }),
    );
    expect(res.status).toBe(413);
  });

  it("client registration (no sign-in needed) takes small bodies only", async () => {
    const res = await api("/oauth/register", {
      method: "POST",
      body: { client_name: "Big", redirect_uris: ["https://agent.example/cb"], junk: "x".repeat(200_000) },
    });
    expect(res.status).toBe(413);
  });

  it("MCP refuses a body over its cap but takes a normal one", async () => {
    const A = await seedAccount("limits3-mcp");
    const key = await createApiKey(A.owner);
    const call = (body: string) =>
      exports.default.fetch(
        new Request(`${BASE}/mcp`, {
          method: "POST",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream", "cf-connecting-ip": "10.84.0.2" },
          body,
        }),
      );
    const big = await call(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { pad: "x".repeat(9_000_000) } }));
    expect(big.status).toBe(413);
    const small = await call(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }));
    expect(small.status).toBe(200);
  });

  it("a normal write still works", async () => {
    const A = await seedAccount("limits3-normal");
    const res = await api("/api/tasks", { method: "POST", as: A.owner, body: { column_id: A.columnId, title: "Normal", description: "é".repeat(20_000) } });
    expect(res.status).toBe(201);
  });
});

describe("names and titles", () => {
  it("lose invisible and direction-changing characters (REST, MCP, import, app names)", async () => {
    const A = await seedAccount("limits3-names");
    const t = await ok("/api/tasks", { method: "POST", as: A.owner, body: { column_id: A.columnId, title: `Pay ${RLO}gnp.exe${ZWSP}` } });
    expect(t.task.title).toBe("Pay gnp.exe");

    const c = await ok("/api/clients", { method: "POST", as: A.owner, body: { name: `Acme${ZWSP}${ZWSP}` } });
    expect(c.client.name).toBe("Acme");

    const board = (await ok(`/api/boards/${A.boardId}`, { as: A.owner })).board;
    const csv = `date,board,task,duration_seconds\n2026-11-20,${board.name},Imported${RLO} task,3600\n`;
    await ok("/api/time-entries/import", { method: "POST", as: A.owner, body: { csv } });
    const imported = await env.DB.prepare("SELECT COUNT(*) n FROM tasks WHERE title = 'Imported task'").first<{ n: number }>();
    expect(imported?.n).toBe(1);

    const reg = await api("/oauth/register", { method: "POST", body: { client_name: `Claude${RLO}evil`, redirect_uris: ["https://agent.example/cb"] } });
    expect(reg.body.client_name).toBe("Claudeevil");
  });

  it("keep emoji sequences, Persian spelling and subdivision flags; line breaks become spaces", async () => {
    const A = await seedAccount("limits3-keep");
    const ZWJ = String.fromCharCode(0x200d);
    const ZWNJ = String.fromCharCode(0x200c);
    const coder = `Dev ${String.fromCodePoint(0x1f469)}${ZWJ}${String.fromCodePoint(0x1f4bb)}`;
    const persian = `می${ZWNJ}روم`;
    const england = String.fromCodePoint(0x1f3f4, 0xe0067, 0xe0062, 0xe0065, 0xe006e, 0xe0067, 0xe007f);
    for (const title of [coder, persian, england]) {
      const t = await ok("/api/tasks", { method: "POST", as: A.owner, body: { column_id: A.columnId, title } });
      expect(t.task.title).toBe(title);
    }
    const t = await ok("/api/tasks", { method: "POST", as: A.owner, body: { column_id: A.columnId, title: "Fix bug\nin\tlogin" } });
    expect(t.task.title).toBe("Fix bug in login");
  });

  it("an import still finds a board named before names were cleaned", async () => {
    const A = await seedAccount("limits3-legacy");
    await env.DB.prepare("UPDATE boards SET name = ? WHERE id = ?").bind(`Legacy${ZWSP} board`, A.boardId).run();
    const before = (await env.DB.prepare("SELECT COUNT(*) n FROM boards WHERE user_id = ?").bind(A.owner.id).first<{ n: number }>())!.n;
    const csv = `date,board,task,duration_seconds\n2026-11-21,Legacy${ZWSP} board,Legacy task,600\n`;
    await ok("/api/time-entries/import", { method: "POST", as: A.owner, body: { csv } });
    const after = (await env.DB.prepare("SELECT COUNT(*) n FROM boards WHERE user_id = ?").bind(A.owner.id).first<{ n: number }>())!.n;
    expect(after).toBe(before);
  });

  it("a title of only invisible characters is refused", async () => {
    const A = await seedAccount("limits3-empty");
    const res = await api("/api/tasks", { method: "POST", as: A.owner, body: { column_id: A.columnId, title: `${ZWSP}${RLO}` } });
    expect(res.status).toBe(400);
  });
});

describe("edit conflicts on names stored before cleaning", () => {
  it("an unchanged legacy name still edits without a conflict (behaviour guard)", async () => {
    const A = await seedAccount("limits3-cas");
    const legacy = `Old${String.fromCharCode(0x200b)} task`;
    await env.DB.prepare("UPDATE tasks SET title = ? WHERE id = ?").bind(legacy, A.taskId).run();
    const stored = await env.DB.prepare("SELECT description FROM tasks WHERE id = ?").bind(A.taskId).first<{ description: string | null }>();
    // The client sends back what it shows (the stored title) as both base and value,
    // with a description change: no conflict.
    const res = await api(`/api/tasks/${A.taskId}`, {
      method: "PATCH",
      as: A.owner,
      body: { title: legacy, description: "New text", base: { title: legacy, description: stored!.description } },
    });
    expect(res.status).toBe(200);
  });
});
