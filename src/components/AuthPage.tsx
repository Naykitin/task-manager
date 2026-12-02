import { useEffect, useState, type FormEvent } from "react";
import { useAuth } from "../auth.tsx";
import { api, ApiError } from "../api.ts";
import { PRIVACY_URL, TERMS_URL } from "../legal.ts";
import { PasswordInput } from "./PasswordInput.tsx";
import { TurnstileWidget } from "./TurnstileWidget.tsx";

export function AuthPage() {
  const { login, register } = useAuth();
  const [mode, setMode] = useState<"login" | "register">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // From the server: the Terms version to accept and the Turnstile site key
  // (null when that feature is off).
  const [termsVersion, setTermsVersion] = useState<string | null>(null);
  const [siteKey, setSiteKey] = useState<string | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  // Bumped after every attempt: a Turnstile token works only once.
  const [resetKey, setResetKey] = useState(0);

  useEffect(() => {
    let live = true;
    api
      .authConfig()
      .then((c) => {
        if (!live) return;
        setTermsVersion(c.terms_version);
        setSiteKey(c.turnstile_site_key);
      })
      .catch(() => {
        /* the server still checks; a missing value shows its error on submit */
      });
    return () => {
      live = false;
    };
  }, []);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      if (mode === "login") {
        await login(email, password, token);
      } else {
        await register(email, password, termsVersion && accepted ? termsVersion : null, token);
      }
    } catch (err) {
      setResetKey((k) => k + 1);
      setError(
        err instanceof ApiError ? err.message : "Something went wrong",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="center-screen">
      <form className="auth-card" onSubmit={onSubmit}>
        <div className="auth-brand">
          <span className="brand-mark">◆</span> NayFlow
          <span className="brand-by">by Naykitin</span>
        </div>
        <h1 className="auth-title">
          {mode === "login" ? "Welcome back" : "Create your account"}
        </h1>
        <p className="auth-sub">
          {mode === "login"
            ? "Log in to your private board."
            : "Sign up with your email and a password."}
        </p>

        <label className="field">
          <span>Email</span>
          <input
            type="email"
            value={email}
            autoComplete="email"
            required
            onChange={(e) => setEmail(e.target.value)}
          />
        </label>

        <label className="field">
          <span>Password</span>
          <PasswordInput
            value={password}
            autoComplete={mode === "login" ? "current-password" : "new-password"}
            required
            minLength={8}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>

        {mode === "register" && termsVersion && (
          <label className="auth-consent">
            <input
              type="checkbox"
              checked={accepted}
              required
              onChange={(e) => setAccepted(e.target.checked)}
            />
            <span>
              I accept the{" "}
              <a href={TERMS_URL} target="_blank" rel="noopener noreferrer">
                Terms of Service
              </a>{" "}
              and the{" "}
              <a href={PRIVACY_URL} target="_blank" rel="noopener noreferrer">
                Privacy Policy
              </a>
            </span>
          </label>
        )}

        {siteKey && (
          <TurnstileWidget siteKey={siteKey} action={mode} resetKey={resetKey} onToken={setToken} />
        )}

        {error && <div className="auth-error">{error}</div>}

        <button className="btn primary block" type="submit" disabled={busy || (Boolean(siteKey) && !token)}>
          {busy
            ? "Please wait…"
            : mode === "login"
              ? "Log in"
              : "Create account"}
        </button>

        <div className="auth-switch">
          {mode === "login" ? (
            <>
              No account?{" "}
              <button
                type="button"
                className="link"
                onClick={() => {
                  setMode("register");
                  setError(null);
                }}
              >
                Register
              </button>
            </>
          ) : (
            <>
              Already have an account?{" "}
              <button
                type="button"
                className="link"
                onClick={() => {
                  setMode("login");
                  setError(null);
                }}
              >
                Log in
              </button>
            </>
          )}
        </div>
      </form>
    </div>
  );
}
