import { useState } from "react";
import { api, ApiError } from "../api.ts";

// /unsubscribe#<token>: the link at the bottom of a switchable email (security alerts,
// timer reminders, getting-started emails, budget alerts; worker/lib/notifications.ts). No sign-in needed. Opening the page
// changes nothing (link scanners open links): the person presses the button, which
// POSTs the token. The token sits in the fragment and is dropped from the address bar
// on load, like the /reset and /verify pages (EmailLinkPage.tsx).

const TOKEN_RE = /^(sec|timer|tips|budget)\.[A-Za-z0-9-]{1,64}\.[A-Za-z0-9_-]{43}$/;

const LABEL: Record<string, string> = {
  sec: "security alerts (new sign-ins, new AI apps, new API keys)",
  timer: "timer reminders (a timer still running)",
  tips: "getting-started emails (a welcome and one email with tips)",
  budget: "budget alerts (a budget at 80% or used up)",
};

export function isUnsubscribePage(): boolean {
  return location.pathname.replace(/\/+$/, "") === "/unsubscribe";
}

let captured: string | null | undefined;

/** The token from the fragment, read once per page load (StrictMode renders twice). */
function takeToken(): string | null {
  if (captured === undefined) {
    const raw = location.hash.replace(/^#/, "");
    captured = TOKEN_RE.test(raw) ? raw : null;
    if (location.hash) history.replaceState(null, "", location.pathname);
  }
  return captured;
}

export function UnsubscribePage() {
  const [token] = useState(takeToken);
  const [state, setState] = useState<"ask" | "working" | "done" | "failed">("ask");
  const [error, setError] = useState<string | null>(null);
  const label = token ? LABEL[token.split(".")[0]] : null;

  async function confirm() {
    if (!token) return;
    setState("working");
    setError(null);
    try {
      await api.unsubscribe(token);
      setState("done");
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Something went wrong. Please try again.");
      setState("failed");
    }
  }

  return (
    <div className="center-screen">
      <div className="auth-card">
        <div className="auth-brand">
          <img className="brand-logo" src="/icons/raccoon-head.svg" alt="" width="26" height="26" /> Naykit
        </div>
        {!token || !label ? (
          <>
            <h1 className="auth-title">This link does not work</h1>
            <p className="auth-sub">
              It may be incomplete. Open the link from the email again, or turn emails off in Settings &gt; Notifications.
            </p>
          </>
        ) : state === "done" ? (
          <>
            <h1 className="auth-title">Unsubscribed</h1>
            <p className="auth-sub">
              You will no longer get {label} by email. You can turn them back on in Settings &gt; Notifications.
            </p>
          </>
        ) : (
          <>
            <h1 className="auth-title">Unsubscribe?</h1>
            <p className="auth-sub">Stop getting {label} by email?</p>
            {error && <div className="auth-error">{error}</div>}
            <button className="btn primary block" type="button" disabled={state === "working"} onClick={() => void confirm()}>
              {state === "working" ? "Please wait…" : "Unsubscribe"}
            </button>
          </>
        )}
        <button className="btn ghost block" type="button" onClick={() => location.replace("/")}>
          Go to Naykit
        </button>
      </div>
    </div>
  );
}
