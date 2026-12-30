import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { AccountMember, Client } from "../../shared/types.ts";
import {
  api,
  type AppSettings,
  type DeletionSummary,
  type DeviceApp,
  type DeviceSession,
  type EmailPrefs,
  type MemberInput,
  type SignOutResult,
} from "../api.ts";
import { formatDateTime } from "../format.ts";
import { useAuth } from "../auth.tsx";
import { Segmented } from "./Segmented.tsx";
import { Raccoon, type RaccoonPose } from "./Raccoon.tsx";
import { ProBadge, ProGate } from "./ProGate.tsx";
import { PlanSettings } from "./PlanSettings.tsx";
import { getTeamMode, setTeamMode, useFeatures, type TeamMode } from "../features.ts";
import { ApiError, PERMISSIONS_EVENT } from "../api.ts";
import { AVATARS, AVATAR_TONES, type AvatarKey, type AvatarTone } from "../../shared/avatars.ts";
import { Avatar } from "../people.tsx";
import { getPrefs, setPrefs as setNotifyPrefs, type NotifyPrefs } from "../notify.ts";
import { usePerms } from "../permissions.ts";
import { getSkin, getThemeMode, setSkin, setThemeMode, type Skin, type ThemeMode } from "../theme.ts";
import { viewportInfo } from "../pwaViewport.ts";
import { promptInstall, useInstall } from "../install.ts";
import { useSiteLinks } from "../siteLinks.ts";
import { ConfirmModal } from "./ConfirmModal.tsx";
import { CsvImport } from "./CsvImport.tsx";
import { BrowserOnly } from "./BrowserOnly.tsx";
import { NativeAppCard } from "./NativeAppCard.tsx";
import { nativeHost } from "../host.ts";
import { Clients } from "./Clients.tsx";
import { Integrations } from "./Integrations.tsx";
import { PomodoroSettings } from "./PomodoroSettings.tsx";
import { RoleBadge } from "./RoleBadge.tsx";
import { PasswordInput } from "./PasswordInput.tsx";
import { GoogleButton } from "./AuthPage.tsx";
import { GOOGLE_REAUTH, takeGoogleResult } from "../googleResult.ts";

import { PEOPLE_LIMIT } from "../../shared/plans.ts";
import { visibleSections, type Section } from "../settingsSections.ts";

// The raccoon under the section list takes a pose that fits the section.
const SECTION_POSE: Record<Section, RaccoonPose> = {
  account: "tools",
  plan: "jar",
  members: "celebrate",
  time: "clock",
  pomodoro: "focus",
  notifications: "alarm",
  clients: "jar",
  appearance: "sit",
  data: "box",
  integrations: "peek",
};

function useSettings() {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.getSettings().then(setSettings).catch((e) => setError(e.message));
  }, []);
  return { settings, setSettings, error };
}

// ---------------------------------------------------------------- Account

/**
 * Name and avatar as the rest of the account sees them (assignees, Timesheet).
 * Shown with team features only: working alone, nobody else sees them.
 */
function ProfileForm() {
  const { user } = useAuth();
  const { team } = useFeatures();
  const [name, setName] = useState(user?.display_name ?? "");
  const [avatar, setAvatar] = useState<AvatarKey | null>((user?.avatar as AvatarKey | null) ?? null);
  const [tone, setTone] = useState<AvatarTone | null>((user?.avatar_tone as AvatarTone | null) ?? null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  if (!team || !user) return null;
  const preview = { id: user.id, email: user.email, name: name.trim() || null, avatar, avatar_tone: tone };
  const dirty =
    (name.trim() || null) !== (user.display_name ?? null) || avatar !== (user.avatar ?? null) || tone !== (user.avatar_tone ?? null);

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      await api.updateProfile({ display_name: name.trim() || null, avatar, avatar_tone: tone });
      window.dispatchEvent(new Event(PERMISSIONS_EVENT)); // re-read the user: the header and cards follow
      setMsg({ ok: true, text: "Saved." });
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : "Failed" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={save} className="settings-form profile-form">
      <h4>Profile</h4>
      <p className="muted small">How your team sees you on tasks and in the Timesheet.</p>
      <div className="profile-row">
        <Avatar person={preview} size="lg" label="Your avatar" />
        <label className="field">
          <span>Name</span>
          <input value={name} maxLength={40} placeholder={user.email.split("@")[0]} onChange={(e) => setName(e.target.value)} />
        </label>
      </div>
      <div className="avatar-picker" role="radiogroup" aria-label="Avatar">
        <button
          type="button"
          role="radio"
          aria-checked={avatar === null}
          className={avatar === null ? "on" : undefined}
          title="Initials"
          onClick={() => setAvatar(null)}
        >
          Aa
        </button>
        {(Object.keys(AVATARS) as AvatarKey[]).map((k) => (
          <button
            key={k}
            type="button"
            role="radio"
            aria-checked={avatar === k}
            aria-label={k}
            className={avatar === k ? "on" : undefined}
            onClick={() => setAvatar(k)}
          >
            {AVATARS[k]}
          </button>
        ))}
      </div>
      <div className="tone-picker" role="radiogroup" aria-label="Colour">
        {AVATAR_TONES.map((t) => (
          <button
            key={t}
            type="button"
            role="radio"
            aria-checked={tone === t}
            aria-label={`Colour ${t.toUpperCase()}`}
            className={`avatar-${t}${tone === t ? " on" : ""}`}
            onClick={() => setTone(t)}
          />
        ))}
      </div>
      <div className="settings-actions">
        <button type="submit" className="btn primary" disabled={busy || !dirty}>
          {busy ? "Saving…" : "Save profile"}
        </button>
        {msg && <span className={msg.ok ? "settings-ok" : "auth-error"}>{msg.text}</span>}
      </div>
    </form>
  );
}

type SignInMethodsState = Awaited<ReturnType<typeof api.signInMethods>> | "off" | null;

/**
 * Settings > Account > Sign-in methods: Google connected or not (worker/routes/google.ts).
 * Shown only while Google sign-in is configured on the server.
 */
