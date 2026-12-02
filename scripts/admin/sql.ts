// Pure helpers for the admin CLI (no Node APIs, so the tests run them in workerd).
//
// `wrangler d1 execute` takes plain SQL without bound parameters. To run the
// Worker's own deletion code (routes/accountData.ts, routes/members.ts) instead
// of a copy of it, we hand that code a recording D1 and render each recorded
// statement with its values written as SQL literals.

export type Value = string | number | bigint | boolean | null | undefined;

export interface Recorded {
  sql: string;
  args: Value[];
}

/** A value as an SQL literal. Strings are quoted with '' escaping; NUL is refused. */
export function literal(v: Value): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "boolean") return v ? "1" : "0";
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error(`not a finite number: ${v}`);
    // Parentheses: "-?" must not become the comment "--5".
    return v < 0 ? `(${v})` : String(v);
  }
  if (typeof v === "bigint") return v < 0n ? `(${v})` : v.toString();
  if (v.includes("\0")) throw new Error("NUL in a string value");
  return `'${v.replace(/'/g, "''")}'`;
}

/**
 * Replaces `?` and `?NNN` placeholders with literals, the way SQLite numbers
 * them (a bare `?` takes the largest number used so far plus one). Quoted
 * strings, quoted identifiers ("x", `x`, [x]) and comments are left alone.
 * Named parameters (:x, @x, $x) are refused: they would reach D1 unbound.
 */
export function render(sql: string, args: Value[]): string {
  let out = "";
  let maxUsed = 0;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'" || ch === '"' || ch === "`" || ch === "[") {
      // A doubled quote inside is just two quoted runs back to back.
      const end = sql.indexOf(ch === "[" ? "]" : ch, i + 1);
      if (end === -1) throw new Error("unterminated quote in SQL");
      out += sql.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end === -1) throw new Error("unterminated comment in SQL");
      out += sql.slice(i, end + 2);
      i = end + 2;
      continue;
    }
    if ((ch === ":" || ch === "@" || ch === "$") && /[A-Za-z_]/.test(sql[i + 1] ?? "")) {
      throw new Error(`named parameter ${ch}${sql[i + 1]}… is not supported`);
    }
    if (ch === "-" && sql[i + 1] === "-") {
      const end = sql.indexOf("\n", i);
      const stop = end === -1 ? sql.length : end;
      out += sql.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === "?") {
      const m = /^\?(\d+)/.exec(sql.slice(i));
      let n: number;
      if (m) {
        n = Number(m[1]);
        i += m[0].length;
      } else {
        n = maxUsed + 1;
        i += 1;
      }
      maxUsed = Math.max(maxUsed, n);
      if (n < 1 || n > args.length) throw new Error(`placeholder ?${n} has no value (${args.length} given)`);
      out += literal(args[n - 1]);
      continue;
    }
    out += ch;
    i += 1;
  }
  if (maxUsed !== args.length) throw new Error(`${args.length} values given, ${maxUsed} used`);
  return out;
}

/**
 * A stand-in for the D1 binding that records statements instead of running
 * them. Only what write paths use: prepare().bind(), run() and batch().
 * Reads throw, so code that branches on data cannot be recorded by mistake.
 * `emptyReads` lists the reads that may find nothing instead: only ones whose
 * case the recorded batch handles itself (removeMemberLogin closes open timers
 * inside its batch; test/admin.test.ts compares the script with the real call).
 */
export function recordingDb(emptyReads: RegExp[] = []): { db: D1Database; statements: Recorded[] } {
  const statements: Recorded[] = [];
  const make = (sql: string, args: Value[]) => {
    const stmt = {
      sql,
      args,
      bind: (...next: Value[]) => make(sql, next),
      run: async () => {
        statements.push({ sql, args });
        return { success: true, meta: {}, results: [] };
      },
      first: async () => {
        if (emptyReads.some((r) => r.test(sql))) return null;
        throw new Error(`recordingDb cannot read: ${sql.slice(0, 80)}`);
      },
      all: async () => {
        if (emptyReads.some((r) => r.test(sql))) return { success: true, meta: {}, results: [] };
        throw new Error(`recordingDb cannot read: ${sql.slice(0, 80)}`);
      },
      raw: async () => {
        throw new Error("recordingDb cannot read");
      },
    };
    return stmt;
  };
  const db = {
    prepare: (sql: string) => make(sql, []),
    batch: async (list: { sql: string; args: Value[] }[]) => {
      for (const s of list) statements.push({ sql: s.sql, args: s.args });
      return list.map(() => ({ success: true, meta: {}, results: [] }));
    },
    exec: async () => {
      throw new Error("recordingDb: exec is not supported");
    },
    dump: async () => {
      throw new Error("recordingDb: dump is not supported");
    },
    withSession: () => {
      throw new Error("recordingDb: sessions are not supported");
    },
  };
  return { db: db as unknown as D1Database, statements };
}

/** One statement per line group, each ending with a semicolon. */
export function toScript(statements: Recorded[]): string {
  return statements.map((s) => `${render(s.sql, s.args).trim()};`).join("\n");
}
