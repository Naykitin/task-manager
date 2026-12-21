#!/usr/bin/env node
/**
 * Claude Code PreToolUse hook (matcher: Bash).
 *
 * Blocks production, secret, release and non-develop push commands that
 * CLAUDE.md reserves for the repository owner. Allowed by the owner's
 * standing permission: `git push origin develop`, and the staging deploy and
 * staging migration, but only from the `develop` branch.
 *
 * Reads Claude Code hook JSON from stdin (`tool_input.command`).
 * Exits 0 to allow, or 2 with an explanation on stderr to block.
 */

import { execFileSync } from "node:child_process";

const SHELL_WRAPPERS =new Set(["sh", "bash", "zsh", "dash"]);
const PS_WRAPPERS = new Set(["pwsh", "powershell"]);
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

const GIT_VALUE_FLAGS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
]);

const WRANGLER_VALUE_FLAGS = new Set([
  "-c",
  "--config",
  "-e",
  "--env",
  "--cwd",
  "--env-file",
]);

const NPM_VALUE_FLAGS = new Set([
  "-C",
  "--prefix",
  "-w",
  "--workspace",
  "--loglevel",
  "--userconfig",
]);

const NPX_VALUE_FLAGS = new Set(["-p", "--package", "-c", "--call"]);

const GH_VALUE_FLAGS = new Set(["-R", "--repo", "--hostname"]);

/**
 * Split a shell command line into individual simple-command segments on
 * unquoted separators (`&&`, `||`, `;`, `|`, `&`, newline).
 * Also extracts `$(...)` and backtick command substitutions to inspect.
 */
function extractSegments(input) {
  const segments = [];
  const nested = [];
  let cur = "";
  let quote = null; // "'" or '"'

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const next = input[i + 1];

    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }

    if (ch === "\\" && i + 1 < input.length) {
      cur += ch + next;
      i++;
      continue;
    }

    if (quote === '"') {
      if (ch === "$" && next === "(") {
        const end = findMatchingParen(input, i + 2);
        if (end !== -1) {
          nested.push(input.slice(i + 2, end));
          cur += input.slice(i, end + 1);
          i = end;
          continue;
        }
      }
      if (ch === "`") {
        const end = findClosingBacktick(input, i + 1);
        if (end !== -1) {
          nested.push(input.slice(i + 1, end));
          cur += input.slice(i, end + 1);
          i = end;
          continue;
        }
      }
      cur += ch;
      if (ch === '"') quote = null;
      continue;
    }

    // Unquoted context
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }

    if (ch === "$" && next === "(") {
      const end = findMatchingParen(input, i + 2);
      if (end !== -1) {
        nested.push(input.slice(i + 2, end));
        cur += input.slice(i, end + 1);
        i = end;
        continue;
      }
    }

    if (ch === "`") {
      const end = findClosingBacktick(input, i + 1);
      if (end !== -1) {
        nested.push(input.slice(i + 1, end));
        cur += input.slice(i, end + 1);
        i = end;
        continue;
      }
    }

    // Separators
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      i++;
      continue;
    }

    if (ch === ";" || ch === "|" || ch === "\n" || ch === "\r" || ch === "&") {
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      continue;
    }

    cur += ch;
  }

  if (cur.trim()) segments.push(cur.trim());

  for (const sub of nested) {
    segments.push(...extractSegments(sub));
  }

  return segments;
}

function findMatchingParen(str, start) {
  let depth = 1;
  let quote = null;
  for (let i = start; i < str.length; i++) {
    const ch = str[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < str.length) {
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findClosingBacktick(str, start) {
  for (let i = start; i < str.length; i++) {
    if (str[i] === "\\" && i + 1 < str.length) {
      i++;
      continue;
    }
    if (str[i] === "`") return i;
  }
  return -1;
}

/**
 * Tokenize a single command segment, handling quotes and backslash escapes.
 */
function tokenize(segment) {
  // Strip outer grouping parens/braces like `(git push)`
  let s = segment.trim();
  while (
    (s.startsWith("(") && s.endsWith(")")) ||
    (s.startsWith("{") && s.endsWith("}"))
  ) {
    s = s.slice(1, -1).trim();
  }

  const tokens = [];
  let cur = "";
  let inToken = false;
  let quote = null;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];

    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      inToken = true;
      continue;
    }

    if (quote === '"') {
      if (ch === "\\" && i + 1 < s.length && ['"', "\\", "$", "`"].includes(s[i + 1])) {
        cur += s[i + 1];
        i++;
      } else if (ch === '"') {
        quote = null;
      } else {
        cur += ch;
      }
      inToken = true;
      continue;
    }

    if (ch === "\\" && i + 1 < s.length) {
      cur += s[i + 1];
      i++;
      inToken = true;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(cur);
        cur = "";
        inToken = false;
      }
      continue;
    }

    cur += ch;
    inToken = true;
  }

  if (inToken) tokens.push(cur);
  return tokens;
}

