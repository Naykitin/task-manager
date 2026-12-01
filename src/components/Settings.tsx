import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { AccountMember } from "../../shared/types.ts";
import { api, type AppSettings } from "../api.ts";
import { formatDateTime } from "../format.ts";
import { useAuth } from "../auth.tsx";
import { getThemeMode, setThemeMode, type ThemeMode } from "../theme.ts";
import { ConfirmModal } from "./ConfirmModal.tsx";
import { CsvImport } from "./CsvImport.tsx";
import { Clients } from "./Clients.tsx";
import { Integrations } from "./Integrations.tsx";
import { PomodoroSettings } from "./PomodoroSettings.tsx";
import { PasswordInput } from "./PasswordInput.tsx";

type Section = "account" | "members" | "ai" | "time" | "pomodoro" | "clients" | "appearance" | "data" | "integrations";

const SECTIONS: { id: Section; label: string }[] = [
  { id: "account", label: "Account" },
  { id: "members", label: "Members" },
  { id: "ai", label: "AI & Voice" },
  { id: "time", label: "Time tracking" },
  { id: "pomodoro", label: "Pomodoro" },
  { id: "clients", label: "Clients" },
  { id: "appearance", label: "Appearance" },
  { id: "data", label: "Data" },
  { id: "integrations", label: "Integrations" },
];

function useSettings() {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.getSettings().then(setSettings).catch((e) => setError(e.message));
  }, []);
  return { settings, setSettings, error };
}

// ---------------------------------------------------------------- Account