function SignInMethods({ methods, onChange }: { methods: SignInMethodsState; onChange: () => void }) {
  // "Connect Google" comes back to /settings/account with a result in the address.
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(() => {
    const r = takeGoogleResult();
    if (!r) return null;
    return r.kind === "linked" ? { ok: true, text: "Google is connected." } : { ok: false, text: r.message };
  });
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  // Connecting asks for the password first: a stolen session must not add a way in.
  const [connecting, setConnecting] = useState(false);
  const [password, setPassword] = useState("");
  if (!methods || methods === "off") return null;

  async function connect(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      const { url } = await api.linkGoogle(methods && methods !== "off" && methods.has_password ? password : null);
      location.assign(url); // Google, then back to /settings/account
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : "Failed" });
      setBusy(false);
    }
  }

  async function disconnect() {
    setConfirm(false);
    setBusy(true);
    setMsg(null);
    try {
      await api.disconnectGoogle();
      setMsg({ ok: true, text: "Google is disconnected. Sign in with your email and password from now on." });
      onChange();
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : "Failed" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="settings-form">
      <h4>Sign-in methods</h4>
      <p className="muted">Password: {methods.has_password ? "set" : "not set"}</p>
      {methods.google ? (
        <>
          <p className="muted">
            Google: connected as <strong>{methods.google.email ?? "a Google account"}</strong>
          </p>
          {!methods.has_password && (
            <p className="muted small">
              To disconnect Google, first set a password with &ldquo;Forgot password?&rdquo; on the sign-in page, or you
              could not sign in any more.
            </p>
          )}
          <div className="settings-actions">
            <button type="button" className="btn" disabled={busy || !methods.has_password} onClick={() => setConfirm(true)}>
              Disconnect Google
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="muted">Google: not connected. Connect it to sign in with your Google account instead of the password.</p>
          {!connecting ? (
            <div className="settings-actions">
              <button type="button" className="btn" onClick={() => setConnecting(true)}>
                Connect Google…
              </button>
            </div>
          ) : (
            <form onSubmit={connect} className="settings-form">
              <label className="field">
                <span>Your password</span>
                <PasswordInput autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
              </label>
              <div className="settings-actions">
                <button type="submit" className="btn-google inline" disabled={busy || !password}>
                  <img src="/icons/google-g.svg" alt="" width="18" height="18" />
                  <span>{busy ? "Opening Google…" : "Continue with Google"}</span>
                </button>
                <button type="button" className="btn" onClick={() => setConnecting(false)} disabled={busy}>
                  Cancel
                </button>
              </div>
            </form>
          )}
        </>
      )}
      {msg && <div className={msg.ok ? "settings-ok" : "auth-error"}>{msg.text}</div>}
      {confirm && (
        <ConfirmModal
          title="Disconnect Google"
          message="You will sign in with your email and password only. Continue?"
          onCancel={() => setConfirm(false)}
          onConfirm={disconnect}
        />
      )}
    </div>
  );
}

function AccountSection() {
  const { user } = useAuth();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmOut, setConfirmOut] = useState(false);
  // Someone who learned the password may have created an API key: revoke keys too by default.
  const [revokeKeys, setRevokeKeys] = useState(true);
  // Password and Google status; "off" while Google sign-in is not configured (404).
  const [methods, setMethods] = useState<SignInMethodsState>(null);
  const loadMethods = useCallback(() => {
    api
      .signInMethods()
      .then(setMethods)
      .catch(() => setMethods("off"));
  }, []);
  useEffect(loadMethods, [loadMethods]);
  const revokedNote = (r: SignOutResult) =>
    [
      r.revoked.oauth_tokens > 0 ? "connected AI apps will ask you to sign in again" : "",
      r.revoked.api_keys > 0 ? "your API keys were revoked" : "",
      (r.revoked.google ?? 0) > 0 ? "Google sign-in was disconnected" : "",
    ]
      .filter(Boolean)
      .join("; ");
  const keysCheckbox = (
    <label className="switch-row">
      <input type="checkbox" checked={revokeKeys} onChange={(e) => setRevokeKeys(e.target.checked)} />
      <span>Also revoke my API keys (scripts and assistants using a key will need a new one)</span>
    </label>
  );

  async function changePassword(e: FormEvent) {
    e.preventDefault();
    setMsg(null);
    if (next !== again) return setMsg({ ok: false, text: "The new passwords do not match" });
    setBusy(true);
    try {
      const r = await api.changePassword(current, next, revokeKeys);
      setCurrent("");
      setNext("");
      setAgain("");
      const note = revokedNote(r);
      setMsg({ ok: true, text: `Password changed. Other devices were signed out${note ? `; ${note}` : ""}.` });
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : "Failed" });
    } finally {
      setBusy(false);
    }
  }

  async function signOutEverywhere() {
    setConfirmOut(false);
    try {
      const r = await api.signOutEverywhere(revokeKeys);
      const note = revokedNote(r);
      setMsg({ ok: true, text: `Signed out on all other devices${note ? `; ${note}` : ""}.` });
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : "Failed" });
    }
  }

  return (
    <div className="settings-card">
      <h3>Account</h3>
      <p className="muted">
        Signed in as <strong>{user?.email}</strong>
      </p>
      <p className="muted">
        Plan: <strong>{user?.plan === "team" ? "Team" : user?.plan === "pro" ? "Pro" : "Free"}</strong>
        {user?.plan === "free" && !user.billing && (
          <>
            {" "}
            · <ProBadge /> is invitation-only during the beta
          </>
        )}
      </p>
      {user && user.role !== "owner" && (
        <p className="muted">
          <RoleBadge user={user} /> {user.role === "viewer" ? "You have read-only access to" : "You are a member of"}{" "}
          {user.account_email}&apos;s account.
        </p>
      )}

      <ProfileForm />

      {!nativeHost() && <>
      <SignInMethods methods={methods} onChange={loadMethods} />

      {methods && methods !== "off" && !methods.has_password ? (
        <div className="settings-form">
          <h4>Password</h4>
          <p className="muted">
            This login signs in with Google and has no password. To add one, log out and use &ldquo;Forgot password?&rdquo; on
            the sign-in page.
          </p>
        </div>
      ) : (
        <form onSubmit={changePassword} className="settings-form">
          <h4>Change password</h4>
          <label className="field">
            <span>Current password</span>
            <PasswordInput autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
          </label>
          <label className="field">
            <span>New password (min. 8 characters)</span>
            <PasswordInput autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />
          </label>
          <label className="field">
            <span>Repeat new password</span>
            <PasswordInput autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} />
          </label>
          {keysCheckbox}
          <button className="btn primary" disabled={busy || !current || next.length < 8}>
            {busy ? "Saving…" : "Change password"}
          </button>
        </form>
      )}

      <div className="settings-form settings-wide">
        <h4>Devices</h4>
        <DeviceList />
        <p className="muted">
          Ends your session on every other phone and computer, and disconnects AI apps connected with your login.
          This device stays signed in.
        </p>
        {keysCheckbox}
        <button className="btn danger" onClick={() => setConfirmOut(true)}>
          Sign out everywhere else
        </button>
      </div>
      </>}

      {msg && <div className={msg.ok ? "settings-ok" : "auth-error"}>{msg.text}</div>}
      {confirmOut && (
        <ConfirmModal
          title="Sign out everywhere"
          message="Every other device will have to log in again. Continue?"
          onCancel={() => setConfirmOut(false)}
          onConfirm={signOutEverywhere}
        />
      )}
    </div>
  );
}

