import type {
  RelationType,
  Person,
  AccountMember,
  ApplyNewTaskInput,
  Board,
  BoardDetail,
  ChecklistItem,
  Client,
  ClientLink,
  Column,
  PomodoroSession,
  PomodoroSettings,
  StructuringResult,
  Task,
  TimeEntry,
  TimesheetResponse,
  User,
  VoiceNote,
  BudgetSetting,
  ReportResponse,
} from "../shared/types.ts";

export interface ImportResult {
  dry_run: boolean;
  format: "full" | "timesheet";
  rows: number;
  imported: number;
  skipped_duplicates: number;
  created_boards: number;
  created_tasks: number;
  invalid: number;
  problems: { line: number; reason: string }[];
}

import type { Interval, PaidPlan, PlanChoice } from "../shared/plans.ts";
import { clientId } from "./live.ts";
import { nativeHost } from "./host.ts";
import { localZone } from "./zone.ts";

export interface AppSettings {
  voice_enabled: boolean;
  /** Owner only: members and viewers may see rates and amounts. */
  members_see_money?: boolean;
  members_see_activity?: boolean;
  auto_stop_hours: number;
  parallel_timers: boolean;
  pomodoro: PomodoroSettings;
  anthropic: { configured: boolean; source: "user" | null; last4: string | null };
  encryption_available: boolean;
}

/** Role and, for a viewer, which clients they may see. */
export interface MemberInput {
  role?: "member" | "viewer";
  viewer_scope?: "all" | "selected";
  client_ids?: string[];
}

export interface ClientInput {
  name: string;
  color?: string | null;
  is_personal?: boolean;
  rate_minor?: number | null;
  currency?: string;
}

/** "" = all clients, "none" = boards without a client, else a client id. */
const clientQuery = (id: string) => (id ? `&client_id=${encodeURIComponent(id)}` : "");
/** "" = everyone, else a user id of the account. */
const personQuery = (id: string) => (id ? `&user_id=${encodeURIComponent(id)}` : "");

const periodQuery = (start: string, end: string) => {
  const { tz, tzOffset } = localZone();
  return `start=${start}&end=${end}&tz=${encodeURIComponent(tz)}&tzOffset=${tzOffset}`;
};

export interface ActiveTimer {
  entry_id: string;
  started_at: string;
  task_id: string;
  task_title: string;
  board_id: string;
  board_name: string;
  client_id?: string | null;
  client_name?: string | null;
  elapsed_seconds: number;
}

/** A colleague's running timer (GET /api/timer/team). */
export interface TeamTimer {
  /** entry_id, started_at and elapsed_seconds: owner only (members get who and which task). */
  entry_id?: string;
  user_id: string;
  email: string;
  name: string | null;
  avatar: string | null;
  avatar_tone: string | null;
  started_at?: string;
  elapsed_seconds?: number;
  task_id: string;
  task_title: string;
  board_id: string;
  board_name: string;
  client_name: string | null;
}

export interface PomodoroState {
  session: PomodoroSession | null;
  settings: PomodoroSettings;
}

/** Fired after a 403 so the auth state re-reads /api/auth/me. */
export const PERMISSIONS_EVENT = "permissions-maybe-changed";

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    /** The error response body (e.g. an edit conflict's current task). */
    public data: unknown = null,
  ) {
    super(message);
  }
}

/** 409 from a PATCH with `base`: someone changed the same field meanwhile. */
export interface EditConflict {
  code: "edit_conflict";
  /** Fields that conflict (empty: too many simultaneous changes, try again). */
  fields: string[];
  /** Login that changed it, or null when the caller may not see colleagues' activity. */
  updated_by: string | null;
  /** The caller's own login (another tab, an AI assistant). */
  updated_by_you?: boolean;
  /** The current record, whichever kind was edited. */
  task?: Task;
  client?: Client;
  board?: Board;
  item?: ChecklistItem;
}

export function editConflictOf(e: unknown): EditConflict | null {
  if (!(e instanceof ApiError) || e.status !== 409) return null;
  const d = e.data as Partial<EditConflict> | null;
  return d?.code === "edit_conflict" ? ({ fields: [], updated_by: null, ...d } as EditConflict) : null;
}

export interface DeviceSession {
  id: string;
  created_at: string;
  last_seen_at: string | null;
  user_agent: string | null;
  /** The session making this request. */
  current: boolean;
}

