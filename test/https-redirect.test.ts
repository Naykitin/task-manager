import { describe, expect, it } from "vitest";
import { SELF } from "cloudflare:test";

describe("plain HTTP", () => {
  it("GET goes to HTTPS with 301, other methods with 308, path and query kept", async () => {
    const get = await SELF.fetch("http://naykit.test/api/health?x=1", { redirect: "manual" });
    expect(get.status).toBe(301);
    expect(get.headers.get("location")).toBe("https://naykit.test/api/health?x=1");
    const post = await SELF.fetch("http://naykit.test/api/auth/login", { method: "POST", redirect: "manual" });
    expect(post.status).toBe(308);
  });

  it("localhost stays on http (local dev)", async () => {
    const res = await SELF.fetch("http://localhost/api/health", { redirect: "manual" });
    expect(res.status).not.toBe(301);
  });
});
