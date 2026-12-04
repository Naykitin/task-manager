// Data kept only as long as needed: the AI activity log (90 days), and a member's own
// voice notes reach their data export (right of access) while staying with the account.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { AUDIT_RETENTION_DAYS } from "../worker/mcp/server.ts";
import { addMember, callTool, createApiKey, ok, seedAccount, seedAnthropicKey } from "./helpers.ts";

describe("AI activity log", () => {
  it(`drops a login's entries older than ${AUDIT_RETENTION_DAYS} days on the next call`, async () => {
    const A = await seedAccount("retention-audit");
    const old = new Date(Date.now() - (AUDIT_RETENTION_DAYS + 1) * 86_400_000).toISOString();
    const recent = new Date(Date.now() - 10 * 86_400_000).toISOString();
    for (const [id, at] of [["old-entry", old], ["recent-entry", recent]]) {
      await env.DB.prepare("INSERT INTO mcp_audit_log (id, user_id, source, credential, tool, ok, created_at) VALUES (?, ?, 'api_key', 'k', 'list_boards', 1, ?)")
        .bind(id, A.owner.id, at)
        .run();
    }
    const key = await createApiKey(A.owner);
    await callTool(key, "list_boards", {});
    await new Promise((r) => setTimeout(r, 100)); // the log write runs after the reply
    const ids = (await env.DB.prepare("SELECT id FROM mcp_audit_log WHERE user_id = ?").bind(A.owner.id).all<{ id: string }>()).results.map((r) => r.id);
    expect(ids).not.toContain("old-entry");
    expect(ids).toContain("recent-entry");
    expect(ids.length).toBe(2); // recent + the new call
  });
});

describe("a member's export", () => {
  it("includes the voice notes they dictated", async () => {
    const A = await seedAccount("retention-voice");
    const member = await addMember(A.owner, "retention-member@example.test", "member");
    await seedAnthropicKey(A.owner.id);
    await ok("/api/settings", { method: "PATCH", as: A.owner, body: { voice_enabled: true } });
    await ok("/api/voice-notes", { method: "POST", as: member, body: { transcript: "Member dictated this" } });
    const exported = await ok("/api/account/export", { as: member });
    const notes = (exported.data ?? exported).voice_notes as { transcript: string }[];
    expect(notes.map((n) => n.transcript)).toEqual(["Member dictated this"]);
  });
});
