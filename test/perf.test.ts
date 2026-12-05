// Performance fixes (audit 2026-12-05) that change observable behaviour.
import { describe, expect, it } from "vitest";
import { api, callTool, createApiKey, mcp, seedAccount } from "./helpers.ts";

describe("API responses", () => {
  it("are not stored in browser or proxy caches unless a handler says otherwise", async () => {
    const A = await seedAccount("perf-nostore");
    for (const path of ["/api/boards", `/api/boards/${A.boardId}`, "/api/auth/me"]) {
      const r = await api(path, { as: A.owner });
      expect(r.status).toBe(200);
      expect(r.headers.get("cache-control")).toBe("no-store");
    }
    // An error answer too.
    expect((await api("/api/boards")).headers.get("cache-control")).toBe("no-store");
  });
});

describe("MCP results", () => {
  it("are compact JSON (indentation cost ~60% more bytes and tokens)", async () => {
    const A = await seedAccount("perf-mcp-compact");
    const key = await createApiKey(A.owner);
    const r = await callTool(key, "get_board", { board_id: A.boardId });
    expect(r.isError).toBeFalsy();
    const raw = await mcp(key, "tools/call", { name: "get_board", arguments: { board_id: A.boardId } });
    const text = raw.result.content[0].text as string;
    expect(text).not.toMatch(/\n\s+"/);
    expect(JSON.parse(text).board ?? JSON.parse(text)).toBeTruthy();
  });
});