// --------------------------------------------------------------- Your data

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

function YourDataSection() {
  const { user, logout } = useAuth();
  const isOwner = user?.role === "owner";
  const [open, setOpen] = useState(false);
  const [summary, setSummary] = useState<DeletionSummary | null>(null);
  const [password, setPassword] = useState("");
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A login without a password (Continue with Google) confirms by signing in again.
  const [noPassword, setNoPassword] = useState(false);
  const [reauth, setReauth] = useState(false);

  useEffect(() => {
    if (!open || summary) return;
    api.deletionSummary().then(setSummary).catch((e) => setError(e instanceof Error ? e.message : "Failed"));
    api
      .signInMethods()
      .then((m) => setNoPassword(!m.has_password))
      .catch(() => setNoPassword(false)); // Google sign-in off: every login has a password
  }, [open, summary]);

  async function signInAgain() {
    await logout();
    location.assign(GOOGLE_REAUTH);
  }

  function close() {
    setOpen(false);
    setPassword("");
    setTyped("");
    setError(null);
  }

  async function deleteAccount(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.deleteAccount(noPassword ? null : password);
      await logout(); // the server already cleared the session; this resets the app
    } catch (err) {
      setReauth(err instanceof ApiError && (err.data as { code?: string } | null)?.code === "reauth_required");
      setError(err instanceof Error ? err.message : "Failed");
      setBusy(false);
    }
  }

  return (
    <div className="settings-card">
      <h3>Your data</h3>
      <p className="muted">
        {isOwner
          ? "Download everything in your account as one JSON file: boards, tasks, steps, time, clients, members, settings and connected apps. Secrets such as passwords and keys are never included."
          : "Download your own data as a JSON file: your profile, settings, the time you tracked and your connected apps."}
      </p>
      <div className="settings-actions">
        <a className="btn" href={api.accountExportUrl} download>
          ⬇ Download my data (JSON)
        </a>
      </div>

      {!nativeHost() && (
      <div className="settings-form">
        <h4>{isOwner ? "Delete account" : "Delete my login"}</h4>
        <p className="muted">
          {isOwner
            ? "Deletes the account for good: every board, task, time entry, client and setting, and the logins of all members and viewers. A paid subscription is cancelled at once, without a refund. This cannot be undone."
            : `Deletes your login. The hours you tracked stay in ${user?.account_email ?? "the owner"}'s account. This cannot be undone.`}
        </p>
        {!open ? (
          <button className="btn danger" onClick={() => setOpen(true)}>
            {isOwner ? "Delete account…" : "Delete my login…"}
          </button>
        ) : (
          <form onSubmit={deleteAccount} className="settings-form">
            {summary?.scope === "account" && (
              <p>
                This deletes {plural(summary.boards, "board")}, {plural(summary.tasks, "task")},{" "}
                {plural(summary.time_entries, "time entry", "time entries")}, {plural(summary.clients, "client")} and{" "}
                {plural(summary.members, "member or viewer", "members and viewers")}.
              </p>
            )}
            {summary?.scope === "login" && summary.time_entries > 0 && (
              <p>{plural(summary.time_entries, "time entry", "time entries")} you tracked will be kept for the owner.</p>
            )}
            <p className="muted">Download your data first if you want to keep a copy.</p>
            {noPassword ? (
              <p className="muted">You sign in with Google: if you signed in more than 10 minutes ago, you will be asked to sign in again.</p>
            ) : (
              <label className="field">
                <span>Your password</span>
                <PasswordInput autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
              </label>
            )}
            <label className="field">
              <span>
                Type <strong>DELETE</strong> to confirm
              </span>
              <input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} />
            </label>
            <div className="settings-actions">
              <button className="btn danger" disabled={busy || (!noPassword && !password) || typed !== "DELETE"}>
                {busy ? "Deleting…" : isOwner ? "Delete account forever" : "Delete my login forever"}
              </button>
              <button type="button" className="btn" onClick={close} disabled={busy}>
                Cancel
              </button>
            </div>
          </form>
        )}
        {error && <div className="auth-error">{error}</div>}
        {reauth && (
          <div className="settings-actions">
            <GoogleButton href={GOOGLE_REAUTH} label="Sign out and sign in with Google again" inline onClick={signInAgain} />
          </div>
        )}
      </div>
      )}
    </div>
  );
}

// ----------------------------------------------------------------- Members

const CLIENT_SEARCH_FROM = 9; // show a search box when there are more than 8 clients

/** Which clients a member or viewer may see, in a few words. */
function scopeSummary(m: AccountMember, clients: Client[]): string {
  if (m.viewer_scope !== "selected") return "All clients";
  if (m.client_ids.length === 0) return "No clients (sees nothing)";
  const names = m.client_ids
    .map((id) => clients.find((c) => c.id === id)?.name)
    .filter((n): n is string => Boolean(n));
  return names.length > 0 && names.length <= 2 ? names.join(", ") : `${m.client_ids.length} clients`;
}

interface MemberFormProps {
  mode: "add" | "edit";
  member?: AccountMember;
  clients: Client[];
  busy: boolean;
  onSubmit: (input: MemberInput, credentials: { email: string; password: string }) => void;
  onCancel?: () => void;
}

