import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, ApiError } from "../api.ts";
import { PasswordInput } from "./PasswordInput.tsx";

// The pages behind the links in our emails (worker/routes/email.ts):
//   /reset#<token>   choose a new password
//   /verify#<token>  confirm the email address
// The token sits in the fragment, so it never reaches a server log or a Referer.
// It is read once and dropped from the address bar (history.replaceState), so it
// does not stay in the history or get shared with a copied URL.

export type EmailLinkKind = "reset" | "verify";

/** Which link page this is, from the path; null for every other page of the app. */
export function emailLinkKind(): EmailLinkKind | null {
  const path = location.pathname.replace(/\/+$/, "");
  if (path === "/reset") return "reset";
  if (path === "/verify") return "verify";
  return null;
}

let capturedToken: string | null | undefined;

/** The token from the fragment, read once per page load (StrictMode renders twice). */
function takeToken(): string | null {
  if (capturedToken === undefined) {
    const raw = location.hash.replace(/^#/, "");
    capturedToken = /^[A-Za-z0-9_-]{20,100}$/.test(raw) ? raw : null;
    if (location.hash) history.replaceState(null, "", location.pathname);
  }
  return capturedToken;
}

/** Leaves the link page for the app (a full load: the session may have changed). */
function goToApp() {
  location.replace("/");
}

export function EmailLinkPage({ kind }: { kind: EmailLinkKind }) {
  const [token] = useState(takeToken);
  return (
    <div className="center-screen">
      <div className="auth-card">
        <div className="auth-brand">
          <img className="brand-logo" src="/icons/raccoon-head.svg" alt="" width="26" height="26" /> Naykit
        </div>
        {!token ? (
          <>
            <h1 className="auth-title">This link does not work</h1>
            <p className="auth-sub">
              It may be incomplete. Open the link from the email again, or ask for a new one.
            </p>
            <button className="btn primary block" type="button" onClick={goToApp}>
              Go to Naykit
            </button>
          </>
        ) : kind === "reset" ? (
          <ResetForm token={token} />
        ) : (
          <VerifyStep token={token} />
        )}
      </div>
    </div>
  );
}

function ResetForm({ token }: { token: string }) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (password !== confirm) {
      setError("The two passwords do not match");
      return;
    }
    setBusy(true);
    try {
      await api.confirmPasswordReset(token, password);
      setDone(true);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Something went wrong");
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return (
      <>
        <h1 className="auth-title">Password changed</h1>
        <p className="auth-sub">You were signed out on every device. Log in with your new password.</p>
        <button className="btn primary block" type="button" onClick={goToApp}>
          Log in
        </button>
      </>
    );
  }

  return (
    <form onSubmit={onSubmit}>
      <h1 className="auth-title">Choose a new password</h1>
      <p className="auth-sub">At least 8 characters. You will be signed out everywhere.</p>
      <label className="field">
        <span>New password</span>
        <PasswordInput
          value={password}
          autoComplete="new-password"
          required
          minLength={8}
          maxLength={200}
          onChange={(e) => setPassword(e.target.value)}
        />
      </label>
      <label className="field">
        <span>Repeat it</span>
        <PasswordInput
          value={confirm}
          autoComplete="new-password"
          required
          minLength={8}
          maxLength={200}
          onChange={(e) => setConfirm(e.target.value)}
        />
      </label>
      {error && <div className="auth-error">{error}</div>}
      <button className="btn primary block" type="submit" disabled={busy}>
        {busy ? "Please wait…" : "Set password"}
      </button>
    </form>
  );
}

function VerifyStep({ token }: { token: string }) {
  const [state, setState] = useState<"working" | "done" | "failed">("working");
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);

  useEffect(() => {
    // Once: the token is single-use, and StrictMode runs effects twice in development.
    if (started.current) return;
    started.current = true;
    api
      .verifyEmail(token)
      .then(() => setState("done"))
      .catch((err) => {
        setError(err instanceof ApiError ? err.message : "Something went wrong");
        setState("failed");
      });
  }, [token]);

  return (
    <>
      <h1 className="auth-title">
        {state === "working" ? "Confirming your email…" : state === "done" ? "Email confirmed" : "Could not confirm"}
      </h1>
      {state === "done" && <p className="auth-sub">Thank you. Your email address is confirmed.</p>}
      {state === "failed" && (
        <p className="auth-sub">{error} You can ask for a new link from the banner in the app.</p>
      )}
      {state !== "working" && (
        <button className="btn primary block" type="button" onClick={goToApp}>
          Continue to Naykit
        </button>
      )}
    </>
  );
}