/** A computer or phone signed in with a native app (Naykit for Windows, for Android). */
export interface DeviceApp {
  id: string;
  app_name: string;
  device_name: string | null;
  created_at: string;
  last_seen_at: string;
  /** The app making this request. */
  current: boolean;
}

/** Switchable emails of the signed-in login (GET/PATCH /api/account/email-prefs). */
export interface EmailPrefs {
  security_alerts: boolean;
  timer_running: boolean;
  /** 1-12 */
  timer_hours: number;
  /** The welcome and one follow-up with tips (owners only receive them). */
  onboarding_tips: boolean;
  /** A budget at 80% or used up (owners only receive them). */
  budget_alerts: boolean;
}

export interface SignOutResult {
  ok: true;
  /** google: "Continue with Google" links removed (with "also revoke"). */
  revoked: { oauth_tokens: number; api_keys: number; google?: number };
}

/** What "Delete account" removes: the whole account (owner) or one login. */
/** GET /api/billing: the paid plan as the owner sees it. Prices in cents, tax included. */
export interface Billing {
  open: boolean;
  plan: User["plan"];
  prices: { currency: string } & Record<PaidPlan, Record<Interval, number>>;
  subscription: {
    status: string;
    plan: PaidPlan;
    interval: Interval;
    period_ends_at: string | null;
    cancel_at: string | null;
    /** False: managed through the link in Paddle's receipt only. */
    portal: boolean;
  } | null;
}

export type DeletionSummary =
  | { scope: "account"; boards: number; tasks: number; time_entries: number; clients: number; members: number }
  | { scope: "login"; time_entries: number };

