import { useState } from "react";
import type { User } from "../../shared/types.ts";
import { api, ApiError } from "../api.ts";

const DISMISS_KEY = "verify-banner-dismissed";
const DAY_MS = 86_400_000;

function wasDismissed(): boolean {
  try {
    return sessionStorage.getItem(DISMISS_KEY) === "1";
  } catch {
    return false;
  }
}

/** Whether the strip has anything to say to this login (fields only sent while EMAIL_FLOWS is on). */
export function needsVerifyBanner(user: User): boolean {
  return user.email_verified === false || user.read_only_unverified === true;
}

/** Whole days left until `deadline` (at least 1 while it is still ahead). */
function daysLeft(deadline: string): number | null {
  const ms = Date.parse(deadline) - Date.now();
  if (!Number.isFinite(ms)) return null;
  return Math.max(1, Math.ceil(ms / DAY_MS));
}

function text(user: User): string {
  const owner = user.role === "owner";
  if (user.read_only_unverified) {
    return owner
      ? "Your account is read-only until you confirm your email. Open the link we sent you, or resend it."
      : "This account is read-only until its owner confirms their email address. Your data is safe.";
  }
  const days = owner && user.verify_deadline ? daysLeft(user.verify_deadline) : null;
  if (days !== null) {
    return `Confirm your email within ${days} ${days === 1 ? "day" : "days"} to keep editing: we sent you a link when you signed up.`;
  }
  return "Confirm your email: we sent you a link when you signed up.";
}

/**
 * "Confirm your email" with a resend button (worker/verification.ts). While the owner
 * has not confirmed, it counts the days left; once the account is read-only it cannot
 * be hidden. Otherwise hiding it lasts until the tab closes.
 */
export function VerifyEmailBanner({ user }: { user: User }) {
  const [hidden, setHidden] = useState(wasDismissed);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const locked = user.read_only_unverified === true;
  // Resend goes to this login's own address: useful only if that one is unconfirmed.
  const canResend = user.email_verified === false;

  if (hidden && !locked) return null;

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
    <div className={locked ? "verify-banner locked" : "verify-banner"} role={locked ? "alert" : "status"}>
      <span className="verify-banner-text">{message ?? text(user)}</span>
      {canResend && (
        <button type="button" className="link" disabled={busy} onClick={resend}>
          {busy ? "Sending…" : "Resend link"}
        </button>
      )}
      {!locked && (
        <button type="button" className="icon-btn" aria-label="Hide" onClick={dismiss}>
          ✕
        </button>
      )}
    </div>
  );
}
