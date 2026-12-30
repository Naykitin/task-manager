// Types shared between the Worker API and the React client.
// The API returns exactly these shapes as JSON.

export interface User {
  /** The signed-in person (the actor). Time entries carry this id as user_id. */
  id: string;
  email: string;
  created_at: string;
  /**
   * owner = owns the account's data; member = a working login inside an
   * owner's account; viewer = read-only login (limited to some clients).
   */
  role: "owner" | "member" | "viewer";
  /** The owner's email, for a member or viewer; null for an owner. */
  account_email: string | null;
  /** False when rates and amounts are hidden from this person (members_see_money). */
  can_see_money: boolean;
  /** The account's plan (worker/plan.ts). Members and viewers use the owner's. */
  plan: "free" | "pro" | "team";
  /** Logins in the account, the owner included (1 = working alone). Shows team features (src/features.ts). */
  team_size: number;
  /** Profile others in the account see (PATCH /api/account/profile); null = not set. */
  display_name: string | null;
  avatar: string | null;
  avatar_tone: string | null;
  /** Viewers only: all boards or just the selected clients'. */
  viewer_scope?: "all" | "selected";
  /** Members and viewers with scope "selected": the client ids they may see. */
  client_ids?: string[];
  /**
   * A version of the Terms and Privacy Policy this login has not accepted yet;
   * the app asks before anything else (POST /api/account/terms). Absent: nothing to do.
   */
  terms_pending?: string;
  /** Pro can be bought or managed on this server (Settings → Plan, the owner in a browser). */
  billing?: boolean;
  /** The read-only client link is switched on on this server (CLIENT_LINKS). */
  client_links?: boolean;
  /** Colleagues' activity (who is tracking now, People in the report) is switched on (TEAM_ACTIVITY). */
  team_activity?: boolean;
  /**
   * Whether this login confirmed its email address (a verify link or a password reset).
   * Present only while email flows are switched on (EMAIL_FLOWS); the app shows a banner on false.
   */
  email_verified?: boolean;
  /**
   * While the ACCOUNT OWNER has not confirmed their email (EMAIL_FLOWS only): when the
   * whole account becomes read-only (ISO). Absent once confirmed.
   */
  verify_deadline?: string;
  /** EMAIL_FLOWS only: true while the account is read-only because the owner has not confirmed in time. */
  read_only_unverified?: boolean;
  /** True until this login finishes or skips the welcome steps (POST /api/account/onboarding). */
  onboarding_pending?: boolean;
}

/** A login added by the account owner (GET /api/account/members). */
export interface AccountMember {
  id: string;
  email: string;
  name: string | null;
  created_at: string;
  role: "member" | "viewer";
  /** Which clients this login may see: every one, or only client_ids. Members default to "all". */
  viewer_scope: "all" | "selected" | null;
  /** With scope "selected": the clients they may see. */
  client_ids: string[];
}

export interface Board {
  id: string;
  user_id: string;
  name: string;
  client_id: string | null;
  /** 1 = the Pomodoro button is available on this board. */
  pomodoro_enabled: number;
  /** 1 = only the account owner sees this board (members and viewers never do). */
  private: number;
  /** A spending limit on this board (owner sets it), or null. */
  budget?: BudgetSetting | null;
  created_at: string;
}

export type BudgetKind = "hours" | "money";
export type BudgetPeriod = "total" | "month";

/**
 * A budget on a client or board: `hours` for an hours budget, `amount_minor` (minor
 * units of the client's currency) for a money budget; `amount_minor` is left out for
 * callers who may not see money. `period`: for all time, or per calendar month.
 */
export interface BudgetSetting {
  kind: BudgetKind;
  period: BudgetPeriod;
  hours?: number;
  amount_minor?: number;
}

/** How much of a budget is used (Reports, get_report). Money budgets only for callers who see money. */
export interface BudgetStatus {
  scope: "client" | "board";
  id: string;
  name: string;
  client_id: string | null;
  kind: BudgetKind;
  period: BudgetPeriod;
  /** hours budgets: seconds; money budgets: minor units in `currency`. */
  limit: number;
  spent: number;
  currency?: string;
  /** spent / limit (1 = used up); 0.8 and above is a warning. */
  ratio: number;
}

/** One row of a report: a client (or "no client") or a board. */
export interface ReportRow {
  id: string | null;
  name: string;
  color?: string | null;
  client_id?: string | null;
  is_personal?: boolean;
  seconds: number;
  /** Seconds removed by deduplicating parallel tasks within the same client/board (omitted when 0). */
  overlap_seconds?: number;
  /** Left out, like the amounts, for callers who may not see money. */
  billable_seconds?: number;
  amounts?: MoneyAmount[];
}