function cmdName(token) {
  if (!token) return "";
  const base = token.split(/[\\/]/).pop() || "";
  return base.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, "");
}

/**
 * Strip leading env assignments, `env`, `command`, `exec`, `npx`/`bunx`/`pnpm exec`.
 */
function unwrapCommand(rawTokens) {
  const tokens = [...rawTokens];
  let idx = 0;

  while (idx < tokens.length) {
    const t = tokens[idx];

    if (ENV_ASSIGN_RE.test(t)) {
      idx++;
      continue;
    }

    const name = cmdName(t);

    if (name === "env") {
      idx++;
      while (idx < tokens.length) {
        const arg = tokens[idx];
        if (arg === "--") {
          idx++;
          break;
        }
        if (arg === "-u" || arg === "--unset" || arg === "-C" || arg === "--chdir") {
          idx += 2;
          continue;
        }
        if (arg.startsWith("-") || ENV_ASSIGN_RE.test(arg)) {
          idx++;
          continue;
        }
        break;
      }
      continue;
    }

    if (name === "command" || name === "exec" || name === "nohup" || name === "time") {
      idx++;
      while (idx < tokens.length && tokens[idx].startsWith("-")) {
        if (tokens[idx] === "--") {
          idx++;
          break;
        }
        idx++;
      }
      continue;
    }

    if (name === "npx" || name === "bunx") {
      idx++;
      while (idx < tokens.length && tokens[idx].startsWith("-")) {
        const flag = tokens[idx];
        if (flag === "--") {
          idx++;
          break;
        }
        if (NPX_VALUE_FLAGS.has(flag)) {
          idx += 2;
          continue;
        }
        idx++;
      }
      continue;
    }

    if (
      (name === "pnpm" || name === "yarn") &&
      idx + 1 < tokens.length &&
      (tokens[idx + 1] === "exec" || tokens[idx + 1] === "dlx")
    ) {
      idx += 2;
      continue;
    }

    break;
  }

  return tokens.slice(idx);
}

function hasEnv(args, name) {
  return args.some(
    (a, i) =>
      ((a === "-e" || a === "--env") && args[i + 1] === name) ||
      a === `--env=${name}`
  );
}

/** Current git branch; GUARD_BRANCH overrides it (used by the tests). */
function currentBranch() {
  if (process.env.GUARD_BRANCH) return process.env.GUARD_BRANCH;
  try {
    return execFileSync("git", ["branch", "--show-current"], {
      encoding: "utf8",
      cwd: process.env.CLAUDE_PROJECT_DIR || process.cwd(),
    }).trim();
  } catch {
    return "";
  }
}

function checkWrangler(args) {
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (WRANGLER_VALUE_FLAGS.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith("-")) continue;
    positional.push(a);
  }

  const sub = (positional[0] || "").toLowerCase();
  const sub2 = (positional[1] || "").toLowerCase();

  if (sub === "deploy" || (sub === "pages" && sub2 === "deploy")) {
    return "Blocked: `wrangler deploy` is reserved for the user (see CLAUDE.md).";
  }

  if (sub === "secret") {
    return "Blocked: `wrangler secret` is reserved for the user (see CLAUDE.md).";
  }

  if (sub === "d1") {
    const hasRemote = args.some(
      (a) => a === "--remote" || a.startsWith("--remote=")
    );
    const touchesProd = args.includes("task-manager-db-eu");
    const isStaging =
      args.includes("task-manager-db-staging") && hasEnv(args, "staging");
    if (hasRemote && (touchesProd || !isStaging)) {
      return "Blocked: `wrangler d1 ... --remote` is reserved for the user except the staging DB (`task-manager-db-staging --env staging`); use `--local` for local D1 (see CLAUDE.md).";
    }
  }

  return null;
}