/** One form for adding a person and for changing a role or a viewer's clients. */
function MemberForm({ mode, member, clients, busy, onSubmit, onCancel }: MemberFormProps) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<"member" | "viewer">(member?.role ?? "member");
  const [scope, setScopeState] = useState<"all" | "selected">(
    member?.viewer_scope ?? (member?.role === "viewer" ? "selected" : "all"),
  );
  // A new viewer starts on "selected" (nothing until clients are ticked), a new member on "all",
  // until the owner picks one themselves.
  const [scopePicked, setScopePicked] = useState(mode === "edit");
  const setScope = (v: "all" | "selected") => {
    setScopePicked(true);
    setScopeState(v);
  };
  const changeRole = (r: "member" | "viewer") => {
    setRole(r);
    if (!scopePicked) setScopeState(r === "viewer" ? "selected" : "all");
  };
  const [ids, setIds] = useState<Set<string>>(() => new Set(member?.client_ids ?? []));
  const [search, setSearch] = useState("");
  const shown = clients.filter((c) => c.name.toLowerCase().includes(search.trim().toLowerCase()));
  const becomesViewer = mode === "edit" && member?.role === "member" && role === "viewer";
  const group = member?.id ?? "new";

  const toggle = (id: string) =>
    setIds((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const unchanged =
    mode === "edit" &&
    member !== undefined &&
    role === member.role &&
    scope === (member.viewer_scope ?? "all") &&
    (scope === "all" ||
      (ids.size === member.client_ids.length && member.client_ids.every((i) => ids.has(i))));

  function submit(e: FormEvent) {
    e.preventDefault();
    const input: MemberInput = { role, viewer_scope: scope };
    if (scope === "selected") input.client_ids = [...ids];
    onSubmit(input, { email: email.trim(), password });
  }

  return (
    <form onSubmit={submit} className={mode === "edit" ? "settings-form member-form member-edit" : "settings-form settings-wide member-form"}>
      {mode === "add" && (
        <>
          <h4>Add a person</h4>
          <label className="field">
            <span>Email</span>
            <input
              type="email"
              autoComplete="off"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
            />
          </label>
          <label className="field">
            <span>Password (min. 8 characters)</span>
            <PasswordInput
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>
        </>
      )}

      <fieldset className="role-pick">
        <legend>Role</legend>
        <label>
          <input type="radio" name={`role-${group}`} checked={role === "member"} onChange={() => changeRole("member")} />
          <span>
            <strong>Member</strong>
            <small>Works on boards, tasks and time like you, on the clients you choose; cannot delete boards or manage clients.</small>
          </span>
        </label>
        <label>
          <input type="radio" name={`role-${group}`} checked={role === "viewer"} onChange={() => changeRole("viewer")} />
          <span>
            <strong>Viewer</strong>
            <small>Read-only: sees boards and hours of the clients you choose, changes nothing.</small>
          </span>
        </label>
      </fieldset>

      <fieldset className="role-pick">
        <legend>Clients this person can see</legend>
        <label>
          <input type="radio" name={`scope-${group}`} checked={scope === "all"} onChange={() => setScope("all")} />
          <span>
            <strong>All clients</strong>
            <small>Every board, including boards without a client{role === "member" ? " and your personal ones" : ""}.</small>
          </span>
        </label>
        <label>
          <input type="radio" name={`scope-${group}`} checked={scope === "selected"} onChange={() => setScope("selected")} />
          <span>
            <strong>Selected clients</strong>
            <small>
              Only boards of the clients ticked below. None ticked means nothing is visible
              {role === "member" ? "; they can only create boards for these clients" : ""}.
            </small>
          </span>
        </label>
        {scope === "selected" && (
          <div className="client-checks">
            {clients.length === 0 ? (
              <div className="muted small">No clients yet. Add clients in Settings → Clients first.</div>
            ) : (
              <>
                {clients.length >= CLIENT_SEARCH_FROM && (
                  <input
                    type="search"
                    placeholder="Search clients"
                    aria-label="Search clients"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                )}
                <div className="client-check-list" role="group" aria-label="Clients">
                  {shown.map((c) => (
                    <label key={c.id}>
                      <input type="checkbox" checked={ids.has(c.id)} onChange={() => toggle(c.id)} />
                      <span className="client-dot" style={{ background: c.color ?? "var(--border)" }} />
                      {c.name}
                      {c.archived_at ? <span className="muted small"> (archived)</span> : null}
                    </label>
                  ))}
                  {shown.length === 0 && <div className="muted small">No client matches.</div>}
                </div>
                <div className="muted small">{ids.size} selected</div>
              </>
            )}
          </div>
        )}
      </fieldset>

      {(becomesViewer || (mode === "edit" && scope === "selected")) && (
        <div className="settings-note" role="note">
          {becomesViewer
            ? "Their running timer will be stopped. Their tracked time stays."
            : "A timer they have running on a board outside this list will be stopped. Their tracked time stays."}
        </div>
      )}

      <div className="client-form-actions">
        <button
          className="btn primary sm"
          disabled={busy || unchanged || (mode === "add" && (!email.trim() || password.length < 8))}
        >
          {busy ? "Saving…" : mode === "add" ? `Add ${role}` : "Save"}
        </button>
        {onCancel && (
          <button type="button" className="btn ghost sm" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

function MembersSection() {
  // Who is tracking now and People in the report (TEAM_ACTIVITY, lib/flags.ts on the server).
  const { user } = useAuth();
  const activity = user?.team_activity === true;
  const limit = PEOPLE_LIMIT[user?.plan ?? "free"];
  const { settings, setSettings, error: settingsError } = useSettings();
  const [members, setMembers] = useState<AccountMember[] | null>(null);
  const [clients, setClients] = useState<Client[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [removing, setRemoving] = useState<AccountMember | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [formKey, setFormKey] = useState(0);

  const load = useCallback(
    () =>
      Promise.all([api.listMembers(), api.listClients()])
        .then(([m, c]) => {
          setMembers(m.members);
          setClients(c.clients);
        })
        .catch((e) => setError(e instanceof Error ? e.message : "Failed to load")),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);

  async function add(input: MemberInput, cred: { email: string; password: string }) {
    setBusy(true);
    setMsg(null);
    try {
      const { member } = await api.createMember({ ...input, ...cred });
      setMsg({ ok: true, text: `${member.email} can now sign in as ${member.role}.` });
      setFormKey((k) => k + 1); // clears the add form
      await load();
      window.dispatchEvent(new Event(PERMISSIONS_EVENT)); // team size changed: team features may appear
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : "Failed" });
    } finally {
      setBusy(false);
    }
  }

  async function change(member: AccountMember, input: MemberInput) {
    setBusy(true);
    setMsg(null);
    try {
      const { member: updated } = await api.updateMember(member.id, input);
      setEditingId(null);
      setMsg({ ok: true, text: `${updated.email} is now a ${updated.role}.` });
      await load();
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : "Failed" });
    } finally {
      setBusy(false);
    }
  }

  async function remove(member: AccountMember) {
    setRemoving(null);
    setMsg(null);
    try {
      await api.deleteMember(member.id);
      setMsg({ ok: true, text: `${member.email} was removed. Their tracked time stays in your Timesheet.` });
      await load();
      window.dispatchEvent(new Event(PERMISSIONS_EVENT));
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : "Failed" });
    }
  }

  async function setActivity(on: boolean) {
    setMsg(null);
    try {
      setSettings(await api.updateSettings({ members_see_activity: on }));
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : "Failed" });
    }
  }

  async function setMoney(on: boolean) {
    setMsg(null);
    try {
      setSettings(await api.updateSettings({ members_see_money: on }));
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : "Failed" });
    }
  }

  if (error || settingsError) return <div className="auth-error">{error ?? settingsError}</div>;
  if (!members) return <div className="spinner" />;

  return (
    <div className="settings-card">
      <h3>Members</h3>
      <p className="muted">
        People sign in with their own email and password. A <strong>member</strong> works on the same boards,
        tasks and checklists with their own timer. A <strong>viewer</strong> only reads: the boards and hours
        of the clients you pick.
      </p>
      <p className="muted">
        <strong>
          {1 + members.filter((m) => m.role === "member").length} of {limit}
        </strong>{" "}
        people work in this account, you included. Viewers are free and not counted.
        {user?.plan === "pro" && user.billing && ` Team, in Settings → Plan, has room for ${PEOPLE_LIMIT.team}.`}
      </p>

      <label className="switch-row">
        <input
          type="checkbox"
          checked={settings?.members_see_money === true}
          disabled={!settings}
          onChange={(e) => void setMoney(e.target.checked)}
        />
        <span>
          <strong>Members and viewers can see rates and amounts</strong>
          <small>
            Off by default: client rates, earned amounts and money columns stay hidden from everyone but you.
          </small>
        </span>
      </label>

      <label className="switch-row">
        <input
          type="checkbox"
          checked={settings?.members_see_activity !== false}
          disabled={!settings}
          onChange={(e) => void setActivity(e.target.checked)}
        />
        <span>
          <strong>Members can see what colleagues are working on</strong>
          <small>
            {activity
              ? "Shows a colleague's face on the task they are tracking now and each person's hours in the Timesheet and Report, so two people do not pick up the same task."
              : "Shows each person's hours in the Timesheet."}{" "}
            You always see it; viewers never do. Your members are told about this when they join.
          </small>
        </span>
      </label>

      {members.length === 0 ? (
        <div className="empty-block">No members yet.</div>
      ) : (
        <ul className="member-list">
          {members.map((m) => (
            <li key={m.id} className={editingId === m.id ? "member-row editing" : "member-row"}>
              {editingId === m.id ? (
                <MemberForm
                  mode="edit"
                  member={m}
                  clients={clients}
                  busy={busy}
                  onSubmit={(input) => void change(m, input)}
                  onCancel={() => setEditingId(null)}
                />
              ) : (
                <>
                  <span className="member-email">{m.email}</span>
                  <span className="member-badge">{m.role}</span>
                  <span className="muted small">
                    {m.role === "viewer" || m.viewer_scope === "selected" ? scopeSummary(m, clients) : `added ${formatDateTime(m.created_at)}`}
                  </span>
                  <button className="btn ghost sm" onClick={() => setEditingId(m.id)}>
                    Change
                  </button>
                  <button className="btn danger sm" onClick={() => setRemoving(m)}>
                    Remove
                  </button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}

      <MemberForm key={formKey} mode="add" clients={clients} busy={busy} onSubmit={(i, c) => void add(i, c)} />

      {msg && <div className={msg.ok ? "settings-ok" : "auth-error"}>{msg.text}</div>}
      {removing && (
        <ConfirmModal
          title="Remove person"
          message={`Remove ${removing.email}? They are signed out immediately and their API keys stop working. Their tracked time moves to your account and stays in the Timesheet.`}
          confirmLabel="Remove"
          onCancel={() => setRemoving(null)}
          onConfirm={() => void remove(removing)}
        />
      )}
    </div>
  );
}

// ------------------------------------------------------------- AI & Voice

function AiSection() {
  const { user } = useAuth();
  const { settings, setSettings, error } = useSettings();
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const run = useCallback(
    async (fn: () => Promise<AppSettings>, okText?: string) => {
      setBusy(true);
      setMsg(null);
      try {
        setSettings(await fn());
        if (okText) setMsg({ ok: true, text: okText });
      } catch (err) {
        setMsg({ ok: false, text: err instanceof Error ? err.message : "Failed" });
      } finally {
        setBusy(false);
      }
    },
    [setSettings],
  );

  if (error) return <div className="auth-error">{error}</div>;
  if (!settings) return <div className="spinner" />;
  const a = settings.anthropic;

  if (user && user.role !== "owner") {
    return (
      <div className="settings-card">
        <h3>
          Voice inbox <span className="alpha-badge">Alpha</span>
        </h3>
        <p className="muted">
          Dictation and AI task generation are managed by the account owner. Voice is{" "}
          <strong>{settings.voice_enabled ? "on" : "off"}</strong> and an Anthropic key is{" "}
          <strong>{a.configured ? "available" : "not set up"}</strong>.
        </p>
      </div>
    );
  }

  return (
    <div className="settings-card">
      <h3>
        Voice inbox <span className="alpha-badge">Alpha</span>
      </h3>
      <p className="muted small">
        An experiment: dictate or paste a note, and Claude (with your own Anthropic key) proposes tasks to review.
        Connecting an AI assistant above usually works better; this may change or go away.
      </p>

      <label className="switch-row">
        <input
          type="checkbox"
          checked={settings.voice_enabled}
          disabled={busy || (!a.configured && !settings.voice_enabled)}
          onChange={(e) => run(() => api.updateSettings({ voice_enabled: e.target.checked }))}
        />
        <span>
          <strong>Dictation and AI task generation</strong>
          <small>
            Shows a &ldquo;Capture&rdquo; button on your boards. Claude turns a note into task proposals you review
            before anything is added.
          </small>
        </span>
      </label>
      {!a.configured && (
        <p className={settings.voice_enabled ? "auth-error" : "muted small"}>
          Add your Anthropic API key to use voice input.
        </p>
      )}

      <div className="settings-form">
        <h4>Anthropic API key</h4>
        <p className="muted">
          {a.configured ? `Using your saved key (ends in ${a.last4 ?? "????"}).` : "No key yet."}{" "}
          Create one in the{" "}
          <a href="https://platform.claude.com/dashboard" target="_blank" rel="noopener noreferrer">
            Claude Console
          </a>
          .
        </p>

        {settings.encryption_available ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void run(() => api.saveAnthropicKey(key.trim()), "Key saved.").then(() => setKey(""));
            }}
            className="key-row"
          >
            <PasswordInput
              autoComplete="off"
              spellCheck={false}
              placeholder="sk-ant-..."
              value={key}
              onChange={(e) => setKey(e.target.value)}
            />
            <button className="btn primary" disabled={busy || !key.trim()}>
              {busy ? "Checking…" : a.configured ? "Replace key" : "Save key"}
            </button>
            {a.configured && (
              <button type="button" className="btn danger" disabled={busy} onClick={() => setConfirmRemove(true)}>
                Remove
              </button>
            )}
          </form>
        ) : (
          <div className="settings-note">
            Saving keys here is off until the server has an encryption secret. Run once, then redeploy:
            <code>npx wrangler secret put SETTINGS_ENCRYPTION_KEY</code>
            and paste any long random string.
          </div>
        )}
        <p className="muted small">
          Keys are encrypted before they are stored, are never shown again after saving, and are only sent to
          Anthropic.
        </p>
      </div>

      {msg && <div className={msg.ok ? "settings-ok" : "auth-error"}>{msg.text}</div>}
      {confirmRemove && (
        <ConfirmModal
          title="Remove API key"
          message="Delete your saved Anthropic key? voice input and AI task generation will stop working until you add a new one."
          onCancel={() => setConfirmRemove(false)}
          onConfirm={() => {
            setConfirmRemove(false);
            void run(() => api.deleteAnthropicKey(), "Key removed.");
          }}
        />
      )}
    </div>
  );
}

// ------------------------------------------------------------ Time tracking

function TimeSection() {
  const { settings, setSettings, error } = useSettings();
  const [hours, setHours] = useState<string>("");
  const [busyParallel, setBusyParallel] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    if (settings) setHours(String(settings.auto_stop_hours));
  }, [settings]);

  if (error) return <div className="auth-error">{error}</div>;
  if (!settings) return <div className="spinner" />;

  async function save(e: FormEvent) {
    e.preventDefault();
    setMsg(null);
    try {
      setSettings(await api.updateSettings({ auto_stop_hours: Number(hours) }));
      setMsg({ ok: true, text: "Saved." });
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : "Failed" });
    }
  }

  async function toggleParallel(checked: boolean) {
    setBusyParallel(true);
    setMsg(null);
    try {
      setSettings(await api.updateSettings({ parallel_timers: checked }));
      setMsg({ ok: true, text: "Saved." });
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : "Failed" });
    } finally {
      setBusyParallel(false);
    }
  }

  return (
    <div className="settings-card">
      <h3>Time tracking</h3>
      <div className="settings-form">
        <h4>Parallel task timers</h4>
        <label className="switch-row">
          <input
            type="checkbox"
            checked={settings.parallel_timers}
            disabled={busyParallel}
            onChange={(e) => void toggleParallel(e.target.checked)}
          />
          <span>
            Allow running timers on multiple tasks at once (on the same board or across boards).
            Overlapping time for the same client is counted once; different clients are counted separately.
          </span>
        </label>
      </div>
      <form onSubmit={save} className="settings-form">
        <h4>Auto-stop forgotten timers</h4>
        <p className="muted">
          If a timer keeps running longer than this, it is ended at that limit instead of counting hours you were
          not working. Use 0 to turn this off.
        </p>
        <div className="key-row">
          <input
            type="number"
            min={0}
            max={72}
            step={1}
            value={hours}
            onChange={(e) => setHours(e.target.value)}
            style={{ maxWidth: 120 }}
          />
          <span className="muted">hours</span>
          <button className="btn primary" disabled={hours === "" || Number(hours) === settings.auto_stop_hours}>
            Save
          </button>
        </div>
      </form>
      {msg && <div className={msg.ok ? "settings-ok" : "auth-error"}>{msg.text}</div>}
    </div>
  );
}

