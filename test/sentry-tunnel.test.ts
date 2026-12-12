// The browser error tunnel (worker/routes/monitoring.ts): only this build's DSN, only
// same-origin POSTs, a size cap, a per-IP limit, events rebuilt without user, device,
// headers or IP, and forwarding only to the DSN's own EU ingest host. Outbound fetch is
// mocked: every call is captured, nothing reaches Sentry.
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { errorTunnel, parseDsn, TUNNEL_MAX_BYTES, TUNNEL_PATH } from "../worker/routes/monitoring.ts";
import { BASE } from "./helpers.ts";

// Same value as vitest.config.ts __BROWSER_SENTRY_DSN__.
const DSN = "https://0123456789abcdef0123456789abcdef@o1.ingest.de.sentry.io/42";
const INGEST = "https://o1.ingest.de.sentry.io/api/42/envelope/";
const VISITOR_IP = "203.0.113.77";

interface Sent {
  url: string;
  headers: Headers;
  body: string;
}
let sent: Sent[] = [];

beforeAll(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input as RequestInfo, init);
    sent.push({ url: req.url, headers: req.headers, body: new TextDecoder().decode(await req.arrayBuffer()) });
    return new Response("{}", { status: 200 });
  });
});

afterAll(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  sent = [];
});

let ipSeq = 0;
function post(
  body: string,
  opts: { origin?: string | null; ip?: string; method?: string; headers?: Record<string, string> } = {},
): Promise<Response> {
  ipSeq += 1;
  const headers: Record<string, string> = {
    "content-type": "application/x-sentry-envelope",
    "cf-connecting-ip": opts.ip ?? `198.51.${(ipSeq >> 8) & 255}.${ipSeq & 255}`,
    "x-forwarded-for": VISITOR_IP,
    "user-agent": "Mozilla/5.0 (Windows NT 10.0) TestBrowser/1.0",
    cookie: "__Host-tm_session=visitor-session-token",
    ...opts.headers,
  };
  if (opts.origin !== null) headers.Origin = opts.origin ?? BASE;
  const method = opts.method ?? "POST";
  return exports.default.fetch(
    new Request(`${BASE}${TUNNEL_PATH}`, { method, headers, body: method === "GET" || method === "HEAD" ? undefined : body }),
  );
}

/** What the browser SDK sends, with everything we must never forward. */
function browserEvent(): Record<string, unknown> {
  return {
    event_id: "a".repeat(32),
    timestamp: 1765500000.123,
    platform: "javascript",
    level: "error",
    release: "task-manager@1.15.1",
    environment: "production",
    exception: {
      values: [
        {
          type: "TypeError",
          value: "x is undefined",
          mechanism: { type: "onerror", handled: false, data: { secret: "task title" } },
          stacktrace: {
            frames: [
              { filename: "https://naykit.test/assets/index-abc.js?v=1", function: "boom", lineno: 1, colno: 99, in_app: true, vars: { password: "hunter2" } },
            ],
          },
        },
      ],
    },
    breadcrumbs: [
      { category: "fetch", type: "http", timestamp: 1765499999, data: { url: "/api/tasks/search?q=secret", method: "POST", status_code: 500, body: "x" } },
      { category: "ui.click", message: "button[aria-label='Secret task']" },
      { category: "console", message: "user@example.test" },
    ],
    request: { url: "https://naykit.test/board/1?q=secret#frag", headers: { "User-Agent": "Mozilla/5.0", Referer: "https://naykit.test/x" } },
    user: { id: "u1", email: "user@example.test", ip_address: "{{auto}}" },
    extra: { task: { title: "Secret task" } },
    contexts: {
      trace: { trace_id: "b".repeat(32), span_id: "c".repeat(16) },
      device: { model: "iPhone", screen_resolution: "1170x2532" },
      os: { name: "iOS", version: "18.1" },
      browser: { name: "Safari", version: "18.1" },
      culture: { locale: "es-ES", timezone: "Europe/Madrid" },
      app: { app_memory: 1234 },
    },
    tags: { where: "client" },
    server_name: "laptop-of-ann",
    modules: { react: "18.3.1" },
    sdk: { name: "sentry.javascript.react", version: "11.23.0", integrations: ["GlobalHandlers"], settings: { infer_ip: "auto" } },
  };
}

