import { serverOrigin } from "../host.ts";
import { useEffect, useState } from "react";
import { api } from "../api.ts";
import { useAuth } from "../auth.tsx";
import { BRAND, SetupPrompt, setupPrompt, useConnectionWatch, WatchStatus } from "./ConnectAI.tsx";
import { Modal } from "./Modal.tsx";
import { Raccoon } from "./Raccoon.tsx";

const DISMISSED = "tm_ai_nudge_dismissed";

function dismissed(): boolean {
  try {
    return localStorage.getItem(DISMISSED) === "1";
  } catch {
    return false;
  }
}

/**
 * A quiet card above the board for whoever skipped connecting an AI assistant
 * in the welcome: it is the main thing Naykit adds. Shown until an assistant
 * is connected (an active API key or OAuth grant of this login) or the card is
 * closed (remembered on this device).
 */
export function AiNudge() {
  const { user } = useAuth();
  const [show, setShow] = useState(false);
  const [open, setOpen] = useState(false);
  const { watch, start } = useConnectionWatch(() => undefined);

  useEffect(() => {
    if (!user || user.onboarding_pending || user.role === "viewer" || dismissed()) return;
    let live = true;
    Promise.all([api.listApiKeys(), api.listGrants()])
      .then(([{ keys }, { grants }]) => {
        if (live && !keys.some((k) => !k.revoked_at) && grants.length === 0) setShow(true);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [user]);

  useEffect(() => {
    if (watch.state === "connected") setShow(false);
  }, [watch.state]);

  if (!show) return null;
  const close = () => {
    try {
      localStorage.setItem(DISMISSED, "1");
    } catch {
      // per-device convenience only
    }
    setShow(false);
  };

  return (
    <>
      <div className="ai-nudge" role="note">
        <Raccoon pose="laptop" size={56} />
        <div className="ai-nudge-text">
          <strong>Connect your AI assistant</strong>
          <span className="muted">It creates and moves tasks, logs time and plans your day: the best part of {BRAND}.</span>
        </div>
        <button type="button" className="btn primary sm" onClick={() => setOpen(true)}>
          Connect
        </button>
        <button type="button" className="icon-btn ai-nudge-close" aria-label="Hide this tip" onClick={close}>
          ✕
        </button>
      </div>
      {open && (
        <Modal title="Connect your AI assistant" onClose={() => setOpen(false)}>
          <p className="muted">
            Copy this prompt and paste it to Claude Code, Codex, Gemini CLI, Cursor or another agent. It connects itself;
            you only sign in. Using claude.ai or ChatGPT? Settings → Integrations shows how.
          </p>
          <SetupPrompt text={setupPrompt(`${serverOrigin()}/mcp`)} onCopied={() => void start()} />
          <WatchStatus watch={watch} onRetry={() => void start()} />
        </Modal>
      )}
    </>
  );
}