export interface ReportResponse {
  start: string;
  end: string;
  totals: { seconds: number; overlap_seconds?: number; billable_seconds?: number; amounts?: MoneyAmount[] };
  clients: ReportRow[];
  boards: ReportRow[];
  /** Per login of the account; [] for viewers and when the account has one login. */
  people: ReportRow[];
  budgets: BudgetStatus[];
}

export interface Client {
  id: string;
  name: string;
  color: string | null;
  is_personal: boolean;
  /**
   * Hourly rate in minor units (cents); null = not billed. Both money fields are
   * left out of the response when the caller may not see money (can_see_money).
   */
  rate_minor?: number | null;
  currency?: string;
  archived_at: string | null;
  board_count?: number;
  /** A spending limit on this client (owner sets it), or null. */
  budget?: BudgetSetting | null;
}

export interface Column {
  id: string;
  board_id: string;
  name: string;
  position: number;
}

export interface ChecklistItem {
  id: string;
  task_id: string;
  text: string;
  done: boolean;
  position: number;
}

export interface Task {
  id: string;
  column_id: string;
  title: string;
  description: string | null;
  position: number;
  created_at: string;
  updated_at: string;
  source: "manual" | "ai_voice";
  origin_voice_note_id: string | null;
  /** Owner or member the task is assigned to (GET /api/account/people), or null. */
  assignee_id: string | null;
  // Aggregates joined in by the board/task endpoints:
  total_seconds: number; // sum of completed time entries
  running_entry: TimeEntry | null; // the active (unstopped) entry, if any
  links: TaskLinkView[]; // this task's relations to other tasks
  checklist: ChecklistItem[]; // ordered steps that can be ticked off
  pomodoro_count?: number; // completed focus intervals (board endpoint only)
}

export interface TimeEntry {
  id: string;
  task_id: string;
  user_id: string;
  started_at: string; // ISO-8601 UTC
  ended_at: string | null; // null while running
  duration_seconds: number | null; // computed on stop
}

export interface ColumnWithTasks extends Column {
  tasks: Task[];
}

export interface BoardDetail extends Board {
  columns: ColumnWithTasks[];
}

// ---- Timesheet reporting shapes ----

export interface TimesheetTaskRow {
  task_id: string;
  task_title: string;
  board_id: string;
  board_name: string;
  client_name?: string | null;
  duration_seconds: number;
}

/** A cluster of 2+ overlapping tasks tracked by the same person for the same client on a day. */
export interface TimesheetParallelGroup {
  client_id: string | null;
  client_name: string;
  /** Omitted for viewers (seesActivity = false) so exact work-session timestamps are not revealed. */
  started_at?: string;
  ended_at?: string;
  /** Deduplicated union duration in seconds (what counts toward client total & billing). */
  duration_seconds: number;
  tasks: TimesheetTaskRow[];
}

export interface TimesheetDay {
  date: string; // YYYY-MM-DD (local timezone of report)
  total_seconds: number;
  tasks: TimesheetTaskRow[];
  /** Present when 2+ tasks for the same client overlapped on this day. */
  parallel_groups?: TimesheetParallelGroup[];
}

export interface TimesheetBoardTotal {
  board_id: string;
  board_name: string;
  duration_seconds: number;
}

export interface TimesheetTaskTotal {
  task_id: string;
  task_title: string;
  board_id: string;
  board_name: string;
  duration_seconds: number;
}

export interface TimesheetResponse {
  start: string; // YYYY-MM-DD inclusive
  end: string; // YYYY-MM-DD inclusive
  total_seconds: number;
  in_progress_seconds: number; // running timers, shown separately, NOT in total
  /** Everyone on the account with their time in the period; [] when the account has one person. */
  people: TimesheetPerson[];
  days: TimesheetDay[];
  by_board: TimesheetBoardTotal[];
  by_task: TimesheetTaskTotal[];
  by_client: TimesheetClientTotal[];
  /**
   * Money for the period, one row per currency (no conversion). Left out of the
   * response (here and in by_client) when the caller may not see money.
   */
  amounts?: MoneyAmount[];
}

export interface TimesheetPerson {
  user_id: string;
  email: string;
  name: string | null;
  duration_seconds: number;
}

export interface MoneyAmount {
  currency: string;
  amount_minor: number;
}

export interface TimesheetClientTotal {
  client_id: string | null; // null = boards without a client
  client_name: string;
  color: string | null;
  duration_seconds: number;
  overlap_seconds?: number;
  amounts?: MoneyAmount[];
}

// ---- Voice-note structuring ----

export type RelationType = "blocks" | "related" | "duplicate";

export interface VoiceNote {
  id: string;
  user_id: string;
  audio_url: string | null;
  transcript: string;
  status: "pending" | "reviewed" | "discarded";
  created_at: string;
  reviewed_at: string | null;
}

export interface TaskLink {
  id: string;
  from_task_id: string;
  to_task_id: string;
  relation_type: RelationType;
  created_at: string;
}

