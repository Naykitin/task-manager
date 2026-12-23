import { useEffect, useState, type FormEvent } from "react";
import { useAuth } from "../auth.tsx";
import { api, ApiError } from "../api.ts";
import { PRIVACY_URL, TERMS_URL } from "../legal.ts";
import { PasswordInput } from "./PasswordInput.tsx";
import { TurnstileWidget } from "./TurnstileWidget.tsx";
import { googleConnectUrl, googleStartUrl, takeGoogleResult } from "../googleResult.ts";
import { consentUrl, parseAuthStart } from "../connect.ts";

// Read once per page load and dropped from the address bar.
let authStart = parseAuthStart(location.hash);
if (authStart.mode !== "login") history.replaceState(null, "", location.pathname + location.search);

/**
 * Google's sign-in button: a plain link, the Worker redirects to Google (no script).
 * `onClick` replaces the navigation (it must navigate itself, e.g. after signing out).
 */
export function GoogleButton({
  href,
  label,
  inline,
  onClick,
}: {
  href: string;
  label: string;
  inline?: boolean;
  onClick?: () => void;
}) {
  return (
    <a
      className={inline ? "btn-google inline" : "btn-google"}
      href={href}
      onClick={
        onClick
          ? (e) => {
              e.preventDefault();
              onClick();
            }
          : undefined
      }
    >
      <img src="/icons/google-g.svg" alt="" width="18" height="18" />
      <span>{label}</span>
    </a>
  );
}

export function AuthPage() {
  const { login, register } = useAuth();
  // It is for this visit of the form: not for a sign-in after a later sign-out.
  const [start] = useState(authStart);
  useEffect(() => {
    authStart = { mode: "login", request: null };
  }, []);
  const [mode, setMode] = useState<"login" | "register" | "forgot">(start.mode);
  // "Forgot password?" exists only while the server has email flows on.
  const [emailFlows, setEmailFlows] = useState(false);
  const [google, setGoogle] = useState(false);
  const [sent, setSent] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  // A failed "Continue with Google" comes back here with a code in the address.
  const [error, setError] = useState<string | null>(() => {
    const r = takeGoogleResult();
    return r?.kind === "error" ? r.message : null;
  });
  const [busy, setBusy] = useState(false);
  // From the server: the Terms version to accept and the Turnstile site key
  // (null when that feature is off).
  const [termsVersion, setTermsVersion] = useState<string | null>(null);
  const [siteKey, setSiteKey] = useState<string | null>(null);
  const [accepted, setAccepted] = useState(false);
  // Getting-started emails: opt-in, unticked by default (legal register row 30).
  const [tips, setTips] = useState(false);
  // "Keep me signed in": unticked by default, so the login cookie ends with the browser
  // (legal self-check, AEPD cookie guide); ticked, it lasts 30 days. Also for Google.
  const [remember, setRemember] = useState(false);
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
        setEmailFlows(c.email_flows === true);
        setGoogle(c.google_enabled === true);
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
      if (mode === "forgot") {
        const r = await api.requestPasswordReset(email, token);
        setResetKey((k) => k + 1);
        setSent(r.message);
      } else if (mode === "login") {
        await login(email, password, token, remember);
      } else {
        await register(email, password, termsVersion && accepted ? termsVersion : null, token, tips, remember);
      }
      // Signing in for an app: back to its request, which still asks for the approval.
      if (mode !== "forgot" && start.request) location.assign(consentUrl(start.request));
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
          <img className="brand-logo" src="/icons/raccoon-head.svg" alt="" width="26" height="26" /> Naykit
        </div>
        <h1 className="auth-title">
          {mode === "login" ? "Welcome back" : mode === "forgot" ? "Reset your password" : "Create your account"}
        </h1>
        <p className="auth-sub">
          {mode === "login"
            ? "Log in to your private board."
            : mode === "forgot"
              ? "Enter your email and we will send you a link to choose a new password."
              : "Sign up with your email and a password."}
        </p>

        {google && mode !== "forgot" && (
          <>
            <GoogleButton href={start.request ? googleConnectUrl(start.request) : googleStartUrl(remember)} label={mode === "register" ? "Sign up with Google" : "Continue with Google"} />
            <div className="auth-or">or with email</div>
          </>
        )}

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

        {mode !== "forgot" && (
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
        )}

        {/* Where people expect it, under the password; the Google link reads it too
            (googleStartUrl(remember)), so ticking it first also keeps a Google sign-in. */}
        {mode !== "forgot" && (
          <div className="auth-row">
            <label className="auth-remember" title="Unticked, you are signed out when the browser closes">
              <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
              <span>Keep me signed in (30 days)</span>
            </label>
            {mode === "login" && emailFlows && (
              <button
                type="button"
                className="link auth-forgot-link"
                onClick={() => {
                  setMode("forgot");
                  setError(null);
                  setSent(null);
                }}
              >
                Forgot password?
              </button>
            )}
          </div>
        )}

        {mode === "register" && termsVersion && (
          <label className="auth-consent">
            <input
              type="checkbox"
              checked={accepted}
              required
              onChange={(e) => setAccepted(e.target.checked)}
            />
            <span>
              I am 18 or older, I accept the{" "}
              <a href={TERMS_URL} target="_blank" rel="noopener noreferrer">
                Terms of Service
              </a>{" "}
              and I have read the{" "}
              <a href={PRIVACY_URL} target="_blank" rel="noopener noreferrer">
                Privacy Policy
              </a>
            </span>
          </label>
        )}

        {mode === "register" && (
          <label className="auth-consent">
            <input type="checkbox" checked={tips} onChange={(e) => setTips(e.target.checked)} />
            <span>Email me two short getting-started tips (optional; turn off any time)</span>
          </label>
        )}

        {siteKey && (
          <TurnstileWidget siteKey={siteKey} action={mode === "forgot" ? "reset" : mode} resetKey={resetKey} onToken={setToken} />
        )}

        {error && <div className="auth-error">{error}</div>}
        {mode === "forgot" && sent && (
          <div className="auth-info" role="status">
            {sent}
          </div>
        )}

        <button className="btn primary block" type="submit" disabled={busy || (Boolean(siteKey) && !token)}>
          {busy
            ? "Please wait…"
            : mode === "login"
              ? "Log in"
              : mode === "forgot"
                ? "Send link"
                : "Create account"}
        </button>

        <div className="auth-switch">
          {mode === "forgot" ? (
            <button
              type="button"
              className="link"
              onClick={() => {
                setMode("login");
                setError(null);
                setSent(null);
              }}
            >
              Back to log in
            </button>
          ) : mode === "login" ? (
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