function envelope(opts: { dsn?: string; items?: [Record<string, unknown>, unknown][] } = {}): string {
  const header = { event_id: "a".repeat(32), sent_at: new Date().toISOString(), dsn: opts.dsn ?? DSN, sdk: { name: "sentry.javascript.react", version: "11.23.0" }, trace: { public_key: "k", trace_id: "b".repeat(32) } };
  const items = opts.items ?? [[{ type: "event" }, browserEvent()]];
  return [JSON.stringify(header), ...items.flatMap(([h, p]) => [JSON.stringify(h), typeof p === "string" ? p : JSON.stringify(p)])].join("\n") + "\n";
}

async function forwarded(): Promise<Sent> {
  await vi.waitFor(() => expect(sent.length).toBe(1));
  return sent[0];
}

/** Lets any waitUntil work finish, then checks nothing was sent. */
async function nothingForwarded(): Promise<void> {
  await new Promise((r) => setTimeout(r, 50));
  expect(sent).toEqual([]);
}

describe("error tunnel: accepted reports", () => {
  it("answers 204 and forwards one envelope to the DSN's EU ingest host only", async () => {
    const res = await post(envelope());
    expect(res.status).toBe(204);
    const out = await forwarded();
    expect(out.url).toBe(INGEST);
    expect(new URL(out.url).host).toBe(new URL(DSN).host);
  });

  it("forwards no visitor IP, user agent, cookie or other header of the visitor", async () => {
    await post(envelope(), { ip: VISITOR_IP });
    const out = await forwarded();
    const names = [...out.headers.keys()];
    expect(names).toEqual(["content-type"]);
    expect(out.headers.get("content-type")).toBe("application/x-sentry-envelope");
    expect(out.body).not.toContain(VISITOR_IP);
    expect(out.body).not.toContain("TestBrowser");
    expect(out.body).not.toContain("visitor-session-token");
  });

  it("strips user, contexts (but the trace ids), headers, extra, query strings and SDK settings", async () => {
    await post(envelope());
    const out = await forwarded();
    const lines = out.body.trim().split("\n");
    expect(lines).toHaveLength(3);
    const header = JSON.parse(lines[0]);
    expect(header).toEqual({ dsn: DSN, sent_at: expect.any(String), event_id: "a".repeat(32), sdk: { name: "sentry.javascript.react", version: "11.23.0", settings: { infer_ip: "never" } } });
    expect(JSON.parse(lines[1])).toEqual({ type: "event" });
    const ev = JSON.parse(lines[2]);
    expect(ev.user).toBeUndefined();
    expect(ev.extra).toBeUndefined();
    expect(ev.server_name).toBeUndefined();
    expect(ev.modules).toBeUndefined();
    expect(ev.contexts).toEqual({ trace: { trace_id: "b".repeat(32), span_id: "c".repeat(16) } });
    expect(ev.request).toEqual({ url: "https://naykit.test/board/1" });
    expect(ev.sdk).toEqual({ name: "sentry.javascript.react", version: "11.23.0", settings: { infer_ip: "never" } });
    // What is needed to debug stays.
    expect(ev.release).toBe("task-manager@1.15.1");
    expect(ev.environment).toBe("production");
    expect(ev.exception.values[0]).toEqual({
      type: "TypeError",
      value: "x is undefined",
      mechanism: { type: "onerror", handled: false },
      stacktrace: { frames: [{ filename: "https://naykit.test/assets/index-abc.js", function: "boom", lineno: 1, colno: 99, in_app: true }] },
    });
    expect(ev.breadcrumbs).toEqual([{ category: "fetch", type: "http", timestamp: 1765499999, data: { url: "/api/tasks/search", method: "POST", status_code: 500 } }]);
    for (const secret of ["user@example.test", "Secret task", "hunter2", "iPhone", "Safari", "iOS", "Madrid", "es-ES", "laptop-of-ann", "Mozilla", "q=secret", "frag", "{{auto}}"]) {
      expect(out.body).not.toContain(secret);
    }
  });

  it("drops every item that is not an event (sessions, client reports, attachments)", async () => {
    const items: [Record<string, unknown>, unknown][] = [
      [{ type: "session" }, { sid: "s", attrs: { user_agent: "Mozilla/5.0" } }],
      [{ type: "client_report" }, { discarded_events: [] }],
      [{ type: "event" }, browserEvent()],
    ];
    expect((await post(envelope({ items }))).status).toBe(204);
    const out = await forwarded();
    expect(out.body).not.toContain("session");
    expect(out.body).not.toContain("client_report");
    expect(out.body.trim().split("\n")).toHaveLength(3);
  });

  it("forwards only the first event of an envelope (one request, one event of quota)", async () => {
    const items: [Record<string, unknown>, unknown][] = Array.from({ length: 5 }, () => [{ type: "event" }, browserEvent()]);
    expect((await post(envelope({ items }))).status).toBe(204);
    const out = await forwarded();
    expect(out.body.trim().split("\n")).toHaveLength(3);
  });

  it("answers 204 and forwards nothing when the envelope holds no event", async () => {
    const res = await post(envelope({ items: [[{ type: "session" }, { sid: "s" }]] }));
    expect(res.status).toBe(204);
    await nothingForwarded();
  });
});

