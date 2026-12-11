import { useState } from "react";
import { api, ApiError } from "../api.ts";

const DISMISS_KEY = "verify-banner-dismissed";

function wasDismissed(): boolean {
  try {
    return sessionStorage.getItem(DISMISS_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * "Confirm your email" with a resend button, while the signed-in login has not
 * confirmed its address (User.email_verified === false; only sent while EMAIL_FLOWS
 * is on). Nothing is blocked yet; hiding it lasts until the tab closes.
 */
export function VerifyEmailBanner() {
  const [hidden, setHidden] = useState(wasDismissed);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  if (hidden) return null;

  async function resend() {
    setBusy(true);
    setMessage(null);
    try {
      const r = await api.resendVerification();
      setMessage(r.email_verified ? "Your email is already confirmed." : "Sent. Check your inbox for the link.");
    } catch (e) {
      setMessage(e instanceof ApiError ? e.message : "Could not send the email. Try again later.");
    } finally {
      setBusy(false);
    }
  }

  function dismiss() {
    try {
      sessionStorage.setItem(DISMISS_KEY, "1");
    } catch {
      /* storage unavailable: hidden for this view only */
    }
    setHidden(true);
  }

  return (
    <div className="verify-banner" role="status">
      <span className="verify-banner-text">
        {message ?? "Confirm your email: we sent you a link when you signed up."}
      </span>
      <button type="button" className="link" disabled={busy} onClick={resend}>
        {busy ? "Sending…" : "Resend link"}
      </button>
      <button type="button" className="icon-btn" aria-label="Hide" onClick={dismiss}>
        ✕
      </button>
    </div>
  );
}