// ----------------------------------------------------------- Notifications

function NotificationsSection() {
  const { canTrack } = usePerms();
  const [prefs, setLocal] = useState<NotifyPrefs>(getPrefs);
  const native = nativeHost() !== null;
  const supported = !native && "Notification" in window;
  const [permission, setPermission] = useState(supported ? Notification.permission : "denied");
  const update = (patch: Partial<NotifyPrefs>) => {
    const next = { ...prefs, ...patch };
    setLocal(next);
    setNotifyPrefs(next);
  };
  return (
    <>
    <div className="settings-card">
      <h3>Notifications</h3>
      <p className="muted">
        Reminders and alerts while the app is open: a notice in the app, and a system notification
        when the app is in the background and you allow it. Remembered on this device.
      </p>
      {!native && (
      <div className="notify-permission">
        <span>
          System notifications:{" "}
          <strong>
            {!supported
              ? "not supported here"
              : permission === "granted"
                ? "allowed"
                : permission === "denied"
                  ? "blocked in the browser settings"
                  : "not allowed yet"}
          </strong>
        </span>
        {supported && permission === "default" && (
          <button
            type="button"
            className="btn ghost sm"
            onClick={() => void Notification.requestPermission().then(setPermission)}
          >
            Allow
          </button>
        )}
      </div>
      )}

      <label className="notify-row">
        <input type="checkbox" checked={prefs.budgets} onChange={(e) => update({ budgets: e.target.checked })} />
        <span>
          <strong>Budgets</strong>
          <small>When a client's or board's budget reaches</small>
        </span>
        <select
          aria-label="Budget threshold"
          value={prefs.budgetAt}
          disabled={!prefs.budgets}
          onChange={(e) => update({ budgetAt: Number(e.target.value) })}
        >
          {[0.7, 0.8, 0.9].map((v) => (
            <option key={v} value={v}>
              {Math.round(v * 100)}%
            </option>
          ))}
        </select>
      </label>

      {canTrack && (
        <>
          <label className="notify-row">
            <input type="checkbox" checked={prefs.timer} onChange={(e) => update({ timer: e.target.checked })} />
            <span>
              <strong>Forgotten timer</strong>
              <small>When a timer has been running for</small>
            </span>
            <select
              aria-label="Timer running for"
              value={prefs.timerHours}
              disabled={!prefs.timer}
              onChange={(e) => update({ timerHours: Number(e.target.value) })}
            >
              {[1, 2, 3, 4, 6, 8].map((h) => (
                <option key={h} value={h}>
                  {h} h
                </option>
              ))}
            </select>
          </label>
          <label className="notify-row">
            <input
              type="checkbox"
              checked={prefs.nothingToday}
              onChange={(e) => update({ nothingToday: e.target.checked })}
            />
            <span>
              <strong>Nothing tracked today</strong>
              <small>A reminder at this time if you have tracked no time today</small>
            </span>
            <input
              type="time"
              aria-label="Reminder time"
              value={prefs.nothingAt}
              disabled={!prefs.nothingToday}
              onChange={(e) => e.target.value && update({ nothingAt: e.target.value })}
            />
          </label>
          <div className="notify-row notify-row-group">
            <span>
              <strong>Pomodoro</strong>
              <small>At the end of each focus or break</small>
            </span>
            <div className="notify-checks">
              <label>
                <input
                  type="checkbox"
                  checked={prefs.pomodoroSound}
                  onChange={(e) => update({ pomodoroSound: e.target.checked })}
                />
                Sound
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={prefs.pomodoroSystem}
                  onChange={(e) => update({ pomodoroSystem: e.target.checked })}
                />
                System notification
              </label>
            </div>
          </div>
        </>
      )}
      <p className="muted small">
        Push to a closed app and email summaries are not here yet.
      </p>
    </div>
    <BrowserOnly section="notifications" title="Email" text="Which emails Naykit sends you is chosen in the browser.">
      <EmailPrefsCard />
    </BrowserOnly>
    </>
  );
}

