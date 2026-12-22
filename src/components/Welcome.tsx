import { serverOrigin } from "../host.ts";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useAuth } from "../auth.tsx";
import { api, ApiError } from "../api.ts";
import { notifyLocal } from "../live.ts";
import { usePerms } from "../permissions.ts";
import { BRAND, SetupPrompt, setupPrompt, useConnectionWatch, WatchStatus } from "./ConnectAI.tsx";
import { PERMISSIONS_EVENT } from "../api.ts";
import { Raccoon } from "./Raccoon.tsx";
import { Segmented } from "./Segmented.tsx";
import { getSkin, getThemeMode, setSkin, setThemeMode, type Skin, type ThemeMode } from "../theme.ts";
import { AVATARS, type AvatarKey } from "../../shared/avatars.ts";
import { Avatar } from "../people.tsx";

/**
 * First-run welcome for a new login (User.onboarding_pending). An owner gets:
 * hello with the AI assistant first (the main thing Naykit adds, so it comes
 * before anything skippable), then the look of the app, then a first task. A
 * member or viewer joins a team instead: hello with their name, avatar and
 * look, then the assistant. Not connecting now is fine: AiNudge on the board
 * offers it again. Every step can be skipped;
 * finishing or skipping is stored on the server, so it shows once per login,
 * on any device. The board carries a "Getting started" checklist for the rest.
 */