function checkNpmLike(args) {
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) {
    if (NPM_VALUE_FLAGS.has(args[i])) {
      i += 2;
      continue;
    }
    i++;
  }

  const sub = (args[i] || "").toLowerCase();
  if (sub !== "run" && sub !== "run-script") return null;
  i++;

  while (i < args.length && args[i].startsWith("-")) {
    if (args[i] === "--") {
      i++;
      break;
    }
    i++;
  }

  const script = args[i] || "";
  const rest = args.slice(i + 1);

  if (script === "deploy" || script === "db:remote") {
    return `Blocked: \`npm run ${script}\` is production and reserved for the user (see CLAUDE.md).`;
  }

  if (script === "deploy:staging" || script === "db:staging:migrate") {
    const branch = currentBranch();
    if (branch !== "develop") {
      return `Blocked: \`npm run ${script}\` may only run from \`develop\` (current branch: ${branch || "unknown"}), after tsc and tests pass (see CLAUDE.md).`;
    }
  }

  if (script === "admin") {
    const badFlag = rest.find(
      (a) =>
        a === "--prod" ||
        a === "--staging" ||
        a.startsWith("--prod=") ||
        a.startsWith("--staging=")
    );
    if (badFlag) {
      return `Blocked: \`npm run admin\` with \`${badFlag}\` is reserved for the user; use \`--local\` locally (see CLAUDE.md).`;
    }
  }

  return null;
}

function checkGit(args) {
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) {
    const a = args[i];
    if (a === "--") {
      i++;
      break;
    }
    if (GIT_VALUE_FLAGS.has(a)) {
      i += 2;
      continue;
    }
    i++;
  }

  const sub = (args[i] || "").toLowerCase();
  if (sub === "push") {
    // Ignore shell redirections such as `2>&1` or `>out.txt`.
    const rest = args.slice(i + 1).filter((a) => !/^\d*[<>]/.test(a));
    const flags = rest.filter((a) => a.startsWith("-"));
    const positional = rest.filter((a) => !a.startsWith("-"));
    const safeFlags = flags.every((f) => f === "-u" || f === "--set-upstream");
    // Only `git push [-u] origin develop` (or develop:develop) is allowed.
    const [remote, ref, ...extra] = positional;
    const okRef = ref === "develop" || ref === "develop:develop";
    if (!(safeFlags && remote === "origin" && okRef && extra.length === 0)) {
      return "Blocked: only `git push origin develop` is allowed; master, release branches, tags and force pushes are reserved for the user (see CLAUDE.md).";
    }
  }

  return null;
}

function checkGh(args) {
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (GH_VALUE_FLAGS.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith("-")) continue;
    positional.push(a);
  }

  if (
    (positional[0] || "").toLowerCase() === "release" &&
    (positional[1] || "").toLowerCase() === "create"
  ) {
    return "Blocked: `gh release create` is reserved for the user (see CLAUDE.md).";
  }

  return null;
}

function checkCommand(commandStr) {
  const segments = extractSegments(commandStr);

  for (const segment of segments) {
    const rawTokens = tokenize(segment);
    if (rawTokens.length === 0) continue;

    const tokens = unwrapCommand(rawTokens);
    if (tokens.length === 0) continue;

    const bin = cmdName(tokens[0]);
    const args = tokens.slice(1);

    // Inspect inline shell invocations like `bash -c "..."` or `powershell -Command "..."`
    if (SHELL_WRAPPERS.has(bin)) {
      const cIdx = args.findIndex((a) => a === "-c" || /^-[a-zA-Z]*c$/.test(a));
      if (cIdx !== -1 && args[cIdx + 1]) {
        const inner = checkCommand(args[cIdx + 1]);
        if (inner) return inner;
      }
      continue;
    }

    if (PS_WRAPPERS.has(bin)) {
      const cIdx = args.findIndex((a) => /^-c(ommand)?$/i.test(a));
      if (cIdx !== -1 && args[cIdx + 1]) {
        const inner = checkCommand(args[cIdx + 1]);
        if (inner) return inner;
      }
      continue;
    }

    if (bin === "cmd") {
      const cIdx = args.findIndex((a) => a.toLowerCase() === "/c");
      if (cIdx !== -1 && args[cIdx + 1]) {
        const inner = checkCommand(args.slice(cIdx + 1).join(" "));
        if (inner) return inner;
      }
      continue;
    }

    let reason = null;
    if (bin === "wrangler") reason = checkWrangler(args);
    else if (bin === "npm" || bin === "pnpm" || bin === "yarn" || bin === "bun")
      reason = checkNpmLike(args);
    else if (bin === "git") reason = checkGit(args);
    else if (bin === "gh") reason = checkGh(args);

    if (reason) return reason;
  }

  return null;
}

async function main() {
  let raw = "";
  for await (const chunk of process.stdin) {
    raw += chunk;
  }

  if (!raw.trim()) process.exit(0);

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.exit(0);
  }

  const command = payload?.tool_input?.command;
  if (typeof command !== "string" || !command.trim()) {
    process.exit(0);
  }

  const reason = checkCommand(command);
  if (reason) {
    process.stderr.write(`${reason}\n`);
    process.exit(2);
  }

  process.exit(0);
}

main();
