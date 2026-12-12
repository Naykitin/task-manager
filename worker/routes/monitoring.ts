// POST /api/monitoring/errors: the browser's error reports, relayed to Sentry.
//
// The browser SDK (src/sentryClient.ts) sends its envelopes here instead of to Sentry,
// so Sentry never sees the visitor's IP address (and derives no location from it).
// This route trusts nothing in the envelope: it accepts only the DSN of this build,
// only event items, at most TUNNEL_MAX_BYTES, and rebuilds every event from an
// allowlist (no user, device, browser, OS, culture, headers or extra). It forwards only
// to the ingest host named in that DSN, which must be Sentry's EU region, so it can
// never be used as a proxy. Unauthenticated (errors happen before sign-in), same-origin
// writes only (index.ts isCrossSiteWrite), 10 a minute per IP.
import { allow, clientIp, tooManyRequests } from "../ratelimit.ts";
import type { Env } from "../env.ts";
import { error, readBodyText } from "../util.ts";

/**
 * The browser DSN of this build: VITE_SENTRY_DSN, the same value the client bundle
 * was built with (vite.config.ts `define`). Empty: browser error reporting is off and
 * this route answers 404.
 */
declare const __BROWSER_SENTRY_DSN__: string;

export const TUNNEL_PATH = "/api/monitoring/errors";
export const TUNNEL_MAX_BYTES = 64 * 1024;
/** Sentry's EU region (data stored in Germany, as the Privacy Policy says). */
const EU_INGEST = /^o\d+\.ingest\.de\.sentry\.io$/;

export interface BrowserDsn {
  publicKey: string;
  host: string;
  projectId: string;
}

/** Parses a DSN of the form https://KEY@oNNN.ingest.de.sentry.io/PROJECT, or null. */
export function parseDsn(dsn: unknown): BrowserDsn | null {
  if (typeof dsn !== "string") return null;
  const m = /^https:\/\/([0-9a-f]{16,64})@([a-z0-9.-]+)\/(\d{1,20})$/.exec(dsn.trim());
  if (!m || !EU_INGEST.test(m[2])) return null;
  return { publicKey: m[1], host: m[2], projectId: m[3] };
}

function dsnString(d: BrowserDsn): string {
  return `https://${d.publicKey}@${d.host}/${d.projectId}`;
}

function sameDsn(a: BrowserDsn, b: BrowserDsn): boolean {
  return a.publicKey === b.publicKey && a.host === b.host && a.projectId === b.projectId;
}

export async function errorTunnel(
  req: Request,
  env: Env,
  ctx: ExecutionContext,
  configured: string = __BROWSER_SENTRY_DSN__,
): Promise<Response> {
  const dsn = parseDsn(configured);
  if (!dsn) return error(404, "Not found");
  if (!(await allow(env.AUTH_LIMITER, `errors:${clientIp(req)}`))) return tooManyRequests();
  const body = await readBodyText(req, TUNNEL_MAX_BYTES); // 413 above the cap
  const envelope = cleanEnvelope(body, dsn);
  if (envelope === null) return error(400, "Invalid error report");
  if (envelope) ctx.waitUntil(forward(dsn, envelope));
  return new Response(null, { status: 204 });
}

/**
 * Sends the rebuilt envelope to the DSN's own ingest host, with no header but the
 * content type: no X-Forwarded-For, no visitor IP, no cookie, no user agent of theirs.
 */