/**
 * Settings > Notifications > Email: the switchable emails, kept on the server for this
 * login (worker/routes/emailPrefs.ts). Shown only while the server sends email.
 */
function EmailPrefsCard() {
  const { canTrack } = usePerms();
  // Getting-started emails and budget alerts go to account owners only
  // (worker/lib/onboarding.ts, worker/lib/budgetAlerts.ts).
  const isOwner = useAuth().user?.role === "owner";
  const [enabled, setEnabled] = useState(false);
  const [prefs, setPrefsState] = useState<EmailPrefs | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let live = true;
    api
      .authConfig()
      .then((c) => {
        if (!live || c.email_flows !== true) return;
        setEnabled(true);
        return api.getEmailPrefs().then((r) => live && setPrefsState(r.prefs));
      })
      .catch((e) => live && setError(e instanceof Error ? e.message : "Failed"));
    return () => {
      live = false;
    };
  }, []);

  async function save(patch: Partial<EmailPrefs>) {
    if (!prefs) return;
    const before = prefs;
    setPrefsState({ ...prefs, ...patch });
    setSaving(true);
    setError(null);
    try {
      const r = await api.updateEmailPrefs(patch);
      setPrefsState(r.prefs);
    } catch (e) {
      setPrefsState(before);
      setError(e instanceof Error ? e.message : "Failed");
    } finally {
      setSaving(false);
    }
  }

  if (!enabled) return null;
  return (
    <div className="settings-card">
      <h3>Email</h3>
      <p className="muted">
        Sent to your email address, whichever device you use. Each of these emails has a link to turn it off.
      </p>
      {!prefs ? (
        error ? <div className="auth-error">{error}</div> : <div className="spinner" />
      ) : (
        <>
          <label className="notify-row">
            <input
              type="checkbox"
              checked={prefs.security_alerts}
              disabled={saving}
              onChange={(e) => void save({ security_alerts: e.target.checked })}
            />
            <span>
              <strong>Security alerts</strong>
              <small>A sign-in from a new device, a new AI app connected, a new API key</small>
            </span>
          </label>
          {canTrack && (
            <label className="notify-row">
              <input
                type="checkbox"
                checked={prefs.timer_running}
                disabled={saving}
                onChange={(e) => void save({ timer_running: e.target.checked })}
              />
              <span>
                <strong>Timer still running</strong>
                <small>Once per timer, when it has been running for</small>
              </span>
              <select
                aria-label="Email when a timer has been running for"
                value={prefs.timer_hours}
                disabled={!prefs.timer_running || saving}
                onChange={(e) => void save({ timer_hours: Number(e.target.value) })}
              >
                {[1, 2, 3, 4, 5, 6, 8, 10, 12].map((h) => (
                  <option key={h} value={h}>
                    {h} h
                  </option>
                ))}
              </select>
            </label>
          )}
          {isOwner && (
            <label className="notify-row">
              <input
                type="checkbox"
                checked={prefs.onboarding_tips}
                disabled={saving}
                onChange={(e) => void save({ onboarding_tips: e.target.checked })}
              />
              <span>
                <strong>Getting started</strong>
                <small>A welcome when you confirm your email, and one email with tips a few days later</small>
              </span>
            </label>
          )}
          {isOwner && (
            <label className="notify-row">
              <input
                type="checkbox"
                checked={prefs.budget_alerts}
                disabled={saving}
                onChange={(e) => void save({ budget_alerts: e.target.checked })}
              />
              <span>
                <strong>Budget alerts</strong>
                <small>When a client's or board's budget reaches 80%, and when it is used up (Pro)</small>
              </span>
            </label>
          )}
          {error && <div className="auth-error">{error}</div>}
        </>
      )}
      <p className="muted small">
        Emails about your password, your account or login being deleted, and being added to, changed in or removed
        from an account are always sent.
      </p>
    </div>
  );
}

