import { reportError } from "../lib/monitoring.ts";
import type { Env } from "../env.ts";
import { authenticateApiKey, type ApiPrincipal } from "../apikeys.ts";
import { HttpError, newId, readBodyText } from "../util.ts";

/** MCP request bodies: room for bulk_create_tasks (50 x 20,000 characters), escaped. */
const MCP_MAX_BODY_BYTES = 8_000_000;
import { mcpChallenge } from "../oauth.ts";
import { allow, clientIp } from "../ratelimit.ts";
import { TOOLS, type Tool } from "./tools.ts";
import { can } from "../permissions.ts";
import pkg from "../../package.json";
import { notifyUser } from "../hub.ts";
import { termsPendingFor } from "../lib/terms.ts";
import { auditCutoff } from "../lib/retention.ts";
import { mcpCallOpen, requireWritable } from "../verification.ts";

// ---------------------------------------------------------------------------
// Minimal stateless MCP server over Streamable HTTP (JSON responses only).
// Spec: https://modelcontextprotocol.io/specification — POST /mcp carries
// JSON-RPC 2.0 messages. No sessions, no server-initiated streams, so GET and
// DELETE answer 405. Provider-agnostic: Claude, Gemini CLI, Cursor, local agents…
// ---------------------------------------------------------------------------

const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_INFO = { name: "naykit", version: pkg.version };
const INSTRUCTIONS =
  "Kanban task manager with time tracking. Call list_boards first to get board ids, then get_board for columns/tasks. " +
  "Columns can be referenced by name (e.g. 'Done') when board_id is known. Prefer get_board with detail='summary' on large boards. " +
  "Time entries can be logged after the fact (add_time_entry) and corrected (update_time_entry). Destructive tools exist only if the API key has the delete scope. " +
  "Task descriptions are Markdown (headings, lists, links). Put actionable sub-tasks in steps (create_task steps, add_checklist_items), " +
  "which people tick off on the card, not as '- [ ]' checkboxes in the description.";

interface RpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: any;
}

class RpcError extends Error {
  constructor(
    public code: number,
    message: string,
  ) {
    super(message);
  }
}

// ---- Origin / CORS ---------------------------------------------------------

function allowedOrigin(req: Request, env: Env): string | null {
  const origin = req.headers.get("Origin");
  if (!origin) return null;
  const allow = (env.MCP_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (origin === new URL(req.url).origin || allow.includes(origin)) return origin;
  return "";
}

function corsHeaders(origin: string | null): Record<string, string> {
  if (!origin) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-headers":
      "authorization, content-type, x-api-key, mcp-protocol-version, mcp-session-id",
    "access-control-allow-methods": "POST, OPTIONS",
    vary: "Origin",
  };
}