async function forward(dsn: BrowserDsn, envelope: string): Promise<void> {
  try {
    const res = await fetch(`https://${dsn.host}/api/${dsn.projectId}/envelope/`, {
      method: "POST",
      headers: { "content-type": "application/x-sentry-envelope" },
      body: envelope,
    });
    await res.body?.cancel();
  } catch {
    // Fixed text: never the envelope, never the error (it could quote the body).
    console.warn("error tunnel: forwarding to Sentry failed");
  }
}

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseObj(line: string | undefined): Obj | null {
  if (!line) return null;
  try {
    const v: unknown = JSON.parse(line);
    return isObj(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * The envelope rebuilt for Sentry: "" when it holds no event (nothing to forward), null
 * when it is not one of ours (wrong DSN, not an envelope). Items other than events
 * (sessions, client reports, attachments, replays, feedback) are dropped.
 */
export function cleanEnvelope(text: string, dsn: BrowserDsn): string | null {
  const lines = text.split("\n");
  const header = parseObj(lines[0]);
  if (!header) return null;
  const sent = parseDsn(header.dsn);
  if (!sent || !sameDsn(sent, dsn)) return null;
  const events: string[] = [];
  let eventId: string | undefined;
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const itemHeader = parseObj(lines[i]);
    if (!itemHeader) return null;
    // Items with an explicit byte length (attachments) may span lines: never ours.
    if (itemHeader.length !== undefined && itemHeader.type !== "event") return events.length ? build() : "";
    const payload = lines[++i];
    if (itemHeader.type !== "event") continue;
    const event = parseObj(payload);
    if (!event) return null;
    const clean = cleanEvent(event);
    eventId ??= typeof clean.event_id === "string" ? clean.event_id : undefined;
    events.push(`{"type":"event"}\n${JSON.stringify(clean)}`);
    // The SDK sends one event per envelope: never forward more, so one request costs
    // at most one event of the Sentry quota.
    break;
  }
  return events.length ? build() : "";

  function build(): string {
    const head: Obj = { dsn: dsnString(dsn), sent_at: new Date().toISOString() };
    if (eventId) head.event_id = eventId;
    const sdk = sdkInfo(header!.sdk);
    if (sdk) head.sdk = sdk;
    return `${JSON.stringify(head)}\n${events.join("\n")}\n`;
  }
}

/** Drops the query string and fragment (search text, OAuth codes). */
/** Record ids (UUIDs: boards, tasks, clients…) in paths become ":id" (runtime audit, 2026-12-13). */
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

export function stripQuery(url: unknown): string | undefined {
  if (typeof url !== "string") return undefined;
  const i = url.search(/[?#]/);
  return (i === -1 ? url : url.slice(0, i)).replace(UUID_RE, ":id");
}

function str(v: unknown, max = 8192): string | undefined {
  return typeof v === "string" ? v.slice(0, max) : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** Keeps only the defined values. */
function compact(o: Obj): Obj {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

/** SDK name and version only; the IP is never to be inferred. */
function sdkInfo(v: unknown): Obj | undefined {
  if (!isObj(v)) return undefined;
  const name = str(v.name, 100);
  const version = str(v.version, 50);
  return name ? compact({ name, version, settings: { infer_ip: "never" } }) : undefined;
}

/**
 * An event rebuilt from an allowlist: what is needed to debug (message, exception and
 * stack, release, environment, page path, network and navigation breadcrumbs) and
 * nothing else: no user, IP, contexts but the trace ids, request headers, extra,
 * server name, modules or device, OS, browser and culture details.
 */
export function cleanEvent(e: Obj): Obj {
  const out: Obj = compact({
    event_id: str(e.event_id, 64),
    timestamp: num(e.timestamp) ?? str(e.timestamp, 64),
    platform: str(e.platform, 32),
    level: str(e.level, 16),
    logger: str(e.logger, 100),
    release: str(e.release, 200),
    environment: str(e.environment, 64),
    transaction: str(e.transaction, 500),
    message: cleanMessage(e.message),
    sdk: sdkInfo(e.sdk),
  });
  if (Array.isArray(e.fingerprint)) out.fingerprint = e.fingerprint.filter((f) => typeof f === "string").slice(0, 10);
  if (isObj(e.exception) && Array.isArray(e.exception.values)) {
    out.exception = { values: e.exception.values.filter(isObj).slice(0, 10).map(cleanException) };
  }
  if (Array.isArray(e.breadcrumbs)) {
    out.breadcrumbs = e.breadcrumbs.filter(isObj).filter((b) => {
      const c = typeof b.category === "string" ? b.category : "";
      return !c.startsWith("ui.") && !c.startsWith("console");
    }).slice(-100).map(cleanBreadcrumb);
  }
  if (isObj(e.request)) {
    const url = stripQuery(e.request.url);
    if (url) out.request = { url };
  }
  if (isObj(e.tags)) {
    const tags = Object.entries(e.tags).filter(([, v]) => typeof v === "string" || typeof v === "number" || typeof v === "boolean");
    if (tags.length) out.tags = Object.fromEntries(tags.slice(0, 20));
  }
  if (isObj(e.contexts) && isObj(e.contexts.trace)) {
    const t = e.contexts.trace;
    const trace = compact({ trace_id: str(t.trace_id, 64), span_id: str(t.span_id, 32), parent_span_id: str(t.parent_span_id, 32) });
    if (Object.keys(trace).length) out.contexts = { trace };
  }
  return out;
}

function cleanMessage(m: unknown): unknown {
  if (typeof m === "string") return m.slice(0, 8192);
  if (isObj(m)) {
    const msg = compact({ formatted: str(m.formatted), message: str(m.message) });
    return Object.keys(msg).length ? msg : undefined;
  }
  return undefined;
}

function cleanException(x: Obj): Obj {
  const out = compact({ type: str(x.type, 200), value: str(x.value), module: str(x.module, 200) });
  if (isObj(x.mechanism)) {
    const m = x.mechanism;
    out.mechanism = compact({
      type: str(m.type, 100),
      handled: typeof m.handled === "boolean" ? m.handled : undefined,
      synthetic: typeof m.synthetic === "boolean" ? m.synthetic : undefined,
      is_exception_group: typeof m.is_exception_group === "boolean" ? m.is_exception_group : undefined,
      source: str(m.source, 100),
      exception_id: num(m.exception_id),
      parent_id: num(m.parent_id),
    });
  }
  if (isObj(x.stacktrace) && Array.isArray(x.stacktrace.frames)) {
    out.stacktrace = {
      frames: x.stacktrace.frames.filter(isObj).slice(-100).map((f) =>
        compact({
          filename: stripQuery(str(f.filename, 1000)),
          abs_path: stripQuery(str(f.abs_path, 1000)),
          function: str(f.function, 500),
          module: str(f.module, 500),
          lineno: num(f.lineno),
          colno: num(f.colno),
          in_app: typeof f.in_app === "boolean" ? f.in_app : undefined,
        }),
      ),
    };
  }
  return out;
}

function cleanBreadcrumb(b: Obj): Obj {
  const out = compact({
    type: str(b.type, 50),
    category: str(b.category, 100),
    level: str(b.level, 16),
    timestamp: num(b.timestamp),
    message: str(b.message, 1000),
  });
  if (isObj(b.data)) {
    const d = b.data;
    const data = compact({
      url: stripQuery(str(d.url, 2000)),
      method: str(d.method, 16),
      status_code: num(d.status_code),
      from: stripQuery(str(d.from, 2000)),
      to: stripQuery(str(d.to, 2000)),
    });
    if (Object.keys(data).length) out.data = data;
  }
  return out;
}