/** A task's relation to one other task, from that task's own point of view. */
export interface TaskLinkView {
  task_id: string; // the OTHER task's id
  title: string; // the OTHER task's title
  relation_type: RelationType;
  // outgoing: this task is from_task_id (e.g. "this blocks that").
  // incoming: this task is to_task_id (e.g. "this is blocked by that").
  direction: "outgoing" | "incoming";
}

// ---- Project snapshot (context fed to the AI structuring prompt) ----

export interface ProjectSnapshotTask {
  id: string;
  title: string;
  description: string | null;
  source: Task["source"];
}

export interface ProjectSnapshotColumn {
  id: string;
  name: string;
  tasks: ProjectSnapshotTask[];
}

export interface ProjectSnapshotBoard {
  id: string;
  name: string;
  columns: ProjectSnapshotColumn[];
}

export interface ProjectSnapshot {
  boards: ProjectSnapshotBoard[];
  links: TaskLink[];
}

// ---- AI structuring result (response of POST /api/voice-notes/:id/structure) ----

export type VoiceLinkDirection = "this_blocks_that" | "that_blocks_this";

export interface StructuredLink {
  task_id: string;
  relation_type: RelationType;
  direction: VoiceLinkDirection;
}

export interface StructuredNewTask {
  title: string;
  description: string;
  suggested_board: string;
  suggested_column: string;
  links: StructuredLink[];
  confidence: "high" | "medium" | "low";
}

export interface StructuredOpenQuestion {
  question: string;
  context: string;
}

export interface StructuringResult {
  new_tasks: StructuredNewTask[];
  open_questions: StructuredOpenQuestion[];
}

// ---- Applying reviewed voice-note suggestions (request of POST /api/voice-notes/:id/apply) ----

export type ApplyLinkInput = StructuredLink;

export interface ApplyNewTaskInput {
  title: string;
  description?: string;
  column_id: string;
  links?: ApplyLinkInput[];
}

export interface ApiError {
  error: string;
}

// ---- Pomodoro ----

export type PomodoroPhase = "focus" | "short_break" | "long_break";

export interface PomodoroSettings {
  focus_min: number;
  short_min: number;
  long_min: number;
  long_every: number;
  auto_start: boolean;
}

export interface PomodoroSession {
  task_id: string;
  task_title: string;
  board_id: string;
  phase: PomodoroPhase;
  /** running: counting down | paused: frozen | waiting: phase queued, press Start. */
  status: "running" | "paused" | "waiting";
  phase_started_at: string | null;
  phase_ends_at: string | null; // set while running
  /** Seconds left while paused, or the full length of the queued phase while waiting. */
  remaining_seconds: number | null;
  /** Full length of the current phase, in seconds. */
  duration_seconds: number;
  /** Focus intervals completed in this session. */
  cycle: number;
}

/** Someone in the account (GET /api/account/people), for assignees and card initials. */
export interface Person {
  id: string;
  email: string;
  role: "owner" | "member" | "viewer";
  /** Display name, avatar key (shared/avatars.ts) and tone; null = not set. */
  name: string | null;
  avatar: string | null;
  avatar_tone: string | null;
  /** With ?board_id=: may be assigned tasks on that board. */
  assignable?: boolean;
}

/**
 * A client's read-only link as its owner sees it (GET/PUT /api/clients/:id/link).
 * `url` is null when the link cannot be shown again (no encryption key on the
 * server, or the key changed): the owner then makes a new link.
 */
export interface ClientLink {
  url: string | null;
  show_money: boolean;
  show_people: boolean;
  show_descriptions: boolean;
  expires_at: string | null;
  created_at: string;
}

/** One task on the public client page. */
export interface SharedTask {
  title: string;
  /** Only when the owner chose to show descriptions. */
  description?: string | null;
  /** Finished tracked time, all time. */
  seconds: number;
  steps_done: number;
  steps_total: number;
  /** The assignee's display name, only when the owner chose to show people. */
  assignee?: string | null;
}

/** What the public client page shows (POST /api/share). Private boards never appear. */
export interface SharedView {
  client: { name: string; color: string | null };
  generated_at: string;
  /** Start of the current month in the viewer's time zone (month figures count from here). */
  month_start: string;
  totals: {
    seconds: number;
    month_seconds: number;
    /** Only when the owner chose to show money: billable amounts per currency. */
    amounts?: MoneyAmount[];
    month_amounts?: MoneyAmount[];
  };
  /** The client's budget; a money budget only when money is shown. */
  budget: { kind: "hours" | "money"; period: "total" | "month"; limit: number; spent: number; currency?: string } | null;
  boards: { name: string; columns: { name: string; tasks: SharedTask[] }[] }[];
  /** More tasks exist than the page lists. */
  truncated: boolean;
}
