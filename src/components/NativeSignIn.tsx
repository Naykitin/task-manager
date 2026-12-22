import { useRef, useState } from "react";
import { useAuth } from "../auth.tsx";
import type { NativeHost } from "../host.ts";

/** The sign-in screen of a native app: the password is only ever typed in the browser. */
export function NativeSignIn({ host }: { host: NativeHost }) {
  const { nativeSignIn } = useAuth();
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Pressing again replaces the attempt under way; the old one's outcome is not shown.
  const attempt = useRef(0);

  async function start() {
    const mine = ++attempt.current;
    setError(null);
    setWaiting(true);
    try {
      await nativeSignIn();
    } catch (e) {
      if (mine === attempt.current) setError(e instanceof Error ? e.message : typeof e === "string" ? e : "Sign-in did not work. Please try again.");
    } finally {
      if (mine === attempt.current) setWaiting(false);
    }
  }

  return (
    <div className="center-screen">
      <div className="auth-card">
        <div className="auth-brand">
          <img className="brand-logo" src="/icons/raccoon-head.svg" alt="" width="26" height="26" /> Naykit
        </div>
        <h1 className="auth-title">Welcome to {host.name}</h1>
        <p className="auth-sub" role="status">
          {waiting
            ? "Finish signing in in your browser, then come back here."
            : "Your browser opens to sign in or create an account."}
        </p>
        {error && <div className="auth-error">{error}</div>}
        {/* Not disabled while waiting: a closed browser tab is retried by pressing again. */}
        <button type="button" className="btn primary block" onClick={() => void start()}>
          {waiting ? "Open the browser again" : "Sign in"}
        </button>
      </div>
    </div>
  );
}
