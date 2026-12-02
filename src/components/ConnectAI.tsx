import React, { useEffect, useId, useRef, useState } from "react";

import { api, type OAuthGrant } from "../api.ts";

// "Connect your AI assistant". The main path is a setup prompt: the person
// pastes it into their agent, which adds our remote MCP server itself and
// signs in with OAuth (no API key in the chat), like Sentry's onboarding.
// One-click links for Cursor and VS Code, the URL for chat apps, and the
// API-key snippets under "Advanced". The window notices when a client
// connects (polls /api/oauth/grants while waiting).
//
// Client commands checked against their docs (Dec 2026): Claude Code
// `claude mcp add --transport http`, Codex `codex mcp add --url` + `login`,
// Gemini CLI `gemini mcp add --transport http`, Cursor install links
// (base64 config), VS Code `vscode:mcp/install?{json}`.

const KEY_PLACEHOLDER = "tm_…";
/** Product name shown to the agent, and the MCP server name in configs. */
export const BRAND = "NayFlow";
export const SERVER_NAME = "nayflow";

/** The prompt that makes an agent connect itself. Keep in sync with the commands above. */
export function setupPrompt(url: string): string {
  return `Connect yourself to ${BRAND}, my task board and time tracker, through its remote MCP server:

  URL: ${url}
  Server name: ${SERVER_NAME}
  Transport: streamable HTTP. Sign-in is OAuth in my browser; no API key.

1. Work out which app you are running in and add the server at user level (so it works in every project), keeping any servers already configured. If "${SERVER_NAME}" already exists, leave it.
   - Claude Code: run  claude mcp add --transport http --scope user ${SERVER_NAME} ${url}
   - Codex CLI: run  codex mcp add ${SERVER_NAME} --url ${url}  then  codex mcp login ${SERVER_NAME}
   - Gemini CLI: run  gemini mcp add --transport http --scope user ${SERVER_NAME} ${url}
   - Cursor: in ~/.cursor/mcp.json under "mcpServers" add  "${SERVER_NAME}": { "url": "${url}" }
   - VS Code (Copilot): in the user mcp.json (command "MCP: Open User Configuration") under "servers" add  "${SERVER_NAME}": { "type": "http", "url": "${url}" }
   - Windsurf: in ~/.codeium/windsurf/mcp_config.json under "mcpServers" add  "${SERVER_NAME}": { "serverUrl": "${url}" }
   - Any other app: use its own way to add a remote MCP server with this URL.
   If you cannot change your own settings (for example in a web chat like claude.ai or ChatGPT), stop and tell me to add a custom connector with the URL above in the app's settings.
2. Tell me exactly what to do next: usually restart the app or start a new session, then sign in to ${BRAND} in the browser window that opens (Claude Code: /mcp, pick ${SERVER_NAME}, Authenticate; Gemini CLI: /mcp auth ${SERVER_NAME}). Never ask for my password in the chat.
3. Once connected, call list_boards and tell me which boards you can see.`;
}

/** Cursor's install link: name + base64 JSON config. */
function cursorLink(url: string): string {
  const config = btoa(JSON.stringify({ url }));
  return `cursor://anysphere.cursor-deeplink/mcp/install?name=${SERVER_NAME}&config=${encodeURIComponent(config)}`;
}

/** VS Code's install link: URL-encoded JSON with the server name. */
function vscodeLink(url: string): string {
  return `vscode:mcp/install?${encodeURIComponent(JSON.stringify({ name: SERVER_NAME, type: "http", url }))}`;
}

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);

interface CopyBlockProps {
  label: string;
  text: string;
  /** What is copied, for the button's accessible name, e.g. "MCP URL". */
  what: string;
}

