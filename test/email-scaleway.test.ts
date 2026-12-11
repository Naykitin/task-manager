// The Scaleway Transactional Email adapter (worker/lib/email.ts) against a fake fetch.
// The request shape follows Scaleway's SDKs and docs (sources in email.ts).
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sendEmail, type EmailMessage } from "../worker/lib/email.ts";

const SCALEWAY = {
  EMAIL_PROVIDER: "scaleway",
  EMAIL_API_KEY: "scw-secret-key-for-tests",
  EMAIL_PROJECT_ID: "11111111-2222-3333-4444-555555555555",
  EMAIL_FROM: "Naykit <no-reply@naykit.test>",
  EMAIL_REPLY_TO: "",
  EMAIL_DAILY_LIMIT: "100",
};

const logged: string[] = [];
const fetchSpy = () => vi.mocked(globalThis.fetch);

beforeAll(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("outbound fetch is not allowed in scaleway tests");
  });
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
  }
});

afterAll(() => {
  vi.restoreAllMocks();
});

beforeEach(async () => {
  fetchSpy().mockClear();
  await env.DB.prepare("DELETE FROM email_send_counts").run();
});

async function withEnv<T>(values: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const e = env as unknown as Record<string, string | undefined>;
  const saved = Object.fromEntries(Object.keys(values).map((k) => [k, e[k]]));
  Object.assign(e, values);
  try {
    return await fn();
  } finally {
    Object.assign(e, saved);
  }
}

const MSG: EmailMessage = {
  to: "someone@example.test",
  subject: "Reset your Naykit password",
  text: "Open this link: https://app.naykit.test/reset#abc",
};

/** The response Scaleway's docs show for a send (send-emails-with-api.mdx). */
const ACCEPTED = {
  emails: [
    {
      id: "655c27f2-b2a3-4a9f-8e1f-3e6dc268b1c4",
      message_id: "3d928e21-187a-4539-b303-403156e37911",
      project_id: SCALEWAY.EMAIL_PROJECT_ID,
      mail_from: "no-reply@naykit.test",
      rcpt_to: "someone@example.test",
      rcpt_type: "to",
      status: "new",
      status_details: "not yet processed",
      try_count: 0,
      last_tries: [],
    },
  ],
};

function answer(status: number, body: unknown): void {
  fetchSpy().mockImplementationOnce(async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  );
}

async function sentCount(): Promise<number> {
  const r = await env.DB.prepare("SELECT COALESCE(SUM(count), 0) AS n FROM email_send_counts").first<{ n: number }>();
  return r!.n;
}