// -------------------------------------------------------------- Appearance

function AppearanceSection() {
  const { user } = useAuth();
  const [teamMode, setTeamModeState] = useState<TeamMode>(getTeamMode());
  const [mode, setMode] = useState<ThemeMode>(getThemeMode());
  const [skin, setSkinState] = useState<Skin>(getSkin());
  const skins: { id: Skin; label: string }[] = [
    { id: "default", label: "Classic" },
    { id: "glass", label: "Liquid Glass" },
  ];
  const options: { id: ThemeMode; label: string }[] = [
    { id: "dark", label: "Dark" },
    { id: "light", label: "Light" },
    { id: "system", label: "Match system" },
  ];
  return (
    <div className="settings-card">
      <h3>Appearance</h3>
      <p className="muted">Remembered on this device.</p>
      <div className="theme-options">
        <Segmented
          label="Theme"
          value={mode}
          options={options}
          onChange={(id) => {
            setMode(id);
            setThemeMode(id);
          }}
        />
        <Segmented
          label="Board style"
          value={skin}
          options={skins}
          onChange={(id) => {
            setSkinState(id);
            setSkin(id);
          }}
        />
      </div>
      {user?.role === "owner" && (
        <div className="team-mode">
          <h4>Team features</h4>
          <Segmented
            label="Team features"
            value={teamMode}
            options={[
              { id: "auto", label: "Auto" },
              { id: "show", label: "Always" },
              { id: "hide", label: "Off" },
            ]}
            onChange={(id) => {
              setTeamModeState(id);
              setTeamMode(id);
            }}
          />
          <p className="muted small">
            {teamMode === "auto"
              ? "Shown once someone else joins your account; working alone keeps the interface simple."
              : teamMode === "show"
                ? "Always shown, even while you work alone."
                : "Hidden while you work alone, Members included. Nothing is deleted or locked; switch back any time."}
          </p>
        </div>
      )}
      <InstallApp />
      <details className="display-info">
        <summary className="muted">Display info</summary>
        <DisplayInfo />
      </details>
    </div>
  );
}

/** Install as an app: the browser's dialog where it offers one, the Safari steps on iPhone/iPad. */
function InstallApp() {
  const { canPrompt, iosHint, installed } = useInstall();
  if (nativeHost()) return null; // NativeAppCard
  return (
    <div className="settings-form">
      <h4>App</h4>
      {installed ? (
        <p className="muted small">Naykit is installed on this device and runs in its own window.</p>
      ) : canPrompt ? (
        <>
          <p className="muted small">Install Naykit to open it from your dock or home screen, in its own window.</p>
          <button type="button" className="btn" onClick={() => void promptInstall()}>
            Install app
          </button>
        </>
      ) : iosHint ? (
        <p className="muted small">
          To install Naykit, tap <strong>Share</strong> in Safari, then <strong>Add to Home Screen</strong>.
        </p>
      ) : (
        <p className="muted small">
          This browser does not offer to install Naykit from the page. In Chrome or Edge, use the install icon in
          the address bar.
        </p>
      )}
    </div>
  );
}