export function Welcome() {
  const { user, finishOnboarding } = useAuth();
  const { canEdit } = usePerms();
  const joined = user?.role !== "owner";
  type Step = "hello" | "ai" | "look" | "task";
  const steps: Step[] = joined ? ["hello", "ai"] : canEdit ? ["ai", "look", "task"] : ["ai", "look"];
  const [step, setStep] = useState<Step>(steps[0]);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { watch, start } = useConnectionWatch(() => undefined);
  const input = useRef<HTMLInputElement>(null);
  const url = `${serverOrigin()}/mcp`;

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
    const i = steps.indexOf(step);
    if (i + 1 < steps.length) setStep(steps[i + 1]);
    else void done();
  }
  const isLast = steps.indexOf(step) === steps.length - 1;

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
          Step {steps.indexOf(step) + 1} of {steps.length}
        </p>

        {step === "hello" ? (
          <JoinedHello teamOf={user?.account_email ?? "your team"} onNext={next} onSkip={() => void done()} busy={busy} />
        ) : step === "look" ? (
          <OwnerLook onNext={next} onSkip={() => void done()} busy={busy} isLast={isLast} />
        ) : step === "ai" ? (
          <>
            {joined ? (
              <h2 id="welcome-title">Connect your AI assistant</h2>
            ) : (
              <div className="welcome-hello">
                <Raccoon pose="wave" size={104} />
                <div>
                  <h2 id="welcome-title">Hi, welcome to {BRAND}!</h2>
                  <p>Your tasks and hours in one place, kept up to date by your AI assistant.</p>
                </div>
              </div>
            )}
            <h3 className="welcome-sub">Connect your assistant first</h3>
            <p>
              It is what makes {BRAND} different: tell it what you did and it creates and moves tasks, logs time and
              plans your day.
            </p>
            <p className="muted">
              Copy this prompt and paste it to Claude Code, Codex, Gemini CLI, Cursor or another agent. It connects
              itself; you only sign in. Using claude.ai or ChatGPT? Settings → Integrations shows how.
            </p>
            <SetupPrompt text={setupPrompt(url)} onCopied={() => void start()} />
            <WatchStatus watch={watch} onRetry={() => void start()} />
            <div className="welcome-actions">
              {watch.state !== "connected" && (
                <button type="button" className="btn ghost" onClick={next} disabled={busy}>
                  Later
                </button>
              )}
              <button type="button" className="btn primary" onClick={next} disabled={busy}>
                {isLast ? "Done" : "Next"}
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

/** Theme and style, applied at once (Settings -> Appearance has the same). */
function LookPicker() {
  const [mode, setMode] = useState<ThemeMode>(getThemeMode());
  const [skin, setSkinState] = useState<Skin>(getSkin());
  return (
    <>
      <h3 className="welcome-sub">Pick a look</h3>
      <div className="theme-options">
        <Segmented
          label="Theme"
          value={mode}
          options={[
            { id: "light", label: "Light" },
            { id: "dark", label: "Dark" },
            { id: "system", label: "System" },
          ]}
          onChange={(id) => {
            setMode(id);
            setThemeMode(id);
          }}
        />
        <Segmented
          label="Style"
          value={skin}
          options={[
            { id: "default", label: "Classic" },
            { id: "glass", label: "Liquid Glass" },
          ]}
          onChange={(id) => {
            setSkinState(id);
            setSkin(id);
          }}
        />
      </div>
      <p className="muted small">You can change it any time in Settings → Appearance.</p>
    </>
  );
}

/** Owner, step 2: the look of the app. */
function OwnerLook({ onNext, onSkip, busy, isLast }: { onNext: () => void; onSkip: () => void; busy: boolean; isLast: boolean }) {
  return (
    <>
      <h2 id="welcome-title">Make it yours</h2>
      <LookPicker />
      <div className="welcome-actions">
        {!isLast && (
          <button type="button" className="btn ghost" onClick={onSkip} disabled={busy}>
            Skip the rest
          </button>
        )}
        <button type="button" className="btn primary" onClick={onNext} disabled={busy}>
          {isLast ? "Done" : "Next"}
        </button>
      </div>
    </>
  );
}

const QUICK_AVATARS: AvatarKey[] = ["fox", "cat", "panda", "owl", "frog", "octopus", "whale", "bee", "rocket", "star", "coffee", "palette"];

/** Member or viewer, step 1: you joined a team; a name and an avatar for your colleagues. */
function JoinedHello({
  teamOf,
  onNext,
  onSkip,
  busy,
}: {
  teamOf: string;
  onNext: () => void;
  onSkip: () => void;
  busy: boolean;
}) {
  const { user } = useAuth();
  const [name, setName] = useState(user?.display_name ?? "");
  const [avatar, setAvatar] = useState<AvatarKey | null>((user?.avatar as AvatarKey | null) ?? null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!user) return null;

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!name.trim() && !avatar) return onNext();
    setSaving(true);
    setError(null);
    try {
      await api.updateProfile({ display_name: name.trim() || null, avatar });
      window.dispatchEvent(new Event(PERMISSIONS_EVENT));
      onNext();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save");
      setSaving(false);
    }
  }

  return (
    <form onSubmit={save}>
      <div className="welcome-hello">
        <Raccoon pose="wave" size={112} />
        <div>
          <h2 id="welcome-title">Welcome to the team!</h2>
          <p>
            You have joined <strong>{teamOf}</strong>&apos;s account on {BRAND}. Tell your colleagues who you are:
          </p>
        </div>
      </div>
      <p className="muted small">
        Good to know: the account owner can see which task you are tracking and your tracked hours. Your
        teammates can see it too, unless the owner turned that off. Only what you track yourself is shown.
      </p>
      <div className="profile-row">
        <Avatar person={{ id: user.id, email: user.email, name: name.trim() || null, avatar, avatar_tone: user.avatar_tone }} size="lg" label="Your avatar" />
        <label className="field">
          <span>Your name</span>
          <input value={name} maxLength={40} placeholder="e.g. Anna" onChange={(e) => setName(e.target.value)} autoFocus />
        </label>
      </div>
      <div className="avatar-picker welcome-avatars" role="radiogroup" aria-label="Avatar">
        {QUICK_AVATARS.map((k) => (
          <button
            key={k}
            type="button"
            role="radio"
            aria-checked={avatar === k}
            aria-label={k}
            className={avatar === k ? "on" : undefined}
            onClick={() => setAvatar(avatar === k ? null : k)}
          >
            {AVATARS[k]}
          </button>
        ))}
      </div>
      <LookPicker />
      {error && <div className="auth-error">{error}</div>}
      <div className="welcome-actions">
        <button type="button" className="btn ghost" onClick={onSkip} disabled={busy || saving}>
          Skip the tour
        </button>
        <button type="submit" className="btn primary" disabled={busy || saving}>
          {saving ? "Saving…" : "Next"}
        </button>
      </div>
    </form>
  );
}

