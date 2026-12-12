import { useState } from "react";
import { useAuth } from "../auth.tsx";
import { ApiError } from "../api.ts";
import { PRIVACY_URL, TERMS_URL } from "../legal.ts";

/**
 * Shown instead of the app when this login has not accepted the current Terms
 * (a member added by the owner, or after the Terms changed).
 */
export function TermsGate({ version }: { version: string }) {
  const { acceptTerms, logout } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function accept() {
    setBusy(true);
    setError(null);
    try {
      await acceptTerms(version);
    } catch (err) {
      // 409: the Terms changed again while this page was open.
      if (err instanceof ApiError && err.status === 409) window.location.reload();
      else setError(err instanceof ApiError ? err.message : "Something went wrong");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="center-screen">
      <div className="auth-card" role="dialog" aria-labelledby="terms-title">
        <h1 className="auth-title" id="terms-title">
          Terms of Service
        </h1>
        <p className="auth-sub">
          To continue, please confirm you are 18 or older and accept the{" "}
          <a href={TERMS_URL} target="_blank" rel="noopener noreferrer">
            Terms of Service
          </a>{" "}
          after reading the{" "}
          <a href={PRIVACY_URL} target="_blank" rel="noopener noreferrer">
            Privacy Policy
          </a>
          .
        </p>
        {error && <div className="auth-error">{error}</div>}
        <button className="btn primary block" type="button" disabled={busy} onClick={() => void accept()}>
          {busy ? "Please wait…" : "I am 18+ and accept"}
        </button>
        <div className="auth-switch">
          <button type="button" className="link" onClick={() => void logout()}>
            Log out
          </button>
        </div>
      </div>
    </div>
  );
}
