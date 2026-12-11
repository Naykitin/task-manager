// The landing's contact form (worker/routes/contact.ts): validation, Turnstile, the
// caps (IP, visitor address, daily kind), Reply-To and header injection, the site host,
// and that nothing but counters is stored and nothing personal is logged.
import { env, exports } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CONTACT_DAILY_LIMIT, capturedEmails, kindDailyLimit, sendEmail } from "../worker/lib/email.ts";
import { requireTurnstile } from "../worker/lib/turnstile.ts";
import { cleanMessage, CONTACT_SUBJECT, DEFAULT_CONTACT_EMAIL } from "../worker/routes/contact.ts";
import { api, BASE } from "./helpers.ts";

const VISITOR = "visitor@example.test";
const NAME = "Ann O'Neil";
const MESSAGE = "Hello! Does the timer work offline? Thanks.";
const HOST = new URL(BASE).hostname;

type Verdict = { success: boolean; hostname?: string; action?: string };
let verdict: Verdict;
let scaleway: { status: number; body: unknown } | null;
let scalewayRequests: Record<string, unknown>[];
const logged: string[] = [];

beforeAll(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://challenges.cloudflare.com/turnstile/v0/siteverify")) return Response.json(verdict);
    if (url.startsWith("https://api.scaleway.com/") && scaleway) {
      scalewayRequests.push(JSON.parse(String(init!.body)));
      return Response.json(scaleway.body, { status: scaleway.status });
    }
    throw new Error(`unexpected outbound fetch in contact tests: ${url}`);
  });
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : String(a))).join(" "));
    });
  }
});

afterAll(() => {
  vi.restoreAllMocks();
});

beforeEach(async () => {
  capturedEmails().length = 0;
  verdict = { success: true, hostname: HOST, action: "contact" };
  scaleway = null;
  scalewayRequests = [];
  await env.DB.batch([env.DB.prepare("DELETE FROM email_send_counts"), env.DB.prepare("DELETE FROM email_recipient_counts")]);
});

/** Runs `fn` with some env values replaced (undefined deletes). */
async function withEnv<T>(values: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const e = env as unknown as Record<string, string | undefined>;
  const saved = Object.fromEntries(Object.keys(values).map((k) => [k, e[k]]));
  const set = (v: Record<string, string | undefined>) => {
    for (const [k, val] of Object.entries(v)) {
      if (val === undefined) delete e[k];
      else e[k] = val;
    }
  };
  set(values);
  try {
    return await fn();
  } finally {
    set(saved);
  }
}

let ipSeq = 0;
/** POST /api/contact like the landing (same origin), from a fresh IP unless one is given. */
async function post(body: unknown, opts: { ip?: string; origin?: string | null; base?: string } = {}) {
  ipSeq += 1;
  const base = opts.base ?? BASE;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "cf-connecting-ip": opts.ip ?? `172.16.${(ipSeq >> 8) & 255}.${ipSeq & 255}`,
  };
  if (opts.origin !== null) headers.Origin = opts.origin ?? base;
  const res = await exports.default.fetch(
    new Request(`${base}/api/contact`, { method: "POST", headers, body: JSON.stringify(body), redirect: "manual" }),
  );
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, body: json, text, headers: res.headers };
}

const valid = (extra: Record<string, unknown> = {}) => ({ email: VISITOR, message: MESSAGE, name: NAME, ...extra });

describe("GET /api/contact/config", () => {
  it("is enabled with email flows and a provider, and gives the Turnstile site key only", async () => {
    expect((await api("/api/contact/config")).body).toEqual({ enabled: true, turnstile_site_key: null });
    await withEnv({ TURNSTILE_SITE_KEY: "0x-site", TURNSTILE_SECRET: "0x-secret-never-sent" }, async () => {
      const r = await api("/api/contact/config");
      expect(r.body).toEqual({ enabled: true, turnstile_site_key: "0x-site" });
      expect(r.text).not.toContain("0x-secret-never-sent");
    });
  });

  it("is disabled without EMAIL_FLOWS, without a provider, or with a bad CONTACT_EMAIL", async () => {
    for (const off of [
      { EMAIL_FLOWS: undefined },
      { EMAIL_PROVIDER: undefined },
      { EMAIL_TEST_CAPTURE: undefined },
      { CONTACT_EMAIL: "Naykit <hello@naykit.com>" },
      { CONTACT_EMAIL: "a@b.com, c@d.com" },
    ]) {
      await withEnv(off, async () => {
        expect((await api("/api/contact/config")).body.enabled, JSON.stringify(off)).toBe(false);
      });
    }
  });
});

