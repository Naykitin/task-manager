import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const BASE = "https://naykit.test";

describe("smoke", () => {
  it("registers an account and returns a session cookie", async () => {
    const res = await exports.default.fetch(
      new Request(`${BASE}/api/auth/register`, {
        method: "POST",
        headers: { "content-type": "application/json", Origin: BASE, "cf-connecting-ip": "10.0.0.1" },
        body: JSON.stringify({ email: "smoke@example.test", password: "correct horse battery", terms_version: "test-terms-1" }),
      }),
    );
    expect(res.status).toBe(201);
    expect(res.headers.get("set-cookie")).toMatch(/HttpOnly/i);
  });

  it("refuses a cross-site write", async () => {
    const res = await exports.default.fetch(
      new Request(`${BASE}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json", Origin: "https://evil.example" },
        body: "{}",
      }),
    );
    expect(res.status).toBe(403);
  });
});