describe("error tunnel: refused reports", () => {
  it("refuses a DSN other than this build's", async () => {
    for (const dsn of [
      "https://ffffffffffffffffffffffffffffffff@o1.ingest.de.sentry.io/42", // other key
      "https://0123456789abcdef0123456789abcdef@o1.ingest.de.sentry.io/43", // other project
      "https://0123456789abcdef0123456789abcdef@o2.ingest.de.sentry.io/42", // other org
      "https://0123456789abcdef0123456789abcdef@o1.ingest.us.sentry.io/42", // US region
      "https://0123456789abcdef0123456789abcdef@evil.example/42", // not Sentry: no proxy
      "http://0123456789abcdef0123456789abcdef@o1.ingest.de.sentry.io/42",
    ]) {
      const res = await post(envelope({ dsn }));
      expect(res.status, dsn).toBe(400);
    }
    await nothingForwarded();
  });

  it("refuses a body that is not an envelope", async () => {
    for (const body of ["", "not json", "[]", `${JSON.stringify({ dsn: DSN })}\n{"type":"event"}\nnot json\n`]) {
      expect((await post(body)).status, body).toBe(400);
    }
    await nothingForwarded();
  });

  it("refuses a body over the size cap (declared or streamed)", async () => {
    const big = envelope({ items: [[{ type: "event" }, { ...browserEvent(), message: "x".repeat(TUNNEL_MAX_BYTES) }]] });
    expect((await post(big)).status).toBe(413);
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(big));
        c.close();
      },
    });
    const res = await exports.default.fetch(
      new Request(`${BASE}${TUNNEL_PATH}`, { method: "POST", headers: { Origin: BASE, "cf-connecting-ip": "198.51.200.1" }, body: stream, duplex: "half" } as RequestInit),
    );
    expect(res.status).toBe(413);
    await nothingForwarded();
  });

  it("refuses cross-site posts", async () => {
    expect((await post(envelope(), { origin: "https://evil.example" })).status).toBe(403);
    expect((await post(envelope(), { origin: "null" })).status).toBe(403);
    expect((await post(envelope(), { origin: null, headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    await nothingForwarded();
  });

  it("answers only POST", async () => {
    for (const method of ["GET", "PUT", "DELETE"]) {
      const res = await post(envelope(), { method });
      expect(res.status, method).toBe(405);
    }
    await nothingForwarded();
  });

  it("limits each IP to 10 reports a minute", async () => {
    const ip = "198.51.250.250";
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await post(envelope({ items: [[{ type: "session" }, {}]] }), { ip })).status);
    expect(statuses.slice(0, 10).every((s) => s === 204)).toBe(true);
    expect(statuses.slice(10)).toEqual([429, 429]);
  });

  it("is off (404) when the build has no browser DSN or a DSN outside Sentry's EU region", async () => {
    const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined } as unknown as ExecutionContext;
    for (const configured of ["", "https://0123456789abcdef0123456789abcdef@o1.ingest.us.sentry.io/42"]) {
      const req = new Request(`${BASE}${TUNNEL_PATH}`, { method: "POST", headers: { Origin: BASE }, body: envelope() });
      expect((await errorTunnel(req, env, ctx, configured)).status).toBe(404);
    }
    expect(parseDsn(DSN)).toEqual({ publicKey: "0123456789abcdef0123456789abcdef", host: "o1.ingest.de.sentry.io", projectId: "42" });
  });
});

describe("error tunnel: record ids", () => {
  it("replaces UUIDs in paths with :id", async () => {
    const { stripQuery } = await import("../worker/routes/monitoring.ts");
    expect(stripQuery("https://app.example/api/boards/0b6f1a2c-3d4e-4f50-8a1b-2c3d4e5f6a7b/tasks/AABBCCDD-1122-4334-9556-778899aabbcc?x=1")).toBe(
      "https://app.example/api/boards/:id/tasks/:id",
    );
  });
});