function plain(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

function humanize(name: string): string {
  const s = name.replace(/_/g, " ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// ---- Resources & prompts ---------------------------------------------------

const RESOURCES = [
  {
    uri: "taskmanager://boards",
    name: "Boards",
    description: "All boards with task counts",
    mimeType: "application/json",
  },
  {
    uri: "taskmanager://active-timer",
    name: "Active timer",
    description: "The task currently being timed, if any",
    mimeType: "application/json",
  },
];

const RESOURCE_TEMPLATES = [
  {
    uriTemplate: "taskmanager://board/{board_id}",
    name: "Board",
    description: "One board with its columns and tasks",
    mimeType: "application/json",
  },
  {
    uriTemplate: "taskmanager://task/{task_id}",
    name: "Task",
    description: "One task with links and time entries",
    mimeType: "application/json",
  },
];

const RESOURCE_TOOL: Record<string, string> = {
  "taskmanager://boards": "list_boards",
  "taskmanager://active-timer": "get_active_timer",
};

const PROMPTS = [
  {
    name: "daily_standup",
    description: "Morning briefing: what's in progress, queued, and tracked recently.",
    arguments: [],
  },
  {
    name: "weekly_review",
    description: "Review the past week: time per board/task, what moved to Done, what is stuck.",
    arguments: [],
  },
  {
    name: "plan_my_day",
    description: "Suggest a realistic plan for today from open tasks and recent time tracking.",
    arguments: [
      { name: "hours", description: "Hours available today (default 6)", required: false },
    ],
  },
  {
    name: "break_down_goal",
    description: "Break a goal into concrete tasks and add them to a board.",
    arguments: [
      { name: "goal", description: "What you want to achieve", required: true },
      { name: "board", description: "Board name or id (optional)", required: false },
    ],
  },
];

function promptText(name: string, args: Record<string, string>): string {
  if (name === "daily_standup") {
    return (
      "Prepare my daily standup. Use list_boards and get_board to review my boards, get_active_timer for current work, " +
      "and get_timesheet for yesterday and today. Summarise: (1) done recently, (2) in progress, (3) next up, (4) blockers (tasks with 'blocks' links). Keep it short."
    );
  }
  if (name === "weekly_review") {
    return (
      "Prepare my weekly review. Use get_timesheet for the last 7 days and list_boards + get_board (detail='summary') for current state. Also call get_report for budgets that are nearly used up; it is part of Pro, so if it answers plan_required just skip that part. " +
      "Summarise: (1) time per board and top tasks, (2) what reached the last column, (3) tasks that look stuck (no time tracked, 'blocks' links), (4) one suggestion for next week. Keep it concise."
    );
  }
  if (name === "plan_my_day") {
    const hours = Number(args.hours) > 0 ? Number(args.hours) : 6;
    return (
      `Plan my day for about ${hours} hours. Use get_active_timer, list_boards and get_board (detail='summary') to find open tasks, ` +
      "and get_timesheet for recent effort. Call get_report too (part of Pro: if it answers plan_required, skip budgets): if a budget is at 80% or more (ratio >= 0.8), mention it first " +
      "(e.g. 'Acme: 6 h left this month') and weigh it in the plan. Propose an ordered list of 3-6 tasks with rough time boxes, " +
      "respecting 'blocks' links. Do not change anything until I confirm."
    );
  }
  if (name === "break_down_goal") {
    if (!args.goal) throw new RpcError(-32602, "Missing required argument: goal");
    return (
      `Break this goal into 3-10 concrete, actionable tasks: "${args.goal}".\n` +
      (args.board
        ? `Use the board "${args.board}" (look it up with list_boards).`
        : "Pick the most fitting board with list_boards, or create one with create_board.") +
      " Check search_tasks first to avoid duplicates, then add the tasks with bulk_create_tasks and link dependencies with link_tasks."
    );
  }
  throw new RpcError(-32602, `Unknown prompt: ${name}`);
}

// ---- Dispatch --------------------------------------------------------------

function visibleTools(p: ApiPrincipal, env: Env): Tool[] {
  // Key scopes narrow by what the key may do; the role narrows by what the person may do;
  // a feature held back by a switch (lib/flags.ts) is not there at all.
  return TOOLS.filter((t) => (!t.enabled || t.enabled(env)) && p.scopes.has(t.scope) && (!t.action || can(p, t.action)));
}

export { AUDIT_RETENTION_DAYS } from "../lib/retention.ts";

/** What the activity log keeps of a refused call: a code or the HTTP status, no text. */
function auditError(e: HttpError): string {
  return e.code ?? `HTTP ${e.status}`;
}

/**
 * Records a tool call (name + outcome only; arguments are never stored) and drops this
 * login's entries older than AUDIT_RETENTION_DAYS (no cron needed; the user + time
 * index makes it cheap).
 */
function audit(
  env: Env,
  p: ApiPrincipal,
  tool: string,
  ok: boolean,
  error?: string,
  ctx?: ExecutionContext,
) {
  const cutoff = auditCutoff();
  const pIns = env.DB.batch([
    env.DB.prepare(
      "INSERT INTO mcp_audit_log (id, user_id, source, credential, tool, ok, error) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).bind(newId(), p.actorId, p.source, p.credential, tool, ok ? 1 : 0, error?.slice(0, 300) ?? null),
    env.DB.prepare("DELETE FROM mcp_audit_log WHERE user_id = ? AND created_at < ?").bind(p.actorId, cutoff),
  ])
    .catch((e) => console.error("audit log failure:", e));

  if (ctx) ctx.waitUntil(pIns);
}

async function runTool(
  tool: Tool,
  args: Record<string, unknown>,
  env: Env,
  p: ApiPrincipal,
  ctx?: ExecutionContext,
) {
  try {
    // Read-only until the owner confirms their email (verification.ts), as over REST.
    if (tool.scope !== "read" && !mcpCallOpen(tool.name, args)) requireWritable(env, p);
    const result = await tool.handler(args, { env, who: p, userId: p.accountId, actorId: p.actorId });
    audit(env, p, tool.name, true, undefined, ctx);
    // Agents mostly change tasks, and timer/time-entry tools change time; client tools
    // change names and rates everywhere (as the REST client routes do).
    if (tool.scope !== "read") {
      notifyUser(env, ctx, p.accountId, null, /client/.test(tool.name) ? ["board", "time", "account"] : ["board", "time"]);
    }
    // Compact: the indented form was ~60% more bytes and model tokens for the same data.
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  } catch (e) {
    if (e instanceof HttpError) {
      // The log keeps a category, not the message: messages can echo what was sent
      // (a column or person name), and arguments are never stored.
      audit(env, p, tool.name, false, auditError(e), ctx);
      return { isError: true, content: [{ type: "text", text: `Error: ${e.message}` }] };
    }
    console.error("MCP tool failure:", tool.name, e);
    reportError(e, `mcp-tool:${tool.name}`);
    audit(env, p, tool.name, false, "internal error", ctx);
    return { isError: true, content: [{ type: "text", text: "Error: internal server error" }] };
  }
}

async function dispatch(
  msg: RpcMessage,
  env: Env,
  p: ApiPrincipal,
  ctx?: ExecutionContext,
): Promise<unknown> {
  const params = msg.params ?? {};
  switch (msg.method) {
    case "initialize": {
      const requested = String(params.protocolVersion ?? "");
      return {
        protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0],
        capabilities: { tools: {}, resources: {}, prompts: {} },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      };
    }
    case "ping":
      return {};
    case "tools/list":
      return {
        tools: visibleTools(p, env).map(({ name, title, description, inputSchema, annotations }) => ({
          name,
          title: title ?? humanize(name),
          description,
          inputSchema,
          // Everything here stays inside the user's own task data.
          annotations: { openWorldHint: false, ...annotations },
        })),
      };
    case "tools/call": {
      const tool = visibleTools(p, env).find((t) => t.name === params.name);
      if (!tool) throw new RpcError(-32602, `Unknown tool: ${params.name}`);
      return runTool(tool, params.arguments ?? {}, env, p, ctx);
    }
    case "resources/list":
      return {
        resources: p.scopes.has("read")
          ? RESOURCES.filter((r) => visibleTools(p, env).some((t) => t.name === RESOURCE_TOOL[r.uri]))
          : [],
      };
    case "resources/read": {
      const uri = String(params.uri);
      let toolName = RESOURCE_TOOL[uri];
      let toolArgs: Record<string, unknown> = {};
      const m = /^taskmanager:\/\/(board|task)\/([^/?#]+)$/.exec(uri);
      if (m) {
        toolName = m[1] === "board" ? "get_board" : "get_task";
        toolArgs = m[1] === "board" ? { board_id: m[2] } : { task_id: m[2] };
      }
      const tool = visibleTools(p, env).find((t) => t.name === toolName);
      if (!tool || !p.scopes.has("read")) {
        throw new RpcError(-32002, `Resource not found: ${params.uri}`);
      }
      let data: unknown;
      try {
        data = await tool.handler(toolArgs, { env, who: p, userId: p.accountId, actorId: p.actorId });
        audit(env, p, tool.name, true, undefined, ctx);
      } catch (e) {
        // Reads through resources show in the activity log like tool calls.
        audit(env, p, tool.name, false, e instanceof HttpError ? auditError(e) : "internal error", ctx);
        throw e;
      }
      return {
        contents: [
          { uri: params.uri, mimeType: "application/json", text: JSON.stringify(data) },
        ],
      };
    }
    case "resources/templates/list":
      return { resourceTemplates: p.scopes.has("read") ? RESOURCE_TEMPLATES : [] };
    case "prompts/list":
      return { prompts: PROMPTS };
    case "prompts/get":
      return {
        messages: [
          {
            role: "user",
            content: { type: "text", text: promptText(String(params.name), params.arguments ?? {}) },
          },
        ],
      };
    default:
      throw new RpcError(-32601, `Method not found: ${msg.method}`);
  }
}

async function handleMessage(
  msg: RpcMessage,
  env: Env,
  p: ApiPrincipal,
  ctx?: ExecutionContext,
) {
  const isNotification = msg.id === undefined;
  if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return isNotification
      ? null
      : { jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32600, message: "Invalid request" } };
  }
  try {
    const result = await dispatch(msg, env, p, ctx);
    return isNotification ? null : { jsonrpc: "2.0", id: msg.id, result };
  } catch (e) {
    if (isNotification) return null;
    if (e instanceof RpcError) {
      return { jsonrpc: "2.0", id: msg.id, error: { code: e.code, message: e.message } };
    }
    if (e instanceof HttpError) {
      return { jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: e.message } };
    }
    console.error("MCP error:", e);
    reportError(e, "mcp-rpc");
    return { jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "Internal error" } };
  }
}

export async function handleMcp(
  req: Request,
  env: Env,
  ctx?: ExecutionContext,
): Promise<Response> {
  const origin = allowedOrigin(req, env);
  if (origin === "") return plain(403, { error: "Origin not allowed" });
  const cors = corsHeaders(origin);

  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "POST") {
    return plain(405, { error: "Method not allowed" }, { ...cors, allow: "POST, OPTIONS" });
  }

  // Pre-auth IP rate limiter: shields D1 database from volumetric unauthenticated scans
  const ip = clientIp(req);
  if (!(await allow(env.MCP_LIMITER, `mcp:ip:${ip}`))) {
    await req.body?.cancel().catch(() => undefined);
    return plain(429, { error: "Too many requests, slow down" }, { ...cors, "retry-after": "60" });
  }

  // Authenticate key/token
  const principal = await authenticateApiKey(req, env, ctx);
  if (!principal) {
    await req.body?.cancel().catch(() => undefined); // discard the unread body (never buffer it)
    if (!(await allow(env.MCP_LIMITER, `fail:${ip}`))) {
      return plain(429, { error: "Too many requests, slow down" }, { ...cors, "retry-after": "60" });
    }
    return plain(401, { error: "Invalid or missing API key" }, {
      ...cors,
      "www-authenticate": mcpChallenge(req),
    });
  }

  // User-scoped rate limit
  if (!(await allow(env.MCP_LIMITER, `user:${principal.actorId}`))) {
    await req.body?.cancel().catch(() => undefined);
    return plain(429, { error: "Too many requests, slow down" }, { ...cors, "retry-after": "60" });
  }

  let body: unknown;
  try {
    body = JSON.parse(await readBodyText(req, MCP_MAX_BODY_BYTES));
  } catch (e) {
    if (e instanceof HttpError && e.status === 413) {
      return plain(413, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request is too large" } }, cors);
    }
    return plain(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, cors);
  }

  // Like the REST API: until this login accepts the current Terms, nothing that reads
  // or writes account data runs (connecting and listing still work, so the assistant
  // can show why). A notification (no id) gets no reply, as JSON-RPC requires.
  const termsPending = termsPendingFor(env, principal) !== null;
  const DATA_METHODS = new Set(["tools/call", "resources/read", "prompts/get"]);
  const handle = (m: RpcMessage) =>
    termsPending && DATA_METHODS.has(m?.method ?? "")
      ? Promise.resolve(
          m.id === undefined
            ? null
            : {
                jsonrpc: "2.0",
                id: m.id,
                error: { code: -32001, message: "Open the app and accept the updated Terms of Service to continue" },
              },
        )
      : handleMessage(m, env, principal, ctx);

  if (Array.isArray(body)) {
    // The request was charged once above; every further tools/call in a batch is charged
    // too, so a batch of 15 cannot do 15 times the work of one request.
    const charged = async (m: RpcMessage, first: boolean) => {
      if (!DATA_METHODS.has(m?.method ?? "") || first) return handle(m);
      if (await allow(env.MCP_LIMITER, `user:${principal.actorId}`)) return handle(m);
      return m.id === undefined ? null : { jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "Too many requests, slow down" } };
    };
    let firstCall = true;
    // Clamped batch size to prevent CPU/memory exhaustion
    if (body.length === 0 || body.length > 15) {
      return plain(400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid batch (max 15 items)" } }, cors);
    }
    // Bounded concurrency pool (max 4 concurrent handlers) to avoid DB lock contention
    const concurrency = 4;
    const out: unknown[] = new Array(body.length);
    let idx = 0;
    const workers = Array.from({ length: Math.min(concurrency, body.length) }, async () => {
      while (idx < body.length) {
        const i = idx++;
        const m = body[i] as RpcMessage;
        const isFirst = firstCall && DATA_METHODS.has(m?.method ?? "");
        if (isFirst) firstCall = false;
        out[i] = await charged(m, isFirst);
      }
    });
    await Promise.all(workers);
    const filtered = out.filter(Boolean);
    return filtered.length ? plain(200, filtered, cors) : new Response(null, { status: 202, headers: cors });
  }

  const res = await handle(body as RpcMessage);
  return res ? plain(200, res, cors) : new Response(null, { status: 202, headers: cors });
}
