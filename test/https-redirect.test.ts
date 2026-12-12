import { describe, expect, it } from "vitest";
import { SELF } from "cloudflare:test";

describe("plain HTTP", () => {
  it("GET goes to HTTPS with 301, path and query kept", async () => {
    const get = await SELF.fetch("http://naykit.test/api/health?x=1", { redirect: "manual" });
    expect(get.status).toBe(301);
    expect(get.headers.get("location")).toBe("https://naykit.test/api/health?x=1");
  });

  it("writes to the API or MCP over http are refused, not redirected", async () => {
    for (const path of ["/api/auth/login", "/mcp", "/oauth/token"]) {
      const res = await SELF.fetch(`http://naykit.test${path}`, { method: "POST", redirect: "manual" });
      expect(res.status).toBe(403);
      expect(res.headers.get("location")).toBeNull();
    }
  });

  it("localhost stays on http (local dev)", async () => {
    const res = await SELF.fetch("http://localhost/api/health", { redirect: "manual" });
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
  });
});