async function request<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  // x-client-id lets the server skip echoing our own change back to this tab.
  const headers: Record<string, string> = {
    "x-client-id": clientId,
    ...(options.body != null ? { "content-type": "application/json" } : {}),
    ...((options.headers as Record<string, string> | undefined) ?? {}),
  };
  const native = nativeHost();
  const res = native
    ? await native.request(path, {
        method: options.method ?? "GET",
        headers,
        body: typeof options.body === "string" ? options.body : null,
      })
    : await fetch(path, {
        credentials: "same-origin",
        ...options,
        headers,
      });
  if (!res.ok) {
    // The server said "not allowed": our idea of the role may be stale.
    if (res.status === 403 && !path.startsWith("/api/auth/")) {
      window.dispatchEvent(new Event(PERMISSIONS_EVENT));
    }
    let message = res.statusText;
    let data: unknown = null;
    try {
      data = await res.json();
      const err = (data as { error?: string } | null)?.error;
      if (err) message = err;
    } catch {
      /* non-JSON error */
    }
    throw new ApiError(res.status, message, data);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export const api = {
  // ---- Auth ----
  /** terms_version: the version the person ticked (null while consent is off). */
  register: (
    email: string,
    password: string,
    terms_version: string | null,
    turnstile_token: string | null,
    /** Ticked "send me getting-started tips" (opt-in, off unless ticked). */
    tips = false,
    /** Ticked "Keep me signed in" (a 30-day cookie; otherwise it ends with the browser). */
    remember = false,
  ) =>
    request<{ user: User }>("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({
        email,
        password,
        ...(tips ? { tips: true } : {}),
        ...(remember ? { remember: true } : {}),
        ...(terms_version ? { terms_version } : {}),
        ...(turnstile_token ? { turnstile_token } : {}),
      }),
    }),
  /** What the sign-in forms need; each null when that feature is off. */
  authConfig: () =>
    request<{
      terms_version: string | null;
      turnstile_site_key: string | null;
      email_flows?: boolean;
      site_url?: string | null;
      support_email?: string | null;
      /** "Continue with Google" is configured on the server. */
      google_enabled?: boolean;
    }>("/api/auth/config"),
  /** Always the same answer, whether or not the address has an account. */
  requestPasswordReset: (email: string, turnstile_token: string | null) =>
    request<{ ok: true; message: string }>("/api/auth/password-reset/request", {
      method: "POST",
      body: JSON.stringify({ email, ...(turnstile_token ? { turnstile_token } : {}) }),
    }),
  confirmPasswordReset: (token: string, password: string) =>
    request<{ ok: true }>("/api/auth/password-reset/confirm", {
      method: "POST",
      body: JSON.stringify({ token, password }),
    }),
  verifyEmail: (token: string) =>
    request<{ ok: true }>("/api/auth/verify-email", { method: "POST", body: JSON.stringify({ token }) }),
  resendVerification: () =>
    request<{ ok: true; email_verified: boolean }>("/api/account/verify-email/resend", { method: "POST", body: "{}" }),
  finishOnboarding: () => request<{ user: User }>("/api/account/onboarding", { method: "POST", body: "{}" }),
  acceptTerms: (version: string) =>
    request<{ user: User }>("/api/account/terms", {
      method: "POST",
      body: JSON.stringify({ version }),
    }),
  /** remember: "Keep me signed in" (a 30-day cookie; otherwise it ends with the browser). */
  login: (email: string, password: string, turnstile_token: string | null, remember = false) =>
    request<{ user: User }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({
        email,
        password,
        ...(remember ? { remember: true } : {}),
        ...(turnstile_token ? { turnstile_token } : {}),
      }),
    }),
  logout: () => request<{ ok: true }>("/api/auth/logout", { method: "POST" }),
  me: () => request<{ user: User }>("/api/auth/me"),

  // ---- Boards / columns ----
  listBoards: () => request<{ boards: Board[] }>("/api/boards"),
  createBoard: (name: string, client_id?: string | null) =>
    request<{ board: Board }>("/api/boards", {
      method: "POST",
      body: JSON.stringify({ name, client_id }),
    }),
  getBoard: (id: string) => request<{ board: BoardDetail }>(`/api/boards/${id}`),
  updateBoard: (
    id: string,
    patch: {
      name?: string;
      client_id?: string | null;
      pomodoro_enabled?: boolean;
      private?: boolean;
      budget?: BudgetSetting | null;
      /** Name/budget the dialog started from (edit conflict check). */
      base?: { name?: string; budget?: BudgetSetting | null };
    },
  ) =>
    request<{ board: Board }>(`/api/boards/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteBoard: (id: string) =>
    request<{ ok: true }>(`/api/boards/${id}`, { method: "DELETE" }),
  createColumn: (board_id: string, name: string) =>
    request<{ column: Column }>("/api/columns", {
      method: "POST",
      body: JSON.stringify({ board_id, name }),
    }),
  updateColumn: (id: string, patch: { name?: string; position?: number }) =>
    request<{ column: Column }>(`/api/columns/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  reorderColumns: (boardId: string, column_ids: string[]) =>
    request<{ columns: Column[] }>(`/api/boards/${boardId}/columns/order`, {
      method: "PUT",
      body: JSON.stringify({ column_ids }),
    }),
  deleteColumn: (id: string) =>
    request<{ ok: true }>(`/api/columns/${id}`, { method: "DELETE" }),

  // ---- Clients ----
  listClients: () => request<{ clients: Client[] }>("/api/clients"),
  createClient: (body: ClientInput) =>
    request<{ client: Client }>("/api/clients", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateClient: (
    id: string,
    patch: Partial<ClientInput> & {
      archived?: boolean;
      budget?: BudgetSetting | null;
      /** The values the form started from (edit conflict check); `force` overwrites. */
      base?: Partial<ClientInput> & { budget?: BudgetSetting | null };
      force?: boolean;
    },
  ) =>
    request<{ client: Client }>(`/api/clients/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteClient: (id: string) =>
    request<{ ok: true }>(`/api/clients/${id}`, { method: "DELETE" }),
  // ---- Paid Pro (owner, browser) ----
  billing: () => request<Billing>("/api/billing"),
  buyPlan: (to: PlanChoice) => request<{ url: string }>("/api/billing/checkout", { method: "POST", body: JSON.stringify(to) }),
  /** What moving the live subscription costs now, in cents. */
  previewPlan: (to: PlanChoice) =>
    request<{ amount: number; currency: string; next_at: string | null }>("/api/billing/preview", { method: "POST", body: JSON.stringify(to) }),
  /** Charges the card. `amount`: what the person saw and agreed to. */
  changePlan: (to: PlanChoice, amount: number) =>
    request<{ ok: true }>("/api/billing/change", { method: "POST", body: JSON.stringify({ ...to, amount }) }),
  billingPortal: () => request<{ url: string }>("/api/billing/portal", { method: "POST" }),
  refreshBilling: () => request<{ ok: true }>("/api/billing/refresh", { method: "POST" }),

  // ---- Read-only client link (owner, Pro) ----
  clientLink: (id: string) => request<{ link: ClientLink | null }>(`/api/clients/${id}/link`),
  saveClientLink: (
    id: string,
    body: { show_money?: boolean; show_people?: boolean; show_descriptions?: boolean; expires_at?: string | null },
  ) => request<{ link: ClientLink }>(`/api/clients/${id}/link`, { method: "PUT", body: JSON.stringify(body) }),
  rotateClientLink: (id: string) => request<{ link: ClientLink }>(`/api/clients/${id}/link/rotate`, { method: "POST" }),
  revokeClientLink: (id: string) => request<{ ok: true }>(`/api/clients/${id}/link`, { method: "DELETE" }),

  // ---- Active timer (any board) ----
  activeTimer: () => request<{ active: ActiveTimer | null; timers?: ActiveTimer[] }>("/api/timer/active"),
  teamTimers: () => request<{ running: TeamTimer[] }>("/api/timer/team"),

  // ---- Pomodoro ----
  pomodoro: () => request<PomodoroState>("/api/pomodoro"),
  pomodoroStart: (task_id: string) =>
    request<PomodoroState>("/api/pomodoro/start", {
      method: "POST",
      body: JSON.stringify({ task_id }),
    }),
  pomodoroAction: (action: "next" | "pause" | "resume" | "skip" | "stop") =>
    request<PomodoroState>(`/api/pomodoro/${action}`, { method: "POST", body: "{}" }),

  // ---- Tasks ----
  createTask: (column_id: string, title: string, description?: string, assignee_id?: string | null) =>
    request<{ task: Task }>("/api/tasks", {
      method: "POST",
      body: JSON.stringify({ column_id, title, description, assignee_id }),
    }),
  /** `base`: the values the editor started from (edit conflict check); `force`: overwrite anyway. */
  updateTask: (
    id: string,
    patch: {
      title?: string;
      description?: string;
      assignee_id?: string | null;
      base?: { title: string; description: string | null; assignee_id: string | null };
      force?: boolean;
    },
  ) =>
    request<{ task: Task }>(`/api/tasks/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  addChecklistItems: (taskId: string, items: string[]) =>
    request<{ items: ChecklistItem[] }>(`/api/tasks/${taskId}/checklist`, {
      method: "POST",
      body: JSON.stringify({ items }),
    }),
  updateChecklistItem: (id: string, patch: { text?: string; done?: boolean; base?: { text: string } }) =>
    request<{ item: ChecklistItem }>(`/api/checklist/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteChecklistItem: (id: string) =>
    request<{ ok: true }>(`/api/checklist/${id}`, { method: "DELETE" }),
  reorderChecklist: (taskId: string, item_ids: string[]) =>
    request<{ items: ChecklistItem[] }>(`/api/tasks/${taskId}/checklist/order`, {
      method: "PUT",
      body: JSON.stringify({ item_ids }),
    }),
  deleteTask: (id: string) =>
    request<{ ok: true }>(`/api/tasks/${id}`, { method: "DELETE" }),
  moveTask: (id: string, column_id: string, position: number) =>
    request<{ task: Task }>(`/api/tasks/${id}/move`, {
      method: "PATCH",
      body: JSON.stringify({ column_id, position }),
    }),

  // ---- Timer ----
  startTimer: (taskId: string) =>
    request<{ entry: TimeEntry; stopped: TimeEntry | null }>(
      `/api/tasks/${taskId}/timer/start`,
      { method: "POST" },
    ),
  stopTimer: (taskId: string) =>
    request<{ entry: TimeEntry }>(`/api/tasks/${taskId}/timer/stop`, {
      method: "POST",
    }),
  timeEntries: (taskId: string) =>
    request<{ entries: TimeEntry[] }>(`/api/tasks/${taskId}/time-entries`),
  addTimeEntry: (taskId: string, started_at: string, ended_at: string) =>
    request<{ entry: TimeEntry }>(`/api/tasks/${taskId}/time-entries`, {
      method: "POST",
      body: JSON.stringify({ started_at, ended_at }),
    }),
  updateTimeEntry: (
    id: string,
    patch: { started_at?: string; ended_at?: string },
  ) =>
    request<{ entry: TimeEntry }>(`/api/time-entries/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteTimeEntry: (id: string) =>
    request<{ ok: true }>(`/api/time-entries/${id}`, { method: "DELETE" }),

  // ---- Voice notes / AI structuring ----
  createVoiceNote: (transcript: string) =>
    request<{ note: VoiceNote }>("/api/voice-notes", {
      method: "POST",
      body: JSON.stringify({ transcript }),
    }),
  getVoiceAvailability: () =>
    request<{ available: boolean }>("/api/voice-notes/availability"),
  listVoiceNotes: (status?: VoiceNote["status"]) =>
    request<{ notes: VoiceNote[] }>(
      status ? `/api/voice-notes?status=${status}` : "/api/voice-notes",
    ),
  structureVoiceNote: (id: string, boardId: string) =>
    request<StructuringResult>(`/api/voice-notes/${id}/structure`, {
      method: "POST",
      body: JSON.stringify({ board_id: boardId }),
    }),
  applyVoiceNote: (id: string, new_tasks: ApplyNewTaskInput[]) =>
    request<{ tasks: Task[] }>(`/api/voice-notes/${id}/apply`, {
      method: "POST",
      body: JSON.stringify({ new_tasks }),
    }),
  discardVoiceNote: (id: string) =>
    request<{ ok: true }>(`/api/voice-notes/${id}/discard`, { method: "POST" }),

  // ---- Settings & account ----
  getSettings: () => request<AppSettings>("/api/settings"),
  updateSettings: (patch: {
    voice_enabled?: boolean;
    members_see_money?: boolean;
    members_see_activity?: boolean;
    auto_stop_hours?: number;
    parallel_timers?: boolean;
    pomodoro?: Partial<PomodoroSettings>;
  }) =>
    request<AppSettings>("/api/settings", { method: "PATCH", body: JSON.stringify(patch) }),
  saveAnthropicKey: (key: string) =>
    request<AppSettings>("/api/settings/anthropic-key", {
      method: "PUT",
      body: JSON.stringify({ key }),
    }),
  deleteAnthropicKey: () =>
    request<AppSettings>("/api/settings/anthropic-key", { method: "DELETE" }),
  /** Also ends AI apps connected over OAuth and, with `revoke_api_keys`, API keys. */
  changePassword: (current_password: string, new_password: string, revoke_api_keys: boolean) =>
    request<SignOutResult>("/api/account/password", {
      method: "POST",
      body: JSON.stringify({ current_password, new_password, revoke_api_keys }),
    }),
  listSessions: () => request<{ sessions: DeviceSession[]; apps?: DeviceApp[] }>("/api/account/sessions"),
  /** The signed-in login's password and Google status (404 while Google sign-in is off). */
  signInMethods: () =>
    request<{ has_password: boolean; google: { email: string | null; created_at: string } | null }>(
      "/api/account/sign-in-methods",
    ),
  /** Re-authenticates (password; none for a login without one) and answers the Google URL to open. */
  linkGoogle: (password: string | null) =>
    request<{ url: string }>("/api/account/sign-in-methods/google/link", {
      method: "POST",
      body: JSON.stringify(password ? { password } : {}),
    }),
  disconnectGoogle: () => request<{ ok: true }>("/api/account/sign-in-methods/google", { method: "DELETE" }),
  getEmailPrefs: () => request<{ prefs: EmailPrefs }>("/api/account/email-prefs"),
  updateEmailPrefs: (patch: Partial<EmailPrefs>) =>
    request<{ prefs: EmailPrefs }>("/api/account/email-prefs", { method: "PATCH", body: JSON.stringify(patch) }),
  /** One-click unsubscribe from a link in an email (no sign-in). */
  unsubscribe: (token: string) =>
    request<{ ok: true; type: keyof Omit<EmailPrefs, "timer_hours"> }>("/api/email/unsubscribe", {
      method: "POST",
      body: JSON.stringify({ token }),
    }),
  revokeSession: (id: string) => request<{ ok: true }>(`/api/account/sessions/${id}`, { method: "DELETE" }),
  signOutEverywhere: (revoke_api_keys: boolean) =>
    request<SignOutResult>("/api/account/sign-out-everywhere", {
      method: "POST",
      body: JSON.stringify({ revoke_api_keys }),
    }),

  // ---- Your data: export and deletion ----
  accountExportUrl: "/api/account/export",
  deletionSummary: () => request<DeletionSummary>("/api/account/deletion-summary"),
  /** `password` null for a login without one (it must have signed in within minutes). */
  deleteAccount: (password: string | null) =>
    request<{ ok: true }>("/api/account/delete", {
      method: "POST",
      body: JSON.stringify(password === null ? { confirm: "DELETE" } : { password, confirm: "DELETE" }),
    }),

  // ---- Account members (owner only) ----
  listMembers: () => request<{ members: AccountMember[] }>("/api/account/members"),
  // POST, not GET: the search text stays out of URLs and request logs.
  searchTasks: (q: string, limit = 8) =>
    request<{ tasks: { id: string; title: string; board_name: string; column_name: string }[] }>("/api/tasks/search", {
      method: "POST",
      body: JSON.stringify({ q, limit }),
    }),
  addTaskLink: (taskId: string, body: { task_id: string; relation_type: RelationType; direction: "outgoing" | "incoming" }) =>
    request<{ ok: true }>(`/api/tasks/${taskId}/links`, { method: "POST", body: JSON.stringify(body) }),
  removeTaskLink: (taskId: string, otherId: string, relation: RelationType, direction: "outgoing" | "incoming") =>
    request<{ ok: true }>(
      `/api/tasks/${taskId}/links?task_id=${encodeURIComponent(otherId)}&relation_type=${relation}&direction=${direction}`,
      { method: "DELETE" },
    ),
  updateProfile: (patch: { display_name?: string | null; avatar?: string | null; avatar_tone?: string | null }) =>
    request<{ ok: true }>("/api/account/profile", { method: "PATCH", body: JSON.stringify(patch) }),
  people: (boardId?: string) =>
    request<{ people: Person[] }>(`/api/account/people${boardId ? `?board_id=${encodeURIComponent(boardId)}` : ""}`),
  createMember: (input: MemberInput & { email: string; password: string }) =>
    request<{ member: AccountMember }>("/api/account/members", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateMember: (id: string, patch: MemberInput) =>
    request<{ member: AccountMember }>(`/api/account/members/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteMember: (id: string) =>
    request<{ ok: true }>(`/api/account/members/${id}`, { method: "DELETE" }),

  // ---- Time entry backup ----
  timeEntriesExportUrl: "/api/time-entries/export",
  importTimeEntries: (csv: string, dry_run: boolean) =>
    request<ImportResult>("/api/time-entries/import", {
      method: "POST",
      body: JSON.stringify({
        csv,
        dry_run,
        time_zone: localZone().tz,
        tz_offset_minutes: localZone().tzOffset,
      }),
    }),

  // ---- Timesheet ----
  report: (start: string, end: string, clientId = "") =>
    request<ReportResponse>(`/api/reports?${periodQuery(start, end)}${clientQuery(clientId)}`),
  timesheet: (start: string, end: string, clientId = "", userId = "") =>
    request<TimesheetResponse>(`/api/timesheet?${periodQuery(start, end)}${clientQuery(clientId)}${personQuery(userId)}`),
  timesheetExportUrl: (start: string, end: string, clientId = "", userId = "") =>
    `/api/timesheet/export?${periodQuery(start, end)}${clientQuery(clientId)}${personQuery(userId)}`,

  // ---- Integrations (MCP) ----
  listApiKeys: () => request<{ keys: ApiKeyInfo[] }>("/api/api-keys"),
  createApiKey: (name: string, scopes: McpScope[]) =>
    request<{ id: string; name: string; scopes: McpScope[]; key: string }>(
      "/api/api-keys",
      { method: "POST", body: JSON.stringify({ name, scopes }) },
    ),
  revokeApiKey: (id: string) =>
    request<{ ok: true }>(`/api/api-keys/${id}`, { method: "DELETE" }),
  listGrants: () => request<{ grants: OAuthGrant[] }>("/api/oauth/grants"),
  revokeGrant: (clientId: string) =>
    request<{ ok: true }>(`/api/oauth/grants/${clientId}`, { method: "DELETE" }),
  mcpActivity: (limit = 100) =>
    request<{ activity: McpActivity[] }>(`/api/mcp/activity?limit=${limit}`),
};

export type McpScope = "read" | "write" | "delete";

export interface ApiKeyInfo {
  id: string;
  name: string;
  key_prefix: string;
  scopes: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface OAuthGrant {
  client_id: string;
  client_name: string;
  scopes: string | null;
  connected_at: string;
  /** Latest sign-in of this client; token refreshes do not change it. */
  signed_in_at: string;
  last_used_at: string | null;
}

export interface McpActivity {
  id: string;
  source: "api_key" | "oauth";
  credential: string;
  tool: string;
  ok: number;
  error: string | null;
  created_at: string;
}