function AccountSection() {
  const { user } = useAuth();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmOut, setConfirmOut] = useState(false);

  async function changePassword(e: FormEvent) {
    e.preventDefault();
    setMsg(null);
    if (next !== again) return setMsg({ ok: false, text: "The new passwords do not match" });
    setBusy(true);
    try {
      await api.changePassword(current, next);
      setCurrent("");
      setNext("");
      setAgain("");
      setMsg({ ok: true, text: "Password changed. Other devices were signed out." });
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : "Failed" });
    } finally {
      setBusy(false);
    }
  }

  async function signOutEverywhere() {
    setConfirmOut(false);
    try {
      await api.signOutEverywhere();
      setMsg({ ok: true, text: "Signed out on all other devices." });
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
      {user?.role === "member" && (
        <p className="muted">You&apos;re a member of {user.account_email}&apos;s account.</p>
      )}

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
        <button className="btn primary" disabled={busy || !current || next.length < 8}>
          {busy ? "Saving…" : "Change password"}
        </button>
      </form>

      <div className="settings-form">
        <h4>Devices</h4>
        <p className="muted">Ends your session on every other phone and computer. This device stays signed in.</p>
        <button className="btn danger" onClick={() => setConfirmOut(true)}>
          Sign out everywhere else
        </button>
      </div>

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

// ----------------------------------------------------------------- Members

function MembersSection() {
  const [members, setMembers] = useState<AccountMember[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [removing, setRemoving] = useState<AccountMember | null>(null);

  const load = useCallback(
    () =>
      api
        .listMembers()
        .then(({ members }) => setMembers(members))
        .catch((e) => setError(e instanceof Error ? e.message : "Failed to load")),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);

  async function add(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      const { member } = await api.createMember(email.trim(), password);
      setEmail("");
      setPassword("");
      setMsg({ ok: true, text: `${member.email} can now sign in.` });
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
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : "Failed" });
    }
  }

  if (error) return <div className="auth-error">{error}</div>;
  if (!members) return <div className="spinner" />;

  return (
    <div className="settings-card">
      <h3>Members</h3>
      <p className="muted">
        Members sign in with their own email and password and work on the same boards, tasks, clients and
        checklists. Each person has their own timer and Pomodoro. Members can see client rates and amounts in
        the Timesheet.
      </p>

      {members.length === 0 ? (
        <div className="empty-block">No members yet.</div>
      ) : (
        <ul className="member-list">
          {members.map((m) => (
            <li key={m.id} className="member-row">
              <span className="member-email">{m.email}</span>
              <span className="muted small">added {formatDateTime(m.created_at)}</span>
              <button className="btn danger sm" onClick={() => setRemoving(m)}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}

      <form onSubmit={add} className="settings-form">
        <h4>Add a member</h4>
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
          <PasswordInput autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        <button className="btn primary" disabled={busy || !email.trim() || password.length < 8}>
          {busy ? "Adding…" : "Add member"}
        </button>
      </form>

      {msg && <div className={msg.ok ? "settings-ok" : "auth-error"}>{msg.text}</div>}
      {removing && (
        <ConfirmModal
          title="Remove member"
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

  if (user?.role === "member") {
    return (
      <div className="settings-card">
        <h3>AI &amp; Voice</h3>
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
      <h3>AI &amp; Voice</h3>

      <label className="switch-row">
        <input
          type="checkbox"
          checked={settings.voice_enabled}
          disabled={busy}
          onChange={(e) => run(() => api.updateSettings({ voice_enabled: e.target.checked }))}
        />
        <span>
          <strong>Dictation and AI task generation</strong>
          <small>
            Shows &ldquo;Add tasks via voice/text&rdquo; on your boards. Claude turns a note into task proposals you
            review before anything is added.
          </small>
        </span>
      </label>
      {settings.voice_enabled && !a.configured && (
        <div className="auth-error">Turned on, but no API key is available yet - add one below.</div>
      )}

      <div className="settings-form">
        <h4>Anthropic API key</h4>
        <p className="muted">
          {a.configured
            ? a.source === "user"
              ? `Using your saved key (ends in ${a.last4 ?? "????"}).`
              : "Using the server-wide key. You can save your own to override it."
            : "No key yet."}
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
              {busy ? "Checking…" : a.source === "user" ? "Replace key" : "Save key"}
            </button>
            {a.source === "user" && (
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
          message="Delete your saved Anthropic key? AI task generation will stop working unless a server-wide key exists."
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

  return (
    <div className="settings-card">
      <h3>Time tracking</h3>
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

// -------------------------------------------------------------- Appearance

function AppearanceSection() {
  const [mode, setMode] = useState<ThemeMode>(getThemeMode());
  const options: { id: ThemeMode; label: string }[] = [
    { id: "dark", label: "Dark" },
    { id: "light", label: "Light" },
    { id: "system", label: "Match system" },
  ];
  return (
    <div className="settings-card">
      <h3>Appearance</h3>
      <p className="muted">Remembered on this device.</p>
      <div className="theme-options" role="radiogroup" aria-label="Theme">
        {options.map((o) => (
          <button
            key={o.id}
            role="radio"
            aria-checked={mode === o.id}
            className={mode === o.id ? "btn primary" : "btn ghost"}
            onClick={() => {
              setMode(o.id);
              setThemeMode(o.id);
            }}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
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
        For a complete database backup (boards, tasks, steps) use <code>wrangler d1 export</code> or D1 Time
        Travel.
      </p>
    </div>
  );
}

// ------------------------------------------------------------------- Shell

export function Settings() {
  const { user } = useAuth();
  const [section, setSection] = useState<Section>("account");
  // Members is owner-only; a member never sees the tab.
  const sections = SECTIONS.filter((s) => s.id !== "members" || user?.role === "owner");
  return (
    <div className="settings">
      <nav className="settings-nav" aria-label="Settings sections">
        {sections.map((s) => (
          <button
            key={s.id}
            className={section === s.id ? "settings-tab active" : "settings-tab"}
            onClick={() => setSection(s.id)}
          >
            {s.label}
          </button>
        ))}
      </nav>
      <div className="settings-body">
        {section === "account" && <AccountSection />}
        {section === "members" && user?.role === "owner" && <MembersSection />}
        {section === "ai" && <AiSection />}
        {section === "time" && <TimeSection />}
        {section === "pomodoro" && <PomodoroSettings />}
        {section === "clients" && <Clients />}
        {section === "appearance" && <AppearanceSection />}
        {section === "data" && <DataSection />}
        {section === "integrations" && <Integrations />}
      </div>
    </div>
  );
}