describe("POST /api/contact", () => {
  it("sends one plain-text email to our inbox with the visitor as Reply-To", async () => {
    const r = await post(valid());
    expect(r.status, r.text).toBe(200);
    expect(r.body).toEqual({ ok: true });
    expect(r.headers.get("set-cookie")).toBeNull();
    expect(capturedEmails()).toHaveLength(1);
    const m = capturedEmails()[0];
    expect(m.to).toBe(DEFAULT_CONTACT_EMAIL);
    expect(m.subject).toBe(CONTACT_SUBJECT);
    expect(m.subject).not.toContain(VISITOR);
    expect(m.replyTo).toBe(VISITOR);
    expect(m.headers).toBeUndefined();
    expect(m.html).toBeUndefined();
    expect(m.text).toContain(`Name: ${NAME}`);
    expect(m.text).toContain(`Email: ${VISITOR}`);
    expect(m.text).toContain(`Page: ${HOST}`);
    expect(m.text).toContain(MESSAGE);
  });

  it("goes to CONTACT_EMAIL when set; the name is optional", async () => {
    await withEnv({ CONTACT_EMAIL: " team@naykit.test " }, async () => {
      expect((await post({ email: VISITOR, message: MESSAGE })).status).toBe(200);
    });
    const m = capturedEmails()[0];
    expect(m.to).toBe("team@naykit.test");
    expect(m.text).toContain("Name: (not given)");
  });

  it("cleans the message and the name", async () => {
    expect(cleanMessage("  Hi\r\nthere\u0007 friend‮!\tok​  ")).toBe("Hi\nthere friend! ok");
    const r = await post(valid({ message: "Line one\r\nLine two\u0000\u001b[31m red", name: "Ann <b>evil.example</b> \u0007" }));
    expect(r.status, r.text).toBe(200);
    const m = capturedEmails()[0];
    expect(m.text).toContain("Line one\nLine two[31m red");
    expect(m.text).not.toMatch(/[\u0000-\u0009\u000B-\u001F]/);
    expect(m.text).toContain("Name: Ann b evil example b\n");
  });

  it("refuses invalid fields with 400 and sends nothing", async () => {
    const cases: [string, unknown][] = [
      ["no email", { message: MESSAGE }],
      ["blank email", { email: "  ", message: MESSAGE }],
      ["not an email", { email: "visitor", message: MESSAGE }],
      ["email too long", { email: `${"a".repeat(250)}@example.test`, message: MESSAGE }],
      ["email not a string", { email: ["a@b.com"], message: MESSAGE }],
      ["no message", { email: VISITOR }],
      ["message too short", { email: VISITOR, message: "   short   " }],
      ["message short once cleaned", { email: VISITOR, message: "abc\u0000\u0001\u0002\u0003\u0004\u0005\u0006\u0007\u0008" }],
      ["message too long", { email: VISITOR, message: "x".repeat(5001) }],
      ["message not a string", { email: VISITOR, message: 12345678901 }],
      ["name not a string", { email: VISITOR, message: MESSAGE, name: 42 }],
      ["name too long", { email: VISITOR, message: MESSAGE, name: "n".repeat(81) }],
      ["array body", [VISITOR, MESSAGE]],
    ];
    for (const [label, body] of cases) {
      const r = await post(body);
      expect(r.status, label).toBe(400);
      expect(typeof r.body.error, label).toBe("string");
    }
    expect(capturedEmails()).toEqual([]);
    // Exactly at the limits is fine.
    expect((await post({ email: VISITOR, message: "x".repeat(5000), name: "n".repeat(80) })).status).toBe(200);
    expect((await post({ email: VISITOR, message: "0123456789" })).status).toBe(200);
  });

  it("refuses addresses that could inject a header or a second recipient", async () => {
    for (const email of [
      "visitor@example.test\r\nBcc: victim@example.test",
      "visitor@example.test\nBcc: victim@example.test",
      "visitor@example.test,victim@example.test",
      "visitor@example.test;victim@example.test",
      "<visitor@example.test>",
      '"Visitor"@example.test',
      "Visitor <visitor@example.test>",
      "visitor@example.test%0d%0aBcc:victim@example.test",
      "vïsitor@example.test",
      "visitor@exa_mple.test",
    ]) {
      const r = await post(valid({ email }));
      expect(r.status, email).toBe(400);
    }
    expect(capturedEmails()).toEqual([]);
  });

  it("sendEmail itself refuses an unsafe Reply-To (defence in depth)", async () => {
    const msg = { to: "a@naykit.test", subject: CONTACT_SUBJECT, text: "x", replyTo: "v@example.test\r\nBcc: w@example.test" };
    await expect(sendEmail(env, msg, "contact")).rejects.toThrow(/Reply-To/);
    expect(capturedEmails()).toEqual([]);
    const row = await env.DB.prepare("SELECT COUNT(*) n FROM email_send_counts").first<{ n: number }>();
    expect(row!.n).toBe(0);
  });

  it("puts the visitor's address in Scaleway's Reply-To header, instead of EMAIL_REPLY_TO", async () => {
    scaleway = { status: 200, body: { emails: [{ id: "e1", status: "new" }] } };
    const vars = {
      EMAIL_PROVIDER: "scaleway",
      EMAIL_API_KEY: "scw-secret-key-for-tests",
      EMAIL_PROJECT_ID: "11111111-2222-3333-4444-555555555555",
      EMAIL_FROM: "Naykit <no-reply@naykit.test>",
      EMAIL_REPLY_TO: "support@naykit.test",
    };
    await withEnv(vars, async () => {
      expect((await post(valid())).status).toBe(200);
    });
    expect(scalewayRequests).toHaveLength(1);
    const sent = scalewayRequests[0];
    expect(sent.from).toEqual({ email: "no-reply@naykit.test", name: "Naykit" });
    expect(sent.to).toEqual([{ email: DEFAULT_CONTACT_EMAIL }]);
    expect(sent.additional_headers).toEqual([{ key: "Reply-To", value: VISITOR }]);
  });

  it("answers 503 (code contact_unavailable) when the provider fails, and logs no personal data", async () => {
    scaleway = { status: 500, body: { message: "boom" } };
    const vars = {
      EMAIL_PROVIDER: "scaleway",
      EMAIL_API_KEY: "k",
      EMAIL_PROJECT_ID: "p",
      EMAIL_FROM: "Naykit <no-reply@naykit.test>",
    };
    const from = logged.length;
    const r = await withEnv(vars, () => post(valid()));
    expect(r.status).toBe(503);
    expect(r.body.code).toBe("contact_unavailable");
    const lines = logged.slice(from).join("\n");
    expect(lines).toContain("provider answered 500");
    for (const secret of [VISITOR, "Neil", "offline"]) expect(lines).not.toContain(secret);
  });

  it("answers 503 and sends nothing when the email flows or the provider are off", async () => {
    for (const off of [{ EMAIL_FLOWS: undefined }, { EMAIL_FLOWS: "0" }, { EMAIL_PROVIDER: undefined }, { CONTACT_EMAIL: "not an address" }]) {
      const r = await withEnv(off, () => post(valid()));
      expect(r.status, JSON.stringify(off)).toBe(503);
      expect(r.body.code).toBe("contact_unavailable");
      expect(r.body.error).toMatch(/by email/);
    }
    expect(capturedEmails()).toEqual([]);
  });

  it("refuses a cross-site post and answers only POST", async () => {
    const r = await post(valid(), { origin: "https://evil.example" });
    expect(r.status).toBe(403);
    expect((await post(valid(), { origin: "null" })).status).toBe(403);
    expect(capturedEmails()).toEqual([]);
    for (const [method, path] of [
      ["GET", "/api/contact"],
      ["PUT", "/api/contact"],
      ["POST", "/api/contact/config"],
      ["POST", "/api/contact/x"],
    ]) {
      const res = await api(path, { method, body: method === "GET" ? undefined : valid() });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    // A script without Origin (curl) is not CSRF; the other checks still apply.
    expect((await post(valid(), { origin: null })).status).toBe(200);
  });
});

describe("Turnstile", () => {
  const SITE_KEY = "0x-test-site-key";
  beforeEach(() => {
    env.TURNSTILE_SITE_KEY = SITE_KEY;
    env.TURNSTILE_SECRET = "0x-test-secret-not-used-anywhere-else";
  });
  afterEach(() => {
    delete env.TURNSTILE_SITE_KEY;
    delete env.TURNSTILE_SECRET;
  });

  it("needs a token for the contact form when configured", async () => {
    expect((await post(valid())).status).toBe(400);
    verdict = { success: true, hostname: HOST, action: "login" };
    expect((await post(valid({ turnstile_token: "tok" }))).status).toBe(400);
    verdict = { success: false };
    expect((await post(valid({ turnstile_token: "tok" }))).status).toBe(400);
    expect(capturedEmails()).toEqual([]);
    verdict = { success: true, hostname: HOST, action: "contact" };
    expect((await post(valid({ turnstile_token: "tok" }))).status).toBe(200);
    expect(capturedEmails()).toHaveLength(1);
  });

  it("a failed check takes no slot of the visitor's address", async () => {
    for (let i = 0; i < 6; i++) expect((await post(valid())).status).toBe(400);
    const row = await env.DB.prepare("SELECT COUNT(*) n FROM email_recipient_counts").first<{ n: number }>();
    expect(row!.n).toBe(0);
  });

  it("accepts a contact token solved on the site host, but no other form's", async () => {
    const split = { ...env, APP_HOST: "app.naykit.test", SITE_HOST: "naykit.test" };
    const onApp = new Request("https://app.naykit.test/api/contact", { method: "POST" });
    verdict = { success: true, hostname: "naykit.test", action: "contact" };
    await requireTurnstile(split, onApp, "tok", "contact");
    verdict = { success: true, hostname: "naykit.test", action: "login" };
    await expect(requireTurnstile(split, onApp, "tok", "login")).rejects.toMatchObject({ status: 400 });
    verdict = { success: true, hostname: "evil.example", action: "contact" };
    await expect(requireTurnstile(split, onApp, "tok", "contact")).rejects.toMatchObject({ status: 400 });
  });
});

describe("caps", () => {
  it("per IP: AUTH_LIMITER under its own key, with a friendly 429", async () => {
    const ip = "198.51.100.77";
    const statuses: number[] = [];
    let limited: any = null;
    for (let i = 0; i < 15 && !limited; i++) {
      const r = await post({ email: "bad" }, { ip });
      statuses.push(r.status);
      if (r.status === 429) limited = r;
    }
    expect(limited, `statuses ${statuses.join(",")}`).not.toBeNull();
    expect(limited.body.code).toBe("rate_limited");
    expect(limited.headers.get("retry-after")).toBe("60");
    // Another IP is not affected.
    expect((await post(valid())).status).toBe(200);
  });

  it("per visitor address: 5 a day, whatever the case or the IP", async () => {
    for (let i = 0; i < 5; i++) {
      const email = i % 2 ? VISITOR.toUpperCase() : VISITOR;
      expect((await post(valid({ email }))).status, `message ${i + 1}`).toBe(200);
    }
    const r = await post(valid());
    expect(r.status).toBe(429);
    expect(r.body.code).toBe("rate_limited");
    expect(capturedEmails()).toHaveLength(5);
    // Another address still gets through.
    expect((await post(valid({ email: "other@example.test" }))).status).toBe(200);
    // The counter holds an HMAC of the address, never the address.
    const rows = await env.DB.prepare("SELECT address_hash, topic FROM email_recipient_counts").all<{ address_hash: string; topic: string }>();
    expect(rows.results.every((row) => row.topic === "contact" && /^[0-9a-f]{64}$/.test(row.address_hash))).toBe(true);
  });

  it("daily kind budget: the lower of EMAIL_DAILY_LIMIT and 100, then 503", async () => {
    expect(kindDailyLimit({ ...env, EMAIL_DAILY_LIMIT: undefined }, "contact")).toBe(CONTACT_DAILY_LIMIT);
    expect(kindDailyLimit({ ...env, EMAIL_DAILY_LIMIT: "1000" }, "contact")).toBe(100);
    expect(kindDailyLimit({ ...env, EMAIL_DAILY_LIMIT: "1000" }, "reset")).toBe(1000);
    expect(kindDailyLimit({ ...env, EMAIL_DAILY_LIMIT: "3" }, "contact")).toBe(3);
    expect(kindDailyLimit({ ...env, EMAIL_DAILY_LIMIT: "0" }, "contact")).toBe(0);

    const today = new Date().toISOString().slice(0, 10);
    await env.DB.prepare("INSERT INTO email_send_counts (day, kind, count) VALUES (?, 'contact', ?)").bind(today, CONTACT_DAILY_LIMIT).run();
    const r = await post(valid());
    expect(r.status).toBe(503);
    expect(r.body.code).toBe("contact_unavailable");
    expect(capturedEmails()).toEqual([]);
    // The other kinds keep their own budget.
    await sendEmail(env, { to: "x@example.test", subject: "A test subject line", text: "x" }, "reset");
    expect(capturedEmails()).toHaveLength(1);
  });
});

describe("storage, hosts", () => {
  async function rowCounts(): Promise<Record<string, number>> {
    const tables = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'd1_%'",
    ).all<{ name: string }>();
    const out: Record<string, number> = {};
    for (const { name } of tables.results) {
      out[name] = (await env.DB.prepare(`SELECT COUNT(*) n FROM "${name}"`).first<{ n: number }>())!.n;
    }
    return out;
  }

  it("stores nothing but the two counters", async () => {
    const before = await rowCounts();
    expect((await post(valid())).status).toBe(200);
    const after = await rowCounts();
    const changed = Object.keys(after).filter((t) => after[t] !== before[t]);
    expect(changed.sort()).toEqual(["email_recipient_counts", "email_send_counts"]);
    const text = JSON.stringify(await env.DB.prepare("SELECT * FROM email_recipient_counts").all());
    expect(text).not.toContain(VISITOR);
  });

  it("works on the site host without a redirect, while other API paths there still redirect", async () => {
    // BASE's host is the site; the app lives elsewhere.
    await withEnv({ APP_HOST: "app.naykit.test", SITE_HOST: HOST }, async () => {
      const r = await post(valid());
      expect(r.status, r.text).toBe(200);
      expect(r.headers.get("location")).toBeNull();
      const cfg = await exports.default.fetch(new Request(`${BASE}/api/contact/config`, { redirect: "manual" }));
      expect(cfg.status).toBe(200);
      expect(await cfg.json()).toEqual({ enabled: true, turnstile_site_key: null });
      const other = await exports.default.fetch(new Request(`${BASE}/api/auth/config`, { redirect: "manual" }));
      expect(other.status).toBe(308);
      expect(other.headers.get("location")).toBe("https://app.naykit.test/api/auth/config");
      // A post to the site's form from the app origin is still cross-site.
      expect((await post(valid(), { origin: "https://app.naykit.test" })).status).toBe(403);
    });
    expect(capturedEmails()).toHaveLength(1);
    expect(capturedEmails()[0].text).toContain(`Page: ${HOST}`);
  });

  it("never logs the visitor's address, name or message", async () => {
    const from = logged.length;
    await post(valid());
    await post(valid({ email: "bad" }));
    for (let i = 0; i < 6; i++) await post(valid());
    await withEnv({ EMAIL_FLOWS: undefined }, () => post(valid()));
    const lines = logged.slice(from).join("\n");
    for (const secret of [VISITOR, "Neil", "offline"]) expect(lines).not.toContain(secret);
  });
});

describe("contactEnabled: the bot check is required outside the test capture", () => {
  it("is off without Turnstile when the in-memory capture is not set", async () => {
    const { contactEnabled } = await import("../worker/routes/contact.ts");
    const base = { ...env, EMAIL_FLOWS: "1", EMAIL_PROVIDER: "test", EMAIL_TEST_CAPTURE: "1", TURNSTILE_SECRET: undefined, TURNSTILE_SITE_KEY: undefined };
    expect(contactEnabled(base as typeof env)).toBe(true);
    expect(contactEnabled({ ...base, EMAIL_TEST_CAPTURE: undefined, EMAIL_PROVIDER: "scaleway", EMAIL_API_KEY: "k", EMAIL_PROJECT_ID: "p", EMAIL_FROM: "a@b.test" } as typeof env)).toBe(false);
    expect(
      contactEnabled({ ...base, EMAIL_TEST_CAPTURE: undefined, EMAIL_PROVIDER: "scaleway", EMAIL_API_KEY: "k", EMAIL_PROJECT_ID: "p", EMAIL_FROM: "a@b.test", TURNSTILE_SECRET: "s", TURNSTILE_SITE_KEY: "k" } as typeof env),
    ).toBe(true);
  });
});
