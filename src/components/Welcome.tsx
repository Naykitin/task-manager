import { useEffect, useRef, useState, type FormEvent } from "react";
import { useAuth } from "../auth.tsx";
import { api, ApiError } from "../api.ts";
import { notifyLocal } from "../live.ts";
import { usePerms } from "../permissions.ts";
import { BRAND, SetupPrompt, setupPrompt, useConnectionWatch, WatchStatus } from "./ConnectAI.tsx";

/**
 * First-run welcome for a new login (User.onboarding_pending): connect an AI
 * assistant, then create a first task. Every step can be skipped; finishing or
 * skipping is stored on the server, so it shows once per login, on any device.
 * The board itself carries a "Getting started" checklist task for the rest.
 */
export function Welcome() {
  const { finishOnboarding } = useAuth();
  const { canEdit } = usePerms();
  const [step, setStep] = useState<"ai" | "task">("ai");
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { watch, start } = useConnectionWatch(() => undefined);
  const input = useRef<HTMLInputElement>(null);
  const url = `${window.location.origin}/mcp`;

  useEffect(() => {
    if (step === "task") input.current?.focus();
  }, [step]);

  async function done() {
    setBusy(true);
    try {
      await finishOnboarding();
    } catch {
      // Not worth blocking the app: it shows again next time.
      setBusy(false);
    }
  }

  function next() {
    if (canEdit) setStep("task");
    else void done();
  }

  async function createTask(e: FormEvent) {
    e.preventDefault();
    const name = title.trim();
    if (!name) return;
    setBusy(true);
    setError(null);
    try {
      // The first column of the first board ("To Do" on a new account).
      const { boards } = await api.listBoards();
      if (!boards.length) throw new Error("No board");
      const { board } = await api.getBoard(boards[0].id);
      const column = [...board.columns].sort((a, b) => a.position - b.position)[0];
      if (!column) throw new Error("No column");
      await api.createTask(column.id, name);
      notifyLocal(); // the board under this dialog shows it at once
      await finishOnboarding();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not create the task");
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop welcome-backdrop">
      <div className="modal welcome" role="dialog" aria-modal="true" aria-labelledby="welcome-title">
        <p className="welcome-progress muted small">
          Step {step === "ai" ? 1 : 2} of {canEdit ? 2 : 1}
        </p>

        {step === "ai" ? (
          <>
            <h2 id="welcome-title">Welcome to {BRAND}</h2>
            <p>
              {BRAND} works best with your AI assistant: it can plan your day, create and move tasks, and log time
              for you.
            </p>
            <h3 className="welcome-sub">Connect your assistant</h3>
            <p className="muted">
              Copy this prompt and paste it to Claude Code, Codex, Gemini CLI, Cursor or another agent. It connects
              itself; you only sign in. Using claude.ai or ChatGPT? Settings → Integrations shows how.
            </p>
            <SetupPrompt text={setupPrompt(url)} onCopied={() => void start()} />
            <WatchStatus watch={watch} onRetry={() => void start()} />
            <div className="welcome-actions">
              {watch.state !== "connected" && (
                <button type="button" className="btn ghost" onClick={next} disabled={busy}>
                  Skip for now
                </button>
              )}
              <button type="button" className="btn primary" onClick={next} disabled={busy}>
                {canEdit ? "Next" : "Done"}
              </button>
            </div>
          </>
        ) : (
          <form onSubmit={createTask}>
            <h2 id="welcome-title">Create your first task</h2>
            <p className="muted">
              Something you are working on this week. It goes to the first column of your board; start its
              timer from the card.
            </p>
            <label className="field">
              <span>Task</span>
              <input
                ref={input}
                value={title}
                maxLength={500}
                placeholder="e.g. Send the invoice to Acme"
                onChange={(e) => setTitle(e.target.value)}
              />
            </label>
            {error && <div className="auth-error">{error}</div>}
            <div className="welcome-actions">
              <button type="button" className="btn ghost" onClick={() => void done()} disabled={busy}>
                Skip
              </button>
              <button type="submit" className="btn primary" disabled={busy || !title.trim()}>
                {busy ? "Creating…" : "Create task"}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
