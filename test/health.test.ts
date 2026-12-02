import { describe, expect, it } from "vitest";
import { api } from "./helpers.ts";

describe("GET /api/health", () => {
  it("answers without a session and reports the database", async () => {
    const r = await api("/api/health");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, db: "ok" });
    expect(r.headers.get("cache-control")).toBe("no-store");
  });

  it("carries the security headers", async () => {
    const r = await api("/api/health");
    expect(r.headers.get("strict-transport-security")).toMatch(/max-age=/);
    expect(r.headers.get("content-security-policy")).toMatch(/default-src 'none'/);
  });
});
