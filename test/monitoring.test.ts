// Error reporting must never carry personal data (worker/lib/monitoring.ts).
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { DATA_COLLECTION, scrubEvent, sentryOptions } from "../worker/lib/monitoring.ts";
import { api } from "./helpers.ts";

describe("sentry options", () => {
  it("are off without a DSN (local, tests, CI)", () => {
    expect(sentryOptions({ ...env, SENTRY_DSN: undefined })).toBeUndefined();
  });

  it("switch off every kind of data collection", () => {
    const o = sentryOptions({ ...env, SENTRY_DSN: "https://key@o1.ingest.de.sentry.io/1", SENTRY_ENVIRONMENT: "staging" })!;
    expect(o.environment).toBe("staging");
    expect(o.release).toBe("task-manager@0.0.0-test");
    expect(o.tracesSampleRate).toBe(0);
    expect(o.tracePropagationTargets).toEqual([]);
    expect(o.dataCollection).toBe(DATA_COLLECTION);
    // Every boolean switch is false, every list empty, nested ones too.
    const on = JSON.stringify(DATA_COLLECTION).match(/true|"allow"|"deny"/g);
    expect(on).toBeNull();
    expect(DATA_COLLECTION.httpBodies).toEqual([]);
    expect(DATA_COLLECTION.frameContextLines).toBe(0);
  });
});

describe("scrubEvent", () => {
  it("keeps the error and route, drops everything personal", () => {
    const event = scrubEvent({
      type: undefined,
      message: "boom",
      user: { id: "u1", email: "person@example.test", ip_address: "203.0.113.9" },
      server_name: "host",
      extra: { __serialized__: { title: "secret task" } },
      contexts: { culture: { timezone: "Europe/Kyiv" }, runtime: { name: "cloudflare" } },
      request: {
        method: "POST",
        url: "https://app.example/api/tasks/search?q=secret+client+name",
        query_string: "q=secret+client+name",
        cookies: { session: "jwt" },
        headers: { authorization: "Bearer key", cookie: "session=jwt" },
        data: { password: "hunter2" },
      },
      breadcrumbs: [
        { category: "console", message: "task: secret" },
        { category: "fetch", data: { url: "https://api.example/x?token=abc", method: "GET", status_code: 500, body: "x" } },
        { category: "query", message: "SELECT", data: { params: ["person@example.test"] } },
      ],
    });
    expect(event.message).toBe("boom");
    expect(event.user).toBeUndefined();
    expect(event.server_name).toBeUndefined();
    expect(event.extra).toBeUndefined();
    expect(event.contexts).toEqual({ runtime: { name: "cloudflare" } });
    expect(event.request).toEqual({ method: "POST", url: "https://app.example/api/tasks/search" });
    expect(event.breadcrumbs).toEqual([
      { category: "fetch", data: { url: "https://api.example/x", method: "GET", status_code: 500 } },
      { category: "query", message: "SELECT", data: undefined },
    ]);
    const text = JSON.stringify(event);
    for (const secret of ["person@example.test", "203.0.113.9", "jwt", "Bearer", "hunter2", "secret", "token=abc", "Europe/Kyiv"]) {
      expect(text).not.toContain(secret);
    }
  });
});

describe("worker with Sentry wrapper", () => {
  it("still serves requests when Sentry is off", async () => {
    const r = await api("/api/health");
    expect(r.status).toBe(200);
  });
});
