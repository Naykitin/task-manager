import React, { useEffect, useId, useRef, useState } from "react";

// "Connect your AI assistant": per-client connection snippets (part 1) and a
// starter prompt to paste into the assistant (part 2). Tool names in the prompt
// mirror worker/mcp/tools.ts; keep them in sync when tools change.

const KEY_PLACEHOLDER = "tm_…";

/** Starter prompt. Must not contradict INSTRUCTIONS in worker/mcp/server.ts. */
export const STARTER_PROMPT = `You can use NayFlow through MCP: a Kanban task manager with a time tracker.

Tools:
- Boards and tasks: list_boards, get_board, search_tasks, get_task, create_board, update_board,
  create_column, update_column, move_column, create_task, bulk_create_tasks, update_task,
  move_task, bulk_move_tasks, link_tasks, unlink_tasks, add_checklist_items, update_checklist_item
- Timer and Pomodoro: get_active_timer, start_timer, stop_timer, get_pomodoro, start_pomodoro, pomodoro_action
- Timesheet: get_timesheet, add_time_entry, update_time_entry
- Clients: list_clients, create_client, update_client
- delete_* tools exist only if this connection was given the delete permission.

How to work:
- Start with list_boards for board ids. On big boards use get_board with detail='summary'.
- Columns can be referenced by name (e.g. "Done") once you know the board.
- Ask me before deleting anything or making bulk changes.
- Time can be logged after the fact (add_time_entry) and corrected (update_time_entry).
- Keep replies short and say exactly what you changed.`;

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

type TabId = "web" | "claude-code" | "json" | "stdio";

const TABS: { id: TabId; label: string }[] = [
  { id: "web", label: "Claude · ChatGPT" },
  { id: "claude-code", label: "Claude Code" },
  { id: "json", label: "Cursor · Windsurf" },
  { id: "stdio", label: "stdio-only" },
];

interface ConnectAIProps {
  origin: string;
  /** Key created in this session (shown once), or null. */
  newKey: string | null;
  isViewer: boolean;
}

export function ConnectAI({ origin, newKey, isViewer }: ConnectAIProps) {
  const uid = useId();
  const [tab, setTab] = useState<TabId>("web");
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  const url = `${origin}/mcp`;
  const key = newKey ?? KEY_PLACEHOLDER;

  const commandText = `claude mcp add --transport http nayflow ${url} --header "Authorization: Bearer ${key}"`;
  const jsonText = JSON.stringify(
    { mcpServers: { nayflow: { url, headers: { Authorization: `Bearer ${key}` } } } },
    null,
    2,
  );
  const stdioText = JSON.stringify(
    {
      mcpServers: {
        nayflow: {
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

  const usesKey = tab !== "web";

  return (
    <section className="int-card">
      <h2>Connect your AI assistant</h2>
      <p className="muted">
        NayFlow speaks MCP (Model Context Protocol), so an AI assistant can read and manage your boards, tasks and
        timers.
      </p>
      {isViewer && (
        <p className="int-note">
          Your role is read-only: the assistant can read but not change anything.
        </p>
      )}

      <h3 className="int-step">1. Connect</h3>
      <div className="int-seg" role="tablist" aria-label="AI client">
        {TABS.map((t, i) => (
          <button
            key={t.id}
            type="button"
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

      <div
        className="int-panel"
        role="tabpanel"
        id={`${uid}-panel-${tab}`}
        aria-labelledby={`${uid}-tab-${tab}`}
      >
        {tab === "web" && (
          <>
            <p>
              In your client&apos;s connector / MCP settings, add a custom connector (remote MCP server) with this URL.
              Sign in with your NayFlow account in the window that opens and choose the permissions. No API key is
              needed.
            </p>
            <CopyBlock label="MCP URL" what="MCP URL" text={url} />
          </>
        )}
        {tab === "claude-code" && (
          <>
            <p>
              Run this in a terminal. It registers NayFlow as an HTTP MCP server named <code>nayflow</code>. See the{" "}
              <a href="https://code.claude.com/docs/en/mcp" target="_blank" rel="noreferrer noopener">
                Claude Code MCP docs
              </a>
              .
            </p>
            <CopyBlock label="Terminal" what="claude mcp add command" text={commandText} />
          </>
        )}
        {tab === "json" && (
          <>
            <p>
              For Cursor, Windsurf and other clients with an <code>mcpServers</code> JSON config, add this entry. If
              your client names the URL field differently (for example <code>serverUrl</code>), keep the value.
            </p>
            <CopyBlock label="mcpServers JSON" what="mcpServers JSON config" text={jsonText} />
          </>
        )}
        {tab === "stdio" && (
          <>
            <p>
              For clients that can only start a local command, use the bridge script{" "}
              <code>scripts/mcp-stdio-bridge.mjs</code> from the NayFlow repository (Node 18+, or run{" "}
              <code>npm run mcp:bridge</code>). Replace the path with the absolute path on your machine.
            </p>
            <CopyBlock label="stdio JSON" what="stdio bridge JSON config" text={stdioText} />
          </>
        )}
        {usesKey && !newKey && (
          <p className="muted small">Create a key below; it&apos;s shown once. Until then the snippet has a placeholder.</p>
        )}
        {usesKey && newKey && (
          <p className="muted small">The snippet uses the key you just created.</p>
        )}
      </div>

      <h3 className="int-step">2. Tell your assistant how to use NayFlow</h3>
      <p>
        Paste this into a chat, the project instructions, or your custom instructions so the assistant knows what it
        can do.
      </p>
      <CopyBlock label="Starter prompt" what="starter prompt" text={STARTER_PROMPT} />
      <p className="muted small">
        The built-in MCP prompts (<code>daily_standup</code>, <code>weekly_review</code>, <code>plan_my_day</code>,{" "}
        <code>break_down_goal</code>) are available in clients that support MCP prompts.
      </p>
    </section>
  );
}