describe("scaleway adapter", () => {
  it("posts the documented request shape", async () => {
    answer(200, ACCEPTED);
    await withEnv(SCALEWAY, () => sendEmail(env, MSG, "reset"));
    expect(fetchSpy()).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy().mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.scaleway.com/transactional-email/v1alpha1/regions/fr-par/emails");
    expect(init.method).toBe("POST");
    const headers = new Headers(init.headers);
    expect(headers.get("X-Auth-Token")).toBe(SCALEWAY.EMAIL_API_KEY);
    expect(headers.get("content-type")).toBe("application/json");
    expect(JSON.parse(String(init.body))).toEqual({
      project_id: SCALEWAY.EMAIL_PROJECT_ID,
      from: { email: "no-reply@naykit.test", name: "Naykit" },
      to: [{ email: "someone@example.test" }],
      subject: MSG.subject,
      text: MSG.text,
    });
    expect(await sentCount()).toBe(1);
  });

  it("sends html and Reply-To (additional_headers) when set", async () => {
    answer(200, ACCEPTED);
    await withEnv({ ...SCALEWAY, EMAIL_REPLY_TO: " support@naykit.test " }, () =>
      sendEmail(env, { ...MSG, html: "<p>Hi</p>" }, "reset"),
    );
    const body = JSON.parse(String((fetchSpy().mock.calls[0] as [string, RequestInit])[1].body));
    expect(body.html).toBe("<p>Hi</p>");
    expect(body.additional_headers).toEqual([{ key: "Reply-To", value: "support@naykit.test" }]);
  });

  it("passes a message's own headers (List-Unsubscribe) after Reply-To", async () => {
    answer(200, ACCEPTED);
    const headers = [
      { key: "List-Unsubscribe", value: "<https://app.naykit.test/api/email/unsubscribe?t=abc>" },
      { key: "List-Unsubscribe-Post", value: "List-Unsubscribe=One-Click" },
    ];
    await withEnv({ ...SCALEWAY, EMAIL_REPLY_TO: "support@naykit.test" }, () => sendEmail(env, { ...MSG, headers }, "notify"));
    const body = JSON.parse(String((fetchSpy().mock.calls[0] as [string, RequestInit])[1].body));
    expect(body.additional_headers).toEqual([{ key: "Reply-To", value: "support@naykit.test" }, ...headers]);
  });

  it("sends no additional_headers when there are none", async () => {
    answer(200, ACCEPTED);
    await withEnv(SCALEWAY, () => sendEmail(env, MSG, "security"));
    const body = JSON.parse(String((fetchSpy().mock.calls[0] as [string, RequestInit])[1].body));
    expect(body.additional_headers).toBeUndefined();
  });

  it("a bare EMAIL_FROM has no name", async () => {
    answer(200, ACCEPTED);
    await withEnv({ ...SCALEWAY, EMAIL_FROM: "no-reply@naykit.test" }, () => sendEmail(env, MSG, "reset"));
    const body = JSON.parse(String((fetchSpy().mock.calls[0] as [string, RequestInit])[1].body));
    expect(body.from).toEqual({ email: "no-reply@naykit.test" });
  });

  it("an error status throws with the status only (no body, no address in the message)", async () => {
    for (const status of [400, 401, 403, 429, 500]) {
      answer(status, { message: `echo ${MSG.to}`, type: "invalid_arguments" });
      const err = await withEnv(SCALEWAY, () => sendEmail(env, MSG, "reset")).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe(`email: provider answered ${status}`);
    }
  });

  it("a 2xx without an email, or a failed one, is a failure", async () => {
    answer(200, {});
    await expect(withEnv(SCALEWAY, () => sendEmail(env, MSG, "reset"))).rejects.toThrow(/without an email/);
    answer(200, "not json");
    await expect(withEnv(SCALEWAY, () => sendEmail(env, MSG, "reset"))).rejects.toThrow(/without an email/);
    answer(200, { emails: [{ ...ACCEPTED.emails[0], status: "failed" }] });
    await expect(withEnv(SCALEWAY, () => sendEmail(env, MSG, "reset"))).rejects.toThrow(/refused/);
  });

  it("refuses a bad subject or missing config before calling out or taking a cap slot", async () => {
    await expect(withEnv(SCALEWAY, () => sendEmail(env, { ...MSG, subject: "Too short" }, "reset"))).rejects.toThrow(/subject/);
    await expect(withEnv(SCALEWAY, () => sendEmail(env, { ...MSG, subject: "x".repeat(999) }, "reset"))).rejects.toThrow(/subject/);
    await expect(withEnv({ ...SCALEWAY, EMAIL_PROJECT_ID: "" }, () => sendEmail(env, MSG, "reset"))).rejects.toThrow(/required/);
    expect(fetchSpy()).not.toHaveBeenCalled();
    expect(await sentCount()).toBe(0);
  });

  it("the cap applies to real sends too", async () => {
    await withEnv({ ...SCALEWAY, EMAIL_DAILY_LIMIT: "1" }, async () => {
      answer(200, ACCEPTED);
      await sendEmail(env, MSG, "reset");
      await expect(sendEmail(env, MSG, "reset")).rejects.toThrow(/daily limit/);
    });
    expect(fetchSpy()).toHaveBeenCalledTimes(1);
  });

  it("logs never carry the API key or the address", () => {
    const all = logged.join("\n");
    expect(all).not.toContain(SCALEWAY.EMAIL_API_KEY);
    expect(all).not.toContain(MSG.to);
  });
});