/** Screen and safe-area numbers, to diagnose layout issues on a device. */
function DisplayInfo() {
  const [info, setInfo] = useState(viewportInfo);
  useEffect(() => {
    const update = () => setInfo(viewportInfo());
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  return (
    <code className="display-info-text">
      {`standalone ${info.standalone} · viewport ${info.innerWidth}×${info.innerHeight} · screen height ${info.screenHeight} · inset top ${info.insetTop} bottom ${info.insetBottom} · shortfall ${info.shortfall}`}
    </code>
  );
}

// -------------------------------------------------------------------- Data

function DataSection() {
  const { user } = useAuth();
  return (
    <div className="settings-card">
      <h3>Data</h3>
      <p className="muted">
        Back up and restore your tracked time. Importing the same file twice never creates duplicates.
      </p>
      <div className="settings-actions">
        <a className="btn accent" href={api.timeEntriesExportUrl} download>
          ⬇ Full backup (CSV)
        </a>
        <CsvImport className="btn accent" />
      </div>
      {user?.role === "member" && (
        <p className="muted small">Imported time entries are recorded as yours.</p>
      )}
      <p className="muted small">
        A complete copy of your account (boards, tasks, steps, clients) is under Account → Your data.
      </p>
    </div>
  );
}

// ------------------------------------------------------------------- Shell

// AGPL-3.0 section 13: users of the hosted service get a link to the source.
const SOURCE_URL = "https://github.com/Naykitin/task-manager";

/** The open section is kept by the app, so the account menu can open Settings at one. */
export function Settings({ section, onSection }: { section: Section; onSection: (s: Section) => void }) {
  const { user } = useAuth();
  const perms = usePerms();
  const features = useFeatures();
  const setSection = onSection;
  const native = nativeHost();
  const sections = visibleSections(user, features);
  // The role may change while Settings is open: fall back to a section that still exists.
  const current: Section = sections.some((s) => s.id === section) ? section : "account";
  return (
    <div className="settings">
      <div className="settings-side">
        <Segmented
          kind="nav"
          bare
          label="Settings sections"
          className="settings-nav"
          itemClassName="settings-tab"
          value={current}
          options={sections}
          onChange={setSection}
        />
        <Raccoon pose={SECTION_POSE[current]} size={132} className="settings-raccoon" />
      </div>
      <div className="settings-body">
        {current === "account" && (
          <>
            <AccountSection />
            <BrowserOnly
              section="account"
              title="Password and devices"
              text="Your password, sign-in methods, signed-in devices and deleting the account are managed in the browser."
            >
              {null}
            </BrowserOnly>
            <YourDataSection />
          </>
        )}
        {current === "plan" && <PlanSettings />}
        {current === "members" && user?.role === "owner" &&
          (perms.hasPro ? (
            <BrowserOnly section="members" title="Members" text="People and what they may see are managed in the browser.">
              <MembersSection />
            </BrowserOnly>
          ) : (
            <ProGate feature="Members" raccoon={false}>
              <p className="muted">Invite people to your boards as members or read-only viewers, limited to the clients you choose.</p>
            </ProGate>
          ))}
        {current === "time" && <TimeSection />}
        {current === "pomodoro" && <PomodoroSettings />}
        {current === "notifications" && <NotificationsSection />}
        {current === "clients" && <Clients />}
        {current === "appearance" && (
          <>
            <AppearanceSection />
            {native && <NativeAppCard host={native} />}
          </>
        )}
        {current === "data" && <DataSection />}
        {current === "integrations" && (
          <BrowserOnly section="integrations" title="Integrations" text="AI assistants, API keys and the Anthropic key are connected in the browser.">
            <Integrations />
            {user?.role !== "viewer" && <AiSection />}
          </BrowserOnly>
        )}
        <p className="settings-foot muted">
          {native ? "The Naykit service and web app are" : "Naykit is"} open source under the AGPL-3.0.{" "}
          <a href={SOURCE_URL} target="_blank" rel="noreferrer noopener">
            Source code
          </a>
          <SiteFooterLinks />
        </p>
      </div>
    </div>
  );
}

/** About / Terms / Privacy / Support after the source link, once the public site is served. */
function SiteFooterLinks() {
  const links = useSiteLinks();
  if (!links) return null;
  return (
    <>
      {" · "}
      <a href={links.about} target="_blank" rel="noopener">
        About Naykit
      </a>
      {" · "}
      <a href={links.terms} target="_blank" rel="noopener">
        Terms
      </a>
      {" · "}
      <a href={links.privacy} target="_blank" rel="noopener">
        Privacy
      </a>
      {links.support && (
        <>
          {" · "}
          <a href={links.support}>Support</a>
        </>
      )}
    </>
  );
}

/** "Chrome on Windows" from a User-Agent; the raw string is only a fallback. */
function deviceLabel(ua: string | null): string {
  if (!ua) return "Unknown device";
  const browser = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Firefox\//.test(ua) ? "Firefox"
    : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : null;
  const os = /Windows/.test(ua) ? "Windows" : /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android"
    : /Mac OS X/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : null;
  return browser && os ? `${browser} on ${os}` : browser ?? os ?? ua.slice(0, 40);
}

/** Signed-in devices of this login (browsers and native apps), each can be signed out. */
function DeviceList() {
  const [devices, setDevices] = useState<{ sessions: DeviceSession[]; apps?: DeviceApp[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    api.listSessions().then(setDevices).catch((e) => setError(e instanceof Error ? e.message : "Failed"));
  }, []);
  useEffect(load, [load]);

  async function signOut(id: string) {
    setError(null);
    try {
      await api.revokeSession(id);
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed");
    }
  }

  if (!devices) return error ? <div className="auth-error">{error}</div> : null;
  const rows = [
    ...(devices.apps ?? []).map((a) => ({ ...a, label: a.device_name ? `${a.app_name} · ${a.device_name}` : a.app_name, title: undefined })),
    ...devices.sessions.map((s) => ({ ...s, label: deviceLabel(s.user_agent), title: s.user_agent ?? undefined })),
  ];
  return (
    <>
      {error && <div className="auth-error">{error}</div>}
      <div className="table-scroll">
        <table className="ts-table">
          <thead>
            <tr>
              <th>Device</th>
              <th>Signed in</th>
              <th>Last active</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={s.id}>
                <td title={s.title}>
                  {s.label}
                  {s.current && <span className="muted"> · this device</span>}
                </td>
                <td>{formatDateTime(s.created_at)}</td>
                <td>{s.last_seen_at ? formatDateTime(s.last_seen_at) : "—"}</td>
                <td>
                  {!s.current && (
                    <button type="button" className="btn ghost sm" onClick={() => void signOut(s.id)}>
                      Sign out
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
