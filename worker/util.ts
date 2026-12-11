// Small HTTP helpers shared by all route handlers.

export function json(data: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(data), {
    ...init,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...(init.headers ?? {}),
    },
  });
}

export function error(status: number, message: string, code?: string): Response {
  return json(code ? { error: message, code } : { error: message }, { status });
}

/** Thrown by handlers to short-circuit with a specific HTTP status. */
export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    /** Machine-readable reason for the client, e.g. "plan_required". */
    public code?: string,
  ) {
    super(message);
  }
}

export function newId(): string {
  return crypto.randomUUID();
}

export function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Request bodies are read with a size cap, so a huge body (Workers accept ~100 MB) is
 * refused with 413 before it is buffered and parsed in the isolate's 128 MB. The default
 * fits any normal JSON write (a 20,000-character description even fully \u-escaped);
 * the CSV import and MCP pass their own.
 */
export const MAX_BODY_BYTES = 1_000_000;

/** The body as text, or 413 once it passes `max` bytes (declared or actually sent). */
export async function readBodyText(req: Request, max = MAX_BODY_BYTES): Promise<string> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    await req.body?.cancel().catch(() => undefined);
    throw new HttpError(413, "Request body is too large");
  }
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new HttpError(413, "Request body is too large");
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

/** Parse and validate a JSON body, throwing HttpError(400) on malformed input (413 if too large). */
export async function readJson<T = Record<string, unknown>>(
  req: Request,
  max = MAX_BODY_BYTES,
): Promise<T> {
  const text = await readBodyText(req, max);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HttpError(400, "Invalid JSON body");
  }
}

/**
 * Characters that make text display as something else and carry no meaning in a name:
 * bidi embeddings, overrides, isolates and marks (U+202E turns "gnp.exe" around), zero-width
 * space, word joiner and invisible operators, BOM, soft hyphen. Kept on purpose: ZWJ and
 * ZWNJ (U+200D/U+200C: emoji sequences, Persian and Indic spelling) and the tag
 * characters of subdivision flags (U+E0020-E007F).
 */
const INVISIBLE = /[\u00ad\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;

/**
 * Names and titles, shown on one line (task, column, board, client, checklist and app
 * names): NFC; line breaks and tabs become a space; other control characters and the
 * INVISIBLE ones are dropped; runs of spaces collapse.
 */
export function cleanLine(raw: string): string {
  return raw
    .normalize("NFC")
    .replace(/[\t\n\v\f\r\u0085\u2028\u2029]+/g, " ")
    .replace(/\p{Cc}/gu, "")
    .replace(INVISIBLE, "")
    .replace(/ {2,}/g, " ")
    .trim();
}

/** Rules for a new password, the same at registration, member creation, change and reset. */
export const NEW_PASSWORD_RULES = { min: 8, max: 200 } as const;

export function requireString(
  value: unknown,
  field: string,
  { max = 10_000, min = 1, line = false }: { max?: number; min?: number; line?: boolean } = {},
): string {
  if (typeof value !== "string") {
    throw new HttpError(400, `${field} is required`);
  }
  // `line`: a name or title, cleaned of invisible and direction-changing characters.
  const trimmed = line ? cleanLine(value) : value.trim();
  if (trimmed.length < min) {
    throw new HttpError(400, `${field} must not be empty`);
  }
  if (trimmed.length > max) {
    throw new HttpError(400, `${field} is too long (max ${max})`);
  }
  return trimmed;
}

/**
 * D1 surfaces SQLite's constraint errors only as text. `column` ("users.email") narrows
 * it to one constraint, so another unique index in the same batch is not misreported.
 * This matches a column constraint (`email TEXT UNIQUE`); an expression index such as
 * lower(email) reports "index '<name>'" instead and would need its own match.
 */
export function isUniqueViolation(e: unknown, column?: string): boolean {
  if (!(e instanceof Error) || !/UNIQUE constraint failed/i.test(e.message)) return false;
  return !column || e.message.includes(column);
}
