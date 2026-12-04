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

/** Parse and validate a JSON body, throwing HttpError(400) on malformed input. */
export async function readJson<T = Record<string, unknown>>(
  req: Request,
): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    throw new HttpError(400, "Invalid JSON body");
  }
}

export function requireString(
  value: unknown,
  field: string,
  { max = 10_000, min = 1 }: { max?: number; min?: number } = {},
): string {
  if (typeof value !== "string") {
    throw new HttpError(400, `${field} is required`);
  }
  const trimmed = value.trim();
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