function CopyBlock({ label, text, what }: CopyBlockProps) {
  const preRef = useRef<HTMLPreElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const [state, setState] = useState<"idle" | "copied" | "manual">("idle");

  useEffect(() => () => window.clearTimeout(timer.current), []);

  function selectText() {
    const pre = preRef.current;
    const sel = window.getSelection();
    if (!pre || !sel) return;
    const range = document.createRange();
    range.selectNodeContents(pre);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  async function copy() {
    window.clearTimeout(timer.current);
    try {
      if (!navigator.clipboard?.writeText) throw new Error("no clipboard");
      await navigator.clipboard.writeText(text);
      setState("copied");
      timer.current = window.setTimeout(() => setState("idle"), 2000);
    } catch {
      selectText();
      setState("manual");
      timer.current = window.setTimeout(() => setState("idle"), 6000);
    }
  }

  return (
    <div className="int-snippet">
      <div className="int-snippet-head">
        <span className="int-snippet-label">{label}</span>
        <span className="int-snippet-status" role="status">
          {state === "manual" ? `Press ${isMac ? "⌘C" : "Ctrl+C"}` : ""}
        </span>
        <button type="button" className="btn ghost sm int-copy" onClick={copy} aria-label={`Copy ${what}`}>
          {state === "copied" ? "Copied!" : "Copy"}
        </button>
      </div>
      <pre className="int-code" ref={preRef} tabIndex={0} aria-label={label}>
        {text}
      </pre>
    </div>
  );
}

type TabId = "claude-code" | "json" | "stdio";

const TABS: { id: TabId; label: string }[] = [
  { id: "claude-code", label: "Claude Code" },
  { id: "json", label: "Cursor · Windsurf" },
  { id: "stdio", label: "stdio-only" },
];

/** How long the window keeps looking for a new connection after a copy. */
const WATCH_MS = 15 * 60_000;
const POLL_MS = 4000;

type Watch =
  | { state: "idle" }
  | { state: "waiting" }
  | { state: "connected"; clientName: string }
  | { state: "timeout" };

/** What we have seen of each client: a new sign-in changes it. */
function seen(grants: OAuthGrant[]): Map<string, string> {
  return new Map(grants.map((g) => [g.client_id, g.signed_in_at ?? g.connected_at]));
}

/**
 * After the prompt is copied, polls the connected apps until a client signs
 * in (a new app, or a new sign-in of a known one) or the time runs out.
 */
export function useConnectionWatch(onConnected: () => void) {
  const [watch, setWatch] = useState<Watch>({ state: "idle" });
  const baseline = useRef<Map<string, string> | null>(null);
  const done = useRef(onConnected);
  done.current = onConnected;

  async function start() {
    if (watch.state === "waiting") return;
    try {
      baseline.current = seen((await api.listGrants()).grants);
    } catch {
      // Without a baseline every existing app would look new: take it on the next tick.
      baseline.current = null;
    }
    setWatch({ state: "waiting" });
  }

  useEffect(() => {
    if (watch.state !== "waiting") return;
    const until = Date.now() + WATCH_MS;
    let stopped = false;
    async function check() {
      if (stopped) return;
      if (Date.now() > until) {
        setWatch({ state: "timeout" });
        return;
      }
      try {
        const { grants } = await api.listGrants();
        if (!baseline.current) {
          baseline.current = seen(grants);
          return;
        }
        const before = baseline.current;
        const fresh = grants.find((g) => before.get(g.client_id) !== (g.signed_in_at ?? g.connected_at));
        if (fresh && !stopped) {
          stopped = true;
          setWatch({ state: "connected", clientName: fresh.client_name });
          done.current();
        }
      } catch {
        /* transient; the next tick retries */
      }
    }
    const id = window.setInterval(() => void check(), POLL_MS);
    // Back from the agent's window: check at once instead of waiting a tick.
    const onVisible = () => {
      if (document.visibilityState === "visible") void check();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [watch.state]);

  return { watch, start };
}

/** The setup prompt: one big copy button, the text behind a disclosure. */
export function SetupPrompt({ text, onCopied }: { text: string; onCopied: () => void }) {
  const [copied, setCopied] = useState(false);
  const [manual, setManual] = useState(false);
  const [open, setOpen] = useState(false);
  const preRef = useRef<HTMLPreElement>(null);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  async function copy() {
    window.clearTimeout(timer.current);
    try {
      if (!navigator.clipboard?.writeText) throw new Error("no clipboard");
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setManual(false);
      timer.current = window.setTimeout(() => setCopied(false), 2500);
    } catch {
      // No clipboard access: open the text, selected for a manual copy.
      setOpen(true);
      setManual(true);
      timer.current = window.setTimeout(() => {
        const pre = preRef.current;
        const sel = window.getSelection();
        if (!pre || !sel) return;
        const range = document.createRange();
        range.selectNodeContents(pre);
        sel.removeAllRanges();
        sel.addRange(range);
      });
    }
    onCopied();
  }

  return (
    <div className="int-setup">
      <div className="int-setup-row">
        <button type="button" className="btn primary" onClick={() => void copy()}>
          {copied ? "Copied! Paste it to your agent" : "Copy setup prompt"}
        </button>
        {manual && (
          <span className="muted small" role="status">
            Press {isMac ? "⌘C" : "Ctrl+C"} to copy the selected text.
          </span>
        )}
      </div>
      <details open={open} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
        <summary className="small">Show the prompt</summary>
        <pre className="int-code" ref={preRef} tabIndex={0} aria-label="Setup prompt">
          {text}
        </pre>
      </details>
    </div>
  );
}

export function WatchStatus({ watch, onRetry }: { watch: Watch; onRetry: () => void }) {
  if (watch.state === "idle") return null;
  if (watch.state === "connected") {
    return (
      <p className="int-status ok" role="status">
        ✓ {watch.clientName} is connected. Ask it what is on your boards.
      </p>
    );
  }
  if (watch.state === "timeout") {
    return (
      <p className="int-status" role="status">
        No new connection yet. If your agent asked you to restart or sign in, do that, then{" "}
        <button type="button" className="link" onClick={onRetry}>
          check again
        </button>
        .
      </p>
    );
  }
  return (
    <p className="int-status" role="status">
      <span className="spinner sm" aria-hidden="true" />
      <span>
        Waiting for your agent to connect… Sign in when a {BRAND} window opens.
      </span>
    </p>
  );
}

interface ConnectAIProps {
  origin: string;
  /** Key created in this session (shown once), or null. */
  newKey: string | null;
  isViewer: boolean;
  /** A client signed in while the window was watching: refresh the lists. */
  onConnected?: () => void;
}

export function ConnectAI({ origin, newKey, isViewer, onConnected }: ConnectAIProps) {
  const uid = useId();
  const [tab, setTab] = useState<TabId>("claude-code");
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const { watch, start } = useConnectionWatch(() => onConnected?.());

  const url = `${origin}/mcp`;
  const key = newKey ?? KEY_PLACEHOLDER;

  const commandText = `claude mcp add --transport http ${SERVER_NAME} ${url} --header "Authorization: Bearer ${key}"`;
  const jsonText = JSON.stringify(
    { mcpServers: { [SERVER_NAME]: { url, headers: { Authorization: `Bearer ${key}` } } } },
    null,
    2,
  );
  const stdioText = JSON.stringify(
    {
      mcpServers: {
        [SERVER_NAME]: {
          command: "node",
          args: ["/absolute/path/to/scripts/mcp-stdio-bridge.mjs"],
          env: { TASK_MANAGER_MCP_URL: url, TASK_MANAGER_API_KEY: key },
        },
      },
    },
    null,
    2,
  );

  function onTabKey(e: React.KeyboardEvent, index: number) {
    let next = index;
    if (e.key === "ArrowRight") next = (index + 1) % TABS.length;
    else if (e.key === "ArrowLeft") next = (index - 1 + TABS.length) % TABS.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = TABS.length - 1;
    else return;
    e.preventDefault();
    setTab(TABS[next].id);
    tabRefs.current[TABS[next].id]?.focus();
  }

  return (
    <section className="int-card">
      <h2>Connect your AI assistant</h2>
      <p className="muted">
        Let Claude, ChatGPT, Gemini, Cursor or any MCP client read and manage your boards, tasks and timers.
      </p>
      {isViewer && (
        <p className="int-note">Your role is read-only: the assistant can read but not change anything.</p>
      )}

      <h3 className="int-step">Agents: Claude Code, Codex, Gemini CLI, Cursor, VS Code</h3>
      <p>Copy this prompt and paste it to your agent. It adds {BRAND} by itself; you only sign in.</p>
      <SetupPrompt text={setupPrompt(url)} onCopied={() => void start()} />
      <WatchStatus watch={watch} onRetry={() => void start()} />
      <p className="small muted">
        Or install in one click:{" "}
        <a href={cursorLink(url)} onClick={() => void start()}>
          Add to Cursor
        </a>
        {" · "}
        <a href={vscodeLink(url)} onClick={() => void start()}>
          Add to VS Code
        </a>
      </p>

      <h3 className="int-step">Chat apps: claude.ai, ChatGPT</h3>
      <p>
        Add a custom connector with this URL in the app&apos;s settings (Claude: Settings → Connectors), then sign in
        with your {BRAND} account.
      </p>
      <CopyBlock label="MCP URL" what="MCP URL" text={url} />

      <details className="int-advanced">
        <summary>Advanced: connect with an API key</summary>
        <p className="muted small">For clients without OAuth sign-in, scripts and CI. Create a key below; it is shown once.</p>
        <div className="int-seg" role="tablist" aria-label="AI client">
          {TABS.map((t, i) => (
            <button
              key={t.id}
              role="tab"
              id={`${uid}-tab-${t.id}`}
              aria-selected={tab === t.id}
              aria-controls={`${uid}-panel-${t.id}`}
              tabIndex={tab === t.id ? 0 : -1}
              ref={(el) => {
                tabRefs.current[t.id] = el;
              }}
              className={`int-seg-btn${tab === t.id ? " active" : ""}`}
              onClick={() => setTab(t.id)}
              onKeyDown={(e) => onTabKey(e, i)}
            >
              {t.label}
            </button>
          ))}
        </div>
        <div role="tabpanel" id={`${uid}-panel-${tab}`} aria-labelledby={`${uid}-tab-${tab}`}>
          {tab === "claude-code" && <CopyBlock label="Terminal" what="claude mcp add command" text={commandText} />}
          {tab === "json" && (
            <>
              <p className="small">
                If your client names the URL field differently (for example <code>serverUrl</code>), keep the value.
              </p>
              <CopyBlock label="mcpServers JSON" what="mcpServers JSON config" text={jsonText} />
            </>
          )}
          {tab === "stdio" && (
            <>
              <p className="small">
                For clients that can only start a local command: <code>scripts/mcp-stdio-bridge.mjs</code> from the
                repository (Node 18+). Use its absolute path on your machine.
              </p>
              <CopyBlock label="stdio JSON" what="stdio bridge JSON config" text={stdioText} />
            </>
          )}
          <p className="muted small">
            {newKey ? "The snippet uses the key you just created." : "Until you create a key, the snippet has a placeholder."}
          </p>
        </div>
      </details>

      <p className="muted small">
        Your assistant gets {BRAND}&apos;s usage instructions automatically when it connects. Clients that support MCP
        prompts also get <code>daily_standup</code>, <code>weekly_review</code>, <code>plan_my_day</code> and{" "}
        <code>break_down_goal</code>.
      </p>
    </section>
  );
}
