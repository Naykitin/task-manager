// Operator CLI: look up an account, see numbers, delete an account on request.
//
//   npm run admin -- <command> [args] --local | --staging | --prod
//
//   find <email>     the login and its account: ids, dates, counts (no content)
//   stats            accounts, new and active ones, deletions; weekly sign-ups
//   delete <email>   delete on request: an owner's whole account, or one
//                    member/viewer login; runs the app's own deletion code
//   log              the last operator actions
//
// Runs `wrangler d1 execute` with your own Cloudflare login, so nothing here is
// reachable from the internet. Every find and delete is written to admin_audit
// (ids only), and entries older than two years are dropped. Prints only the
// email you asked about (a member's owner is shown by id).
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import process from "node:process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  auditLogSql,
  auditSql,
  deletionStatements,
  findSql,
  renderAll,
  statsSql,
  weeklySql,
} from "./queries.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const WRANGLER = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");

type Target = "local" | "staging" | "prod";

const TARGETS: Record<Target, string[]> = {
  local: ["task-manager-db-eu", "--local"],
  staging: ["task-manager-db-staging", "--remote", "--env", "staging"],
  prod: ["task-manager-db-eu", "--remote"],
};

function usage(msg?: string): never {
  if (msg) console.error(`Error: ${msg}\n`);
  console.error(`Usage: npm run admin -- <find <email> | stats | delete <email> | log> --local | --staging | --prod`);
  process.exit(2);
  throw new Error("unreachable");
}

/** Runs SQL through wrangler and returns the rows of each statement. */
function d1(target: Target, sql: string): Record<string, unknown>[][] {
  const res = spawnSync(
    process.execPath,
    [WRANGLER, "d1", "execute", ...TARGETS[target], "--json", "--command", sql],
    { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (res.status !== 0) {
    // wrangler prints JSON errors on stdout with --json
    console.error((res.stdout || "").trim() || (res.stderr || "").trim());
    throw new Error(`wrangler exited with ${res.status}`);
  }
  const parsed = JSON.parse(res.stdout) as { results?: Record<string, unknown>[] }[];
  return parsed.map((r) => r.results ?? []);
}

async function confirm(question: string, expected: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim() === expected;
  } finally {
    rl.close();
  }
}

interface Found {
  id: string;
  email: string;
  role: string;
  account_id: string | null;
  [k: string]: unknown;
}

function findOne(target: Target, email: string): Found | null {
  const [rows] = d1(target, findSql(email));
  return (rows[0] as Found | undefined) ?? null;
}

function printFound(f: Found): void {
  for (const [k, v] of Object.entries(f)) console.log(`  ${k.padEnd(15)} ${v ?? "—"}`);
}

async function main(): Promise<void> {
  const args: string[] = process.argv.slice(2);
  const flags = args.filter((a) => a.startsWith("--"));
  const [command, value] = args.filter((a) => !a.startsWith("--"));
  const targets = (["local", "staging", "prod"] as const).filter((t) => flags.includes(`--${t}`));
  if (targets.length !== 1) usage("choose exactly one of --local, --staging, --prod");
  const unknown = flags.filter((f) => !["--local", "--staging", "--prod"].includes(f));
  if (unknown.length) usage(`unknown option ${unknown[0]}`);
  const target = targets[0];
  console.error(`[${target}]`);

  switch (command) {
    case "find": {
      if (!value) usage("find needs an email");
      const f = findOne(target, value);
      if (!f) {
        console.log("No login with that email.");
        d1(target, auditSql("find", null, "not found"));
        return;
      }
      printFound(f);
      d1(target, auditSql("find", f.id));
      return;
    }

    case "stats": {
      const [[totals]] = d1(target, statsSql());
      for (const [k, v] of Object.entries(totals)) console.log(`  ${k.padEnd(20)} ${v}`);
      const [weeks] = d1(target, weeklySql());
      console.log("\n  new accounts per week");
      for (const w of weeks) console.log(`  ${w.week_of}  ${w.new_accounts}`);
      return;
    }

    case "delete": {
      if (!value) usage("delete needs an email");
      const f = findOne(target, value);
      if (!f) {
        console.log("No login with that email.");
        return;
      }
      printFound(f);
      const what =
        f.account_id === null
          ? `the WHOLE account of ${f.email}, its ${f.members} member login(s) and all their data`
          : `the ${f.role} login ${f.email} (their time entries move to the account owner)`;
      console.log(`\nThis permanently deletes ${what}.`);
      if (target === "prod") console.log("This is PRODUCTION. It cannot be undone (backups are kept up to 30 days).");
      if (!(await confirm(`Type the email to confirm: `, f.email))) {
        console.log("Cancelled.");
        return;
      }
      const statements = renderAll(await deletionStatements({ id: f.id, account_id: f.account_id }));
      const kind = f.account_id === null ? "delete-account" : "delete-login";
      // One wrangler call: the deletion and its audit row together. Every
      // statement is idempotent, so a failed run can simply be repeated.
      d1(target, [...statements, auditSql(kind, f.id, `on request`)].join(";\n") + ";");
      const left = findOne(target, f.email);
      console.log(left ? "Something is left; run the command again." : "Deleted.");
      return;
    }

    case "log": {
      const [rows] = d1(target, auditLogSql());
      for (const r of rows) console.log(`  ${r.at}  ${String(r.action).padEnd(15)} ${r.target_id ?? "—"}  ${r.detail ?? ""}`);
      return;
    }

    default:
      usage(command ? `unknown command ${command}` : undefined);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
