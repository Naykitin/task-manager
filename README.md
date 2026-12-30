# Task Manager

A private, single-user **Kanban board with a built-in time tracker and
timesheet/reporting**, built to run entirely on **Cloudflare's free tier**.
Optionally, tasks can also be created by dictating or typing a free-form note
that Claude turns into structured, reviewable tasks (**Voice Inbox**).

- **Frontend:** React 18 + Vite + TypeScript, drag & drop via `@dnd-kit`.
- **Backend:** a single **Cloudflare Worker** (TypeScript) that serves the built
  React app as static assets and handles all `/api/*` routes itself
  (Workers + static assets — no Cloudflare Pages).
- **Database:** **Cloudflare D1** (SQLite) via a Worker binding.
- **Auth:** email + password (PBKDF2 via Web Crypto), signed JWT (`jose`) in an
  HttpOnly, Secure cookie. Registration is open: anyone who can reach the URL can create an account (the auth endpoints are rate-limited per IP).
- **Settings (gear icon):** Account (change password, sign out other devices), AI & Voice
  (on/off switch for dictation + AI task generation, your own Anthropic API key stored
  encrypted), Time tracking (auto-stop a forgotten timer after N hours), Appearance
  (dark / light / system), Data (CSV backup & import) and Integrations (MCP keys, apps, log).
  Requires migration `0008_settings.sql` and the `SETTINGS_ENCRYPTION_KEY` secret
  (`npx wrangler secret put SETTINGS_ENCRYPTION_KEY`) to be able to save API keys.
- **Live sync across devices:** every open tab/device keeps a WebSocket to a per-user
  Durable Object (`UserHub`). When one device (or an MCP client) changes anything - starts
  or stops a timer, moves a task, ticks a step - the others refresh instantly. Sockets
  carry only a "changed" ping, never data; tabs also catch up on focus/reconnect.
- **Task steps (checklist):** every task can have an ordered list of steps. Add, rename,
  reorder (drag) and delete them in the task dialog; tick them off right on the card, which
  shows a `done/total` badge and progress bar. Requires migration `0007_task_checklist.sql`
  on existing databases (`wrangler d1 migrations apply task-manager-db-eu --remote`).
- **Backup & restore of tracked time:** Timesheet page -> "Backup all time entries (CSV)"
  downloads every entry (board, column, task, start/end). "Restore from CSV" shows a
  dry-run preview first, then imports; existing entries are skipped, so it is safe to
  repeat. The per-day timesheet export is accepted too (approximate, 09:00 local).
  For a full database backup use `wrangler d1 export` / D1 Time Travel.
- **Voice Inbox (optional, off by default — enable it in Settings > AI & Voice):** dictate (Web Speech API) or type a note →
  Claude API extracts concrete tasks + relations to existing tasks → you
  review/edit every suggestion → apply writes tasks + links atomically.
  Entirely optional — the rest of the app works without it, see below.

Everything is persisted in D1 — nothing is stored only in the browser.

---

## Project layout

```
task-manager/
├── worker/               # Cloudflare Worker (API + static-asset host)
│   ├── index.ts          # Router + auth middleware + error handling
│   ├── auth.ts           # PBKDF2 hashing, JWT, session cookies
│   ├── db.ts             # Visibility guards (every query scoped to the account and, for limited logins, their clients)
│   ├── permissions.ts    # The one place for roles: can(), visibleBoards(), effectiveScopes(), redactMoney()
│   ├── env.ts            # Env/bindings type
│   ├── util.ts           # HTTP helpers
│   ├── lib/structuring.ts # Claude API call + prompt for Voice Inbox
│   └── routes/           # auth, boards, tasks, timer, timesheet, voice
├── src/                  # React app
│   ├── components/        # BoardView, ColumnView, TaskCard, Timesheet,
│   │                       # VoiceInbox, Modal/ConfirmModal/TaskModal…
│   ├── api.ts             # Typed fetch client
│   ├── auth.tsx           # Auth context
│   └── format.ts          # Duration / date helpers
├── shared/types.ts       # Types shared by Worker + client
├── schema.sql            # Full D1 schema for a fresh database (see below)
├── migrations/           # D1 migrations (0001_init … 0012_member_roles)
├── wrangler.jsonc        # Worker + D1 + static-assets config
└── vite.config.ts        # Vite + @cloudflare/vite-plugin
```

## API

All routes are under `/api/*`. Everything except register/login/logout requires
the session cookie. Data is scoped to the logged-in user's **account** (see
[Accounts and members](#accounts-and-members)).

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/api/auth/register` | `{ email, password, terms_version, turnstile_token, tips?, remember? }`; `turnstile_token` is required when Turnstile is on, `terms_version` is required (and must equal the current one, else 409) when `TERMS_VERSION` is set. `remember: true` ("Keep me signed in", strictly `true`) makes the session cookie last 30 days; otherwise it is a browser-session cookie (no Max-Age). The server-side session lasts 30 days either way, and cookies re-issued later (password change, sign out everywhere) keep the choice (`sessions.persistent`) |
| GET  | `/api/auth/config` | `{ terms_version, turnstile_site_key, email_flows, google_enabled, … }` for the sign-in forms; each `null`/`false` when that feature is off |
| GET  | `/api/auth/google/start` | "Continue with Google": 302 to Google (PKCE, state cookie) to sign in or up; `?return=account` comes back to Settings → Account; `?remember=1` (exactly) is "Keep me signed in", carried in the signed state cookie. 404 while off (see [Continue with Google](#continue-with-google-optional)) |
| GET  | `/api/auth/google/callback` | Google's redirect back; signs in (or links, or creates the account) and 302s to the app, errors as `?google_error=<code>` |
| GET  | `/api/account/sign-in-methods` | the caller's own `{ has_password, google: { email, created_at } \| null }`; 404 while Google sign-in is off |
| POST | `/api/account/sign-in-methods/google/link` | `{ password }`: re-authenticates (a login without a password: signed in within 10 minutes), sets the state cookie and answers `{ url }` to connect Google to the caller's login; rate-limited like a password check |
| DELETE | `/api/account/sign-in-methods/google` | disconnect Google from the caller's login; 409 while the login has no password (set one with "Forgot password?" first); open while the account is read-only |
| POST | `/api/auth/login` | `{ email, password, turnstile_token, remember? }`; the token only when Turnstile is on; `remember` as for register |
| POST | `/api/auth/logout` | clears cookie |
| GET  | `/api/auth/me` | current user: `id`, `email`, `role` (`owner` \| `member` \| `viewer`), `account_email` (owner's email, for a member or viewer), `can_see_money`, and for a member or viewer `viewer_scope` (`all` \| `selected`) and `client_ids`; `terms_pending` when this login has not accepted the current Terms |
| GET  | `/api/account/members` | **owner only** — list `{ id, email, created_at, role, viewer_scope, client_ids }` |
| POST | `/api/account/members` | **owner only** — `{ email, password, role?, viewer_scope?, client_ids? }`; `role` is `member` (default) or `viewer`; same password rules as register; rate-limited |
| PATCH | `/api/account/members/:id` | **owner only** — `{ role?, viewer_scope?, client_ids? }` (see below) |
| DELETE | `/api/account/members/:id` | **owner only** — remove a member (see below) |
| GET  | `/api/account/export` | JSON download of the caller's data: the whole account for the owner, own profile/settings/time/keys for a member or viewer. Never includes password hashes, key hashes, tokens or the encrypted Anthropic key |
| GET  | `/api/account/deletion-summary` | what deletion removes: owner `{ scope: "account", boards, tasks, time_entries, clients, members }`, others `{ scope: "login", time_entries }` |
| POST | `/api/account/terms` | `{ version }`: the caller accepts the current Terms (any role); recorded with the time |
| POST | `/api/account/delete` | `{ password, confirm: "DELETE" }`; owner: deletes the whole account and all its members; member/viewer: deletes only their login (their time entries move to the owner). Clears the session cookie; rate-limited |
| GET / PATCH | `/api/settings` | includes `members_see_money` (owner only; `PATCH { members_see_money: boolean }`) |
| GET  | `/api/boards` | list boards (each has `private`: 1 = only the owner sees it) |
| POST | `/api/boards` | `{ name, client_id?, private? }` (seeds To Do / In Progress / Done); `private` is owner only |
| GET  | `/api/boards/:id` | board with columns + tasks (incl. `links`) + time totals |
| PATCH | `/api/boards/:id` | `{ name?, client_id?, pomodoro_enabled?, private? }`; `private` (owner only, 403 otherwise) hides the board from everyone but the owner |
| DELETE | `/api/boards/:id` | delete board + everything under it |
| POST | `/api/columns` | `{ board_id, name }` |
| PATCH / DELETE | `/api/columns/:id` | rename / delete |
| POST | `/api/tasks` | `{ column_id, title, description? }` |
| GET | `/api/tasks/:id` | one task with its board and the board's columns |
| PATCH / DELETE | `/api/tasks/:id` | edit / delete |
| PATCH | `/api/tasks/:id/move` | `{ column_id, position }` |
| POST | `/api/tasks/:id/timer/start` | stops any running timer first |
| POST | `/api/tasks/:id/timer/stop` | computes `duration_seconds` |
| GET | `/api/timer/active` | the caller's running timer with its task and board, or `{"active": null}` |
| GET  | `/api/tasks/:id/time-entries` | history for a task |
| POST | `/api/tasks/:id/time-entries` | `{ started_at, ended_at }` — add a manual entry |
| GET  | `/api/time-entries?start=&end=&tz=&tzOffset=` | your own finished entries in a period (at most 92 days) |
| PATCH / DELETE | `/api/time-entries/:id` | edit / delete a time entry directly |
| GET  | `/api/reports?start=&end=&tz=&tzOffset=&client_id=` | totals, billable time and money per client and board, plus every budget with how much is used (`ratio`, 0.8+ = warning) |
| GET  | `/api/timesheet?start=&end=&tz=&tzOffset=` | grouped by day/task/board + total |
| GET  | `/api/timesheet/export?start=&end=&tz=&tzOffset=` | CSV download |
| GET  | `/api/voice-notes/availability` | `{ available }` — Voice Inbox switched on in Settings and an Anthropic key available |
| GET  | `/api/voice-notes` | list your voice notes, `?status=pending\|reviewed\|discarded` |
| POST | `/api/voice-notes` | `{ transcript }` — store a raw note, status `pending` |
| POST | `/api/voice-notes/:id/structure` | `{ board_id }` — Claude proposes tasks/links for that one board |
| POST | `/api/voice-notes/:id/apply` | `{ new_tasks }` — writes the (edited) suggestions atomically |
| POST | `/api/voice-notes/:id/discard` | mark a note `discarded` without creating tasks |
| GET  | `/api/tasks/search?q=&board_id=&limit=` | text search over task titles/descriptions |
| GET / POST | `/api/api-keys` | list / create MCP API keys `{ name, scopes? }` (session cookie only; plaintext key returned once) |
| DELETE | `/api/api-keys/:id` | revoke a key |
| GET  | `/api/contact/config` | `{ enabled, turnstile_site_key }` for the landing's contact form; no sign-in (see [Contact form](#contact-form-landing-same-flag)) |
| POST | `/api/contact` | `{ email, message, name?, turnstile_token? }`: one email to `CONTACT_EMAIL`; no sign-in, no cookie; also answered on `SITE_HOST` |
| POST | `/api/monitoring/errors` | Browser error reports (Sentry envelope), relayed to Sentry without the visitor's IP; no sign-in, same-origin only; 204, or 404 when the build has no `VITE_SENTRY_DSN` (see [Error reporting](#error-reporting-optional)) |
| POST | `/mcp` | **MCP server** (Streamable HTTP, API-key auth) — see below |

Anyone but the owner calling an `/api/account/members` route gets `403`.

`tz` is an IANA time zone (`Europe/Madrid`), so day boundaries match your local day on
both sides of a clock change. Without a usable one, `tzOffset` counts: minutes east of UTC,
the same for the whole period. The client sends both automatically.

---

## Accounts and members

An **account** is one owner plus any number of **members** and **viewers**. The
owner creates them in Settings > Members (email + password); registration only
ever creates owners. In the database `users.account_id` is `NULL` for an owner
and the owner's id for everyone else, and `users.role` is `member` or `viewer`.
See [Roles and permissions](#roles-and-permissions).

Every request resolves two ids, read from the database each time (never from
the session token, so removing a member takes effect immediately):

- **actor** — the person who signed in. Owns their credentials (password,
  sessions, API keys, OAuth grants, MCP activity), their **timer**, their
  **Pomodoro** session and Pomodoro/auto-stop settings.
- **account** — the owner's id. Owns the data: boards, columns, tasks, clients,
  checklists, voice notes, backups. Members see and edit all of it (viewers see a read-only part), and changes
  show up live for everyone on the account.

How that plays out:

- **Timers are personal.** The owner and each member can run a timer at the
  same time; starting one never stops someone else's.
- **Time is shared in reports.** Timesheet, board totals and the CSV export
  include every member's time. Timesheet gets a *Person* column when the
  account has more than one person.
- **Time entries:** each person edits and deletes their own; the owner can
  change any entry on the account (members get `403` on others'). CSV import
  records entries as the person who imported.
- **Settings:** the Anthropic key and the Voice toggle are account-wide and
  only the owner can change them (members see only whether they are on; the
  key's last digits are never shown to them). Auto-stop and Pomodoro timings
  are personal. Theme is stored in the browser.
- **API keys and OAuth (MCP):** a credential belongs to the person who created
  it but reads and writes the account's data; timer and Pomodoro tools act as
  that person.
- **Removing a member** stops their running timer and Pomodoro, moves their
  time entries and finished Pomodoros to the owner (so Timesheet keeps the
  hours), and deletes their API keys, OAuth tokens/codes, MCP activity,
  settings and login in one batch. Their session and keys stop working
  immediately. Members cannot add members, remove the owner or change their
  account.

### Roles and permissions

Roles are enforced by the **server** on every path: REST, MCP tools and
resources, API keys and OAuth tokens. The UI only hides what is not allowed.
All rules live in `worker/permissions.ts` (`can`, `visibleBoards`,
`effectiveScopes`, `redactMoney`); routes and MCP tools do not compare roles
themselves. The role is read from the database on each request, so a change
takes effect immediately.

| | Owner | Member | Viewer |
|---|---|---|---|
| See boards, columns, tasks, checklists, links | all | all, or the boards of the selected clients | boards of the selected clients, or all with scope `all` |
| Create / edit boards, columns, tasks, checklists, links; move tasks | yes | yes | no |
| Delete boards; create, edit, archive, delete clients; change rates | yes | no | no |
| Make a board private (only the owner sees it) or shared again | yes | no | no |
| Delete columns and tasks | yes | yes | no |
| Own timer, Pomodoro, manual time entries, CSV import | yes | yes | no |
| Edit / delete other people's time entries | yes | no (own only) | no |
| Timesheet and CSV export | everything | everything | hours of their clients only |
| Money: client rates, amounts in Timesheet and CSV | yes | only if `members_see_money` | only if `members_see_money` |
| Members, account-wide settings (Anthropic key, voice), `members_see_money` | yes | no | no |
| Voice Inbox | yes (every note of the account) | yes, own notes only (not when limited to some clients) | no |
| Own password, sign out everywhere, own API keys | yes | yes | yes (keys are `read` only) |
| MCP | all tools by key scope | all tools by key scope | read tools only, within their clients |

Writes by a viewer answer `403`. Things a viewer is not allowed to see (boards,
columns, tasks, checklist items, time entries of other clients) answer `404`,
as if they did not exist; this includes links, so a task never reveals the
title of a linked task on a hidden board.

**Voice notes** have an author (`voice_notes.author_id`): the owner sees every note of
the account, a member only the ones they wrote (notes from before the migration count as
the owner's), so a transcript about a private board never reaches a member.

**Private boards.** The owner can mark a board `private` (board menu: Make
private, or `private: true` on create/update, MCP `update_board`). Nobody else
sees it, whatever their role or client list: its board, columns, tasks,
checklists, links, time entries, search hits, Timesheet rows and CSV rows all
answer `404` or are left out, for the web app, the REST API and MCP alike. A
member's tracked time on it stays in the database but is no longer visible to
them. Turning a board private stops any timer or Pomodoro others have running
on it. The flag is `boards.private` (migration `0018_private_boards.sql`, which also
adds `voice_notes.author_id`), and the client list counts only the boards the caller
may see. Private boards appear in the board list in a "Private" group with a lock.

**Clients and visibility.** A member or viewer is created with `viewer_scope`:
`all` (every board) or `selected` (only boards whose client is in `client_ids`).
A **viewer** defaults to the strict `selected` (an empty list sees nothing); a
**member** defaults to `all`, so existing members lose nothing. Boards without a
client (personal boards) are visible only with scope `all`. Deleting a client
removes it from every list (its boards become client-less, so they disappear
for `selected` logins); an archived client stays in the list and its boards
stay visible. In Timesheet a viewer does not see the Person list and the
`user_id` filter is ignored.

A member limited to some clients works on those boards only. Everything else
(boards, columns, tasks, checklist items, time entries, links) answers `404` and
changes nothing. They have no Voice Inbox. They can create a board only under one of their clients
(`client_id` is required) and cannot detach a board from it; the time CSV
import never creates boards for them and matches only visible ones. Narrowing
the list, moving a board to another client, moving a task to another board or
deleting a client **stops a timer** (and Pomodoro) they have running on a board they can no longer see; the
time entry stays.

**Changing a role** (`PATCH /api/account/members/:id`): `role`, `viewer_scope`
and `client_ids` can be sent separately (for a member too); `client_ids` replaces the list.
member to viewer stops their running timer and Pomodoro (like removal, but
their time entries stay theirs). Their API keys are not deleted: a viewer's
keys are clamped to `read` on every request (and cannot be created with
`write`/`delete`), and they work in full again if the person becomes a member
again. OAuth consent offers viewers the `read` scope only.

**In the UI.** Buttons the role cannot use are hidden (the server still
enforces everything). A viewer sees a read-only board: tasks open in a view
mode (title, description, steps, links, time log), with no add/edit/drag,
timer, Voice Inbox or board menu; Settings shows only Account, Appearance and
Integrations (keys are `read` only); the Timesheet stays, without Import CSV.
A member has no *Delete board* and sees Clients read-only. The owner manages
roles in Settings > Members (role, *All clients* or a client checklist, and the
rates switch). If the role, the client list or the money switch changes while
a tab is open, the tab re-reads `/api/auth/me` (after a 403 or a live signal)
and shows "Your permissions changed"; a board that is no longer visible is
replaced by the first visible one.

**Money.** `members_see_money` (Settings, owner only, off by default) decides
whether members and viewers get client rates (`rate_minor`, `currency` in
`/api/clients`) and amounts (`amounts` in `/api/timesheet`, `AMOUNT` lines in its
CSV). While it is off the server leaves those fields out of the response
(client names stay); MCP `list_clients` and `get_timesheet` behave the same.
The time-entry CSV and API never include money. In Reports, billable time and money budgets are
left out for them (billable time tells which clients have a rate) and a money budget on a client shows only its kind and period.

**Notifications** (Settings → Notifications, remembered per device). While the app
is open it watches for: a budget reaching 70/80/90% or used up, a timer running
for 1-8 hours, and nothing tracked today by a chosen time. The end of a Pomodoro
phase has its own switches there (sound, system notification). Each alert shows once
(per budget and month, per timer entry, per day) as a notice in the app, and as a
system notification when the browser allows it and the app is in the background.
There is no push to a closed app and no email yet.

**Reports and budgets.** Time → Report shows the period's tracked and billable
time (a rate above 0 on a client that is not a personal project), money per
currency, a share-by-client ring and a table by client or board. The owner can
give a client or a board a **budget** (`PATCH /api/clients/:id` or
`/api/boards/:id` with `budget: { kind: "hours", hours, period } | { kind:
"money", amount_minor, period } | null`, `period` `total` or `month`; money on a
board needs the board to have a client; migration `0019_budgets.sql`). The report
lists each budget with what is used: all time, or since the 1st of this month.
Usage counts only boards the caller may see, so a private board's time never
shows through a client's budget. MCP: `get_report`, and `budget` on
`update_client` / `update_board`; the `plan_my_day` prompt mentions budgets at
80% or more.

**Features held back from production** (`worker/lib/flags.ts`, until their legal
review): `CLIENT_LINKS=1` (the client link below), `TEAM_ACTIVITY=1` (who is
tracking now: `GET /api/timer/team`, MCP `get_team_timers`, the marker on task cards;
and People in the report) and `EMAIL_FLOWS=1` (password reset and email
verification, below). Staging and the tests set them; production sets none.

**Client link (Pro, owner only; off unless `CLIENT_LINKS=1`).** Settings → Clients
→ Client link makes a read-only page for one client at `/share#<token>`
(`share.html`, its own small bundle): the client's boards that are not private,
their tasks, steps and finished hours, this month and in total, and the client's
budget. Amounts (and a money budget), assignees' display names and task
descriptions are off unless ticked for the link. `GET/PUT/DELETE
/api/clients/:id/link`, `POST /api/clients/:id/link/rotate`; the page posts the
token to `POST /api/share` (no sign-in, no cookie). Only a SHA-256 of the token is
looked up; an encrypted copy (`SETTINGS_ENCRYPTION_KEY`) lets the owner copy it
again. Revoked, expired, a deleted client or an account without Pro all answer the
same 404. Migration `0028_client_links.sql`. Not over MCP.

**Known limitation:** the owner cannot reset a member's password (the member
changes it themselves, uses "Forgot password?" once email flows are on, or the
owner removes and re-adds them).

---

## MCP server (for Claude, Gemini CLI, Cursor, local agents, …)

The Worker exposes a stateless **MCP server over Streamable HTTP** at
`POST /mcp`, so any MCP-capable client or LLM provider can read and manage your
boards, tasks and timers.

1. Apply migrations:
   ```bash
   wrangler d1 execute task-manager-db-eu --remote --file=migrations/0003_api_keys.sql
   wrangler d1 execute task-manager-db-eu --remote --file=migrations/0004_oauth.sql
   wrangler d1 execute task-manager-db-eu --remote --file=migrations/0005_mcp_audit.sql
   wrangler d1 execute task-manager-db-eu --remote --file=migrations/0006_perf_and_security.sql
   ```
   (For local dev: pass `--local` instead of `--remote`).
2. Manage keys in the UI:
   Sign into the web app and click the **Integrations** tab in the top navigation.
   You can create API keys with custom scopes (`read`, `write`, `delete`), copy the plaintext key, revoke keys, manage connected OAuth applications, and inspect the real-time MCP tool activity audit log.
   (Alternatively, create via curl: `POST /api/api-keys`).
3. Point your client at `https://<your-worker>/mcp` with header
   `Authorization: Bearer tm_…` (or `X-API-Key: tm_…`).

### Stdio-only clients (Claude Desktop, local agents)

If your client only supports local `stdio` subprocesses instead of HTTP:
```json
{
  "mcpServers": {
    "naykit": {
      "command": "node",
      "args": ["scripts/mcp-stdio-bridge.mjs"],
      "env": {
        "TASK_MANAGER_MCP_URL": "https://<your-worker>/mcp",
        "TASK_MANAGER_API_KEY": "tm_..."
      }
    }
  }
}
```
Or run `npm run mcp:bridge`.

Tools: `list_boards`, `get_board` (`detail='summary'` for big boards), `search_tasks`,
`get_task`, `get_active_timer`, `get_timesheet`, `get_report`, `list_clients`, `get_pomodoro` (read); `create_board`,
`update_board` (rename / assign to a client), `create_client`, `update_client`, `start_pomodoro`, `pomodoro_action`, `create_column`, `update_column`, `move_column`, `create_task`,
`bulk_create_tasks`, `update_task`, `move_task`, `bulk_move_tasks`, `link_tasks`,
`unlink_tasks`, `start_timer`, `stop_timer`, `add_time_entry`, `update_time_entry`,
`add_checklist_items`, `update_checklist_item` (write); `delete_task`, `delete_column`,
`delete_board`, `delete_time_entry`, `delete_checklist_item` (delete).
Also resources (`taskmanager://boards`, `taskmanager://active-timer`, templates
`taskmanager://board/{id}` and `taskmanager://task/{id}`) and prompts
(`daily_standup`, `weekly_review`, `plan_my_day`, `break_down_goal`). Browser callers must be listed in the
optional `MCP_ALLOWED_ORIGINS` var; non-browser clients send no Origin and are
unaffected.

### OAuth (Claude.ai, ChatGPT and other web connectors)

Web connectors can't send a static header, so the Worker is also an **OAuth 2.1
authorization server** (authorization code + PKCE S256, dynamic client
registration, refresh-token rotation with reuse detection). Apply
`migrations/0004_oauth.sql` (remote: `wrangler d1 execute task-manager-db-eu --remote --file=migrations/0004_oauth.sql`)
and redeploy, then in the client add a custom connector with just the URL
`https://<your-worker>/mcp`. It discovers everything via
`/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`,
opens `/oauth/authorize` where you sign in with your normal account and pick the
permissions (`delete` is off by default), and receives a 1 h access token plus a
30-day rotating refresh token. OAuth tokens give the same scopes as API keys.

**Native apps** (`migrations/0041_native_apps.sql`, `0042_android_app.sql`, `0043_ios_app.sql`, `0047_mac_app.sql`, `worker/nativeAuth.ts`)
sign in through the same server as the built-in clients `naykit-windows` (loopback redirect
`http://127.0.0.1:<port>/callback`), `naykit-android`, `naykit-ios` and `naykit-macos` (all
`com.naykit.app:/oauth/callback`, the staging builds too), with PKCE; `device_name` may be sent to `/oauth/token`.
Their access token has the scope `app` and works on `/api/*` as the login itself, not on
`/mcp`; other clients can never get that scope. Each device is a separate grant, ended by
`POST /oauth/revoke` (`token`, `client_id`) or in Settings > Account > devices. Passwords, keys, members, client links and
other access settings answer 403 `browser_required`: the app opens the browser for them.

---

## 1. Install

```bash
npm install
```

## 2. Local development

Local secrets live in `.dev.vars` (gitignored, never committed). Copy the
example and fill in your own values:

```bash
cp .dev.vars.example .dev.vars
```

Create the local D1 database and apply the schema:

```bash
npm run db:local          # wrangler d1 execute task-manager-db-eu --local --file=./schema.sql
```

Start the dev server (Vite + the Worker running in workerd):

```bash
npm run dev               # http://localhost:5173
```

Register a new account (no code needed), then use the board.

## 3. Deploy to Cloudflare (free tier)

You need a Cloudflare account and `wrangler login` (interactive, uses your
browser).

```bash
# a) Authenticate
npx wrangler login

# b) Create the D1 database (free tier). --jurisdiction=eu keeps the data in
#    the EU; it can only be set when the database is created.
npx wrangler d1 create task-manager-db-eu --jurisdiction=eu
#    -> copy the printed "database_id" into wrangler.jsonc (d1_databases[0].database_id)
#    -> answer "no" when asked to add it to the config or to use it for local dev

# c) Apply the schema to the REMOTE database
npm run db:remote         # wrangler d1 execute task-manager-db-eu --remote --file=./schema.sql

# d) Set production secrets (do NOT commit these)
npx wrangler secret put JWT_SECRET      # paste a long random string
npx wrangler secret put SETTINGS_ENCRYPTION_KEY  # lets owners save their own Anthropic key (Voice Inbox)
npx wrangler secret put BACKUP_ENCRYPTION_KEY    # encrypts the daily backups; e.g. `openssl rand -base64 48`,
                                                 # a value of its own; keep a copy in a password manager
                                                 # (lost key = unreadable backups; no key = no backups)

# e) Build + deploy
npm run deploy            # vite build && wrangler deploy
```

**Rotating `SETTINGS_ENCRYPTION_KEY`** (e.g. after a suspected leak). Saved
Anthropic keys name the secret they were encrypted with, so keep the old one
during the switch:

```bash
npx wrangler secret put SETTINGS_ENCRYPTION_KEY_PREVIOUS  # paste the CURRENT value
npx wrangler secret put SETTINGS_ENCRYPTION_KEY           # paste a NEW long random string
```

Each saved key moves to the new secret the next time it is used. After a few
weeks, `npx wrangler secret delete SETTINGS_ENCRYPTION_KEY_PREVIOUS`; keys not
used by then stop opening and their owners paste them again in Settings.

`wrangler deploy` prints your live URL (e.g. `https://task-manager.<subdomain>.workers.dev`).
Open it, register an account, and you're in. Registration is open to anyone with the URL.

### Your own domain

One Worker serves both the app and the public site; `worker/hosts.ts` picks
what each host gets from two vars in `wrangler.jsonc`:

| Var | Example | Effect |
| --- | --- | --- |
| `APP_HOST` | `app.example.com` | The app, `/api`, `/mcp`, `/oauth`. Pages on any other host (workers.dev) redirect here; `/api`, `/mcp`, `/oauth` and `/.well-known` keep answering on workers.dev, so MCP clients set up with that URL keep working. `robots.txt` there disallows everything. |
| `SITE_HOST` | `example.com` | Only with `APP_HOST`. The landing at `/`, the legal pages at `/legal/*`; `www.` redirects to it, anything else to the app host. `npm run deploy` keeps `landing/` and `legal/` in the build only when it is set (`scripts/strip-unreleased.mjs`). |
| `NOINDEX` | `"1"` | `robots.txt` disallows everything on every host (staging). |

Both unset: every host serves everything, as before. Attach the hosts as
Workers Custom Domains (`routes` with `"custom_domain": true`, or the dashboard),
add them to the Turnstile widget, and keep `APP_HOST=` / `SITE_HOST=` blank in
`.dev.vars` so local dev is not redirected. Sessions use `__Host-` cookies, so
people sign in once more on the new host.

`/.well-known/security.txt` (RFC 9116) answers on every host, with the configured
hosts as `Canonical`; renew `SECURITY_TXT_EXPIRES` in `worker/securityTxt.ts`
before it expires (a test fails 30 days ahead).

### Staging

A second Worker, `task-manager-staging`, with its own EU database
(`task-manager-db-staging`), secrets and rate-limit counters. It is the
`staging` environment in `wrangler.jsonc`; `npm run build:staging` selects it
through Vite mode `staging` (`.env.staging`). Use test data only.

```bash
# once: secrets of its own (never reuse the production values)
npx wrangler secret put JWT_SECRET --env staging
npx wrangler secret put SETTINGS_ENCRYPTION_KEY --env staging
npx wrangler secret put BACKUP_ENCRYPTION_KEY --env staging

# every time: schema first, then code
npm run db:staging:migrate
npm run deploy:staging
# -> https://task-manager-staging.<your-subdomain>.workers.dev/api/health
```

Migrations go to staging first and to production only after staging works.

### Generating a strong JWT secret

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

---

## Voice Inbox (optional)

Dictate (or type/paste) a free-form note under a board — e.g. "add a task to
redesign the checkout page, it's blocked by the payment integration task" —
and Claude extracts concrete tasks, suggests which existing tasks they relate
to (`blocks` / `related` / `duplicate`), and flags anything ambiguous as an
open question instead of guessing. Nothing is written until you review and
apply.

- **Requires the account owner's own Anthropic API key**, saved in Settings →
  AI & Voice (stored encrypted; needs `SETTINGS_ENCRYPTION_KEY`). There is no
  server-wide key: nobody can spend a key they did not add. Without a key the
  voice toggle cannot be switched on, `GET /api/voice-notes/availability`
  reports `available: false` and the UI shows a plain "this feature is
  disabled" message — the rest of the app is completely unaffected.
- **One board = one isolated context.** Every note is structured against the
  snapshot of a single board only, and the backend rejects (400) any
  suggested link between tasks on two different boards — a note dictated
  under one board/client can never create tasks or links on another.
- **Language:** tasks are written in whatever language the note itself is
  in — no hardcoded list, Claude matches it automatically. The dictation
  language selector (for the browser's speech-to-text, a separate concern
  from the above) currently offers English, Russian, German, Spanish,
  French, and Ukrainian, remembered across sessions.

---

## Notes

- **Single active timer per person:** starting a timer automatically stops
  that person's other running one (enforced server-side). Other members'
  timers are not affected.
- **Timesheet totals** only count completed entries (`ended_at` set). A running
  timer is reported separately as "in progress" and never inflates the total.
- **Free tier:** Workers Free + D1 Free only. No Durable Objects, R2, KV, or
  other paid add-ons. (Voice Inbox calls the Claude API directly over `fetch`,
  which is a paid, external API — everything else stays on the free tier.)
- **Registration is open:** anyone who can reach the Worker URL can create an
  account (each account only sees its own data; registration only creates
  owners, members are added by the owner). `/api/auth/register` stays behind
  the per-IP `AUTH_LIMITER` rate limit.

## Operator CLI

`scripts/admin` runs `wrangler d1 execute` with your own Cloudflare login; there
is no admin endpoint on the internet. Pick the database explicitly:

```sh
npm run admin -- find someone@example.com --prod    # ids, dates, counts; never content
npm run admin -- stats --prod                        # accounts, new/active, deletions, weekly sign-ups
npm run admin -- delete someone@example.com --prod   # deletion on request (asks to type the email)
npm run admin -- log --prod                          # last operator actions
npm run admin -- grant someone@example.com pro --forever --reason owner --prod
                                                     # give an account Pro (or team); or --until 2027-06-01
npm run admin -- revoke someone@example.com --prod   # end the account's grants now
npm run admin -- plans --prod                        # accounts per plan (counts only)
```

`--local` and `--staging` work the same. `delete` runs the app's own deletion
code (an owner's whole account, or one member/viewer login), recorded as SQL;
`test/admin.test.ts` checks it does exactly what the app does. Each `find`,
`delete`, `grant` and `revoke` is written to `admin_audit` (ids only).

**Plans.** An account is on Free unless it has an active row in `plan_grants`
(written only by `grant`; a payment provider will add its own table later).
Free: one board and one client (with its rate), no members, reports, budgets
or task links; AI assistants work with the same limits. Storage caps per account
on every plan (`TASK_LIMIT`, `VOICE_NOTE_LIMIT`): 2,000 tasks and 200 voice notes on
Free, 50,000 and 5,000 on Pro/Team, so one account cannot fill the shared database.
What each plan allows is in `worker/plan.ts`; losing a plan never deletes data (an
account over a cap keeps everything, it just cannot add more). Needs Node 24+.

### Contact form (landing, same flag)

The landing's last section (`#contact`) sends one plain-text email per message to
`CONTACT_EMAIL` (`worker/routes/contact.ts`), From `EMAIL_FROM`, **Reply-To the
visitor's address**, a fixed subject ("Naykit contact form message"), with the name,
the address, the page's host and the message in the body. Nothing is stored but
counters without content.

- `GET /api/contact/config` → `{ enabled, turnstile_site_key }`. `enabled` needs
  `EMAIL_FLOWS=1`, an `EMAIL_PROVIDER` and a valid `CONTACT_EMAIL`. The landing loads
  it (and the Turnstile script, only with a site key) when the section is about a
  screen away; disabled, the card shows only the address to write to.
- `POST /api/contact` `{ email, message, name?, turnstile_token? }`: the address
  must pass the sign-up check and a strict header-safe check (ASCII, no spaces,
  quotes, angle brackets, commas, semicolons or line breaks: it becomes a header),
  at most 254 characters; the message 10–5000 characters after control and invisible
  characters are removed (line breaks kept); the name at most 80, cleaned like
  display names in service emails. Answers: `200 {ok:true}`; `400` for a field or the
  bot check; `429 code: "rate_limited"` past 10 a minute per IP (`AUTH_LIMITER`, key
  `contact:<ip>`) or 5 messages a day per visitor address (`email_recipient_counts`,
  topic `contact`, an HMAC of the address; claimed after the bot check); `503 code:
  "contact_unavailable"` when the form is off, today's `contact` budget (at most 100)
  is used up, or the provider failed, and the landing then offers the mailto link.
- Public: no sign-in, no cookie. On `SITE_HOST` the two paths are answered there
  (`hosts.ts` `SITE_API`) instead of redirecting to the app, so the landing posts to
  its own origin and the cross-site write check applies as everywhere else.
- Logs never carry the visitor's address, name or message. Data: migration
  `0033_email_contact_kind.sql` (the `contact` kind in `email_send_counts`).

## Bot check (optional)

Cloudflare Turnstile guards registration and password sign-in (the app and the
OAuth sign-in form for MCP clients), password reset requests and the landing's
contact form. Off unless both are set:

1. Cloudflare dashboard → Turnstile → Add widget, mode **Managed**, hostnames:
   the Worker's (and staging's) hostname, and the site host (`SITE_HOST`) for the
   contact form.
2. `"TURNSTILE_SITE_KEY": "<site key>"` in `vars` in `wrangler.jsonc` (public;
   under `env.staging.vars` for staging).
3. `npx wrangler secret put TURNSTILE_SECRET` (and `--env staging`).

Tokens are verified server-side for the hostname and the form (`register` /
`login` / `reset` for a password reset request / `contact`, whose token may also
come from `SITE_HOST`); if Turnstile is unreachable, sign-ins wait rather than open up. For
local dev, Cloudflare's test keys (`1x00000000000000000000AA` /
`1x0000000000000000000000000000000AA`) always pass.

## Continue with Google (optional)

OpenID Connect (authorization code + PKCE, server side; `worker/routes/google.ts`),
scopes `openid email` only. Off unless `GOOGLE_CLIENT_ID` (var),
`GOOGLE_CLIENT_SECRET` (secret) and `EMAIL_FLOWS=1` are all set (a login without a
password gets one through "Forgot password?"); off, its routes answer 404 and the
button is hidden. Legal: Google becomes a recipient (privacy policy, DPA); see the register before
turning it on in production.

1. Google Cloud Console → a project for the app → **Google Auth Platform** (APIs &
   Services → OAuth consent screen): audience **External**, app name, support email,
   app domain / privacy policy / terms links, authorized domain (`naykit.com`). Data
   access (scopes): only `openid` and `.../auth/userinfo.email` (non-sensitive, so no
   Google verification review is needed). While the app is in **Testing**, only the
   listed test users can sign in; **Publish app** for everyone.
2. **Clients → Create client → Web application**, one client per environment
   (recommended), with **Authorized redirect URIs** (exact, no trailing slash):
   - production: `https://<APP_HOST>/api/auth/google/callback` (e.g.
     `https://app.naykit.com/api/auth/google/callback`)
   - staging: `https://app-staging.naykit.com/api/auth/google/callback`
   - local dev: `http://localhost:5173/api/auth/google/callback` (and
     `http://localhost:4173/...` for `vite preview`)
   No JavaScript origins are needed (the browser never talks to Google's APIs).
   Without `APP_HOST` the redirect URI is built from the request's origin (e.g. the
   workers.dev host), which then has to be listed too.
3. `"GOOGLE_CLIENT_ID": "<id>.apps.googleusercontent.com"` in `vars` in
   `wrangler.jsonc` (public; under `env.staging.vars` for staging; in `.dev.vars` for
   local dev).
4. `npx wrangler secret put GOOGLE_CLIENT_SECRET` (and `--env staging`; in `.dev.vars`
   locally).

How sign-in maps to logins (`user_identities`, migration `0035`):

- A linked Google account (`sub`) opens its login.
- A login with the same email is linked automatically only for `@gmail.com` /
  `@googlemail.com` addresses or Google Workspace accounts (`hd` claim); any other
  address answers `link_manually` (sign in with the password, connect in Settings).
  An unconfirmed member or viewer: `email_in_team`. An **owner whose email was never
  confirmed** (someone else may have registered the address) is taken over only when
  alone in the account (else `link_manually`): its password is removed, every
  session, API key and OAuth token revoked, its client links deleted and its Anthropic
  key cleared; the mailbox owner can set a password with "Forgot password?". Every
  automatic link sends a security email.
- No login with that email: a new owner account (plan Free, no password, the Terms
  screen asks for consent).

Settings → Account → Sign-in methods connects Google to the signed-in login after the
password (any Google address; a security email goes out), or disconnects it (only
while the login has a password). A password reset, and a password change or "sign out
everywhere" with "also revoke", remove the link too (never a login's only way in). A
login without a password confirms account deletion by having signed in within the last
10 minutes (`sessions.signed_in_at`); the app offers to sign in with Google again.

## Email: password reset and verification (off unless `EMAIL_FLOWS=1`)

Every login (owner, member, viewer) can reset its own password and confirm its
email address. Links carry a single-use token in the fragment (`/reset#<token>`,
`/verify#<token>`, on `APP_HOST` when set), so it stays out of logs and Referer
headers; only its SHA-256 is stored (`email_tokens`, migration
`0030_email_tokens.sql`, which also adds `users.email_verified_at`).

- `POST /api/auth/password-reset/request` `{ email, turnstile_token? }`: always
  the same 200 (no account enumeration; the lookup and the email happen after the
  answer). Limited per IP and per address, Turnstile when configured. Per login and
  kind of link: one email a minute and at most 5 a day; past that nothing is sent
  and the answer stays the same. A link works for 30 minutes; a newer one does not
  end it, a successful reset ends them all.
- `POST /api/auth/password-reset/confirm` `{ token, password, revoke_api_keys? }`:
  the password rules of sign-up; signs the login out everywhere (sessions, OAuth
  apps and, unless `revoke_api_keys: false`, API keys) and counts the email as
  verified.
- `POST /api/auth/verify-email` `{ token }` (no sign-in needed; links work 24 h).
  Sign-up sends one (in the background); `POST /api/account/verify-email/resend`
  sends a new one (same limits; 429 when there is none to send). A successful
  verify ends every verify link of the login.
- Adding people (`POST /api/account/members`) needs the owner's email confirmed:
  403 `code: "email_unverified"` otherwise, so someone who signed up with another
  person's address cannot build a team under it.
- Creating, changing or rotating a client link needs the owner's email confirmed
  too (403 `code: "email_unverified"`); revoking one does not.
- **14 days to confirm** (`worker/verification.ts`): if the account OWNER has not
  confirmed 14 days after sign-up (counted from 2026-12-12 at the earliest,
  `EMAIL_DEADLINE_FROM`), the whole account (owner, members, viewers) is read-only
  until the owner confirms: every REST write and MCP write tool answers 403
  `code: "email_unverified"`; reads work. Still open: resend, verify link, password
  change/reset, Terms, onboarding, email preferences and unsubscribe, export,
  account deletion (or leaving, for a member), sign out and revoking sessions, API
  keys, connected apps, a client link, a member or viewer login (owner) and the
  stored Anthropic key, and stopping a running timer or Pomodoro
  (`stop_timer`, `pomodoro_action` stop). Nothing is deleted.
- `GET /api/auth/me` has `email_verified`, `read_only_unverified` and, while the
  owner has not confirmed, `verify_deadline` (ISO); `GET /api/auth/config`
  `email_flows`, all while the flag is on. The app shows a "Confirm your email"
  strip with the days left; once read-only it cannot be hidden.
- Off: the four routes answer `404 {"error":"Not found"}`.

Sending (`worker/lib/email.ts`, one small adapter per provider), plain text, no
tracking:

| Name | Where | |
|---|---|---|
| `EMAIL_PROVIDER` | var | `scaleway`, or unset: nothing is sent (the routes answer the same; a warning without the link is logged). `test` is for the tests only: an in-memory capture, active only with the test binding `EMAIL_TEST_CAPTURE=1`, otherwise it counts as unset. |
| `EMAIL_FROM` | var | e.g. `Naykit <no-reply@naykit.com>` |
| `EMAIL_REPLY_TO` | var, optional | e.g. `support@naykit.com` |
| `EMAIL_PROJECT_ID` | var | Scaleway project id |
| `EMAIL_API_KEY` | secret | `npx wrangler secret put EMAIL_API_KEY` |
| `EMAIL_DAILY_LIMIT` | var, optional | At most this many emails per UTC day **of each kind** (`reset`, `verify`, `service`, `security`, `notify`, `onboarding`, `budget`, `contact`) (default `250` when unset or not a whole number; `0` stops all email). `contact` is also capped at 100 whatever this says. |
| `CONTACT_EMAIL` | var, optional | Inbox of the landing's contact form (default `hello@naykit.com`); a bare address, otherwise the form is off. |

A global daily cap is the safety net against abuse and cost: every email handed to
the provider first takes a slot in `email_send_counts` (one row per UTC day and kind,
no personal data, migration `0031_email_send_counts.sql`; rows older than 40 days are
pruned as emails go out), in one atomic statement, so parallel sends never pass the
limit. Each kind has its own budget, so a flood of sign-ups cannot use up the
password resets; the total is at most 7× the limit plus the contact form's 100 (1850
a day by default, about €0.46 at €0.25 per 1000). Past it nothing is sent: a reset request still answers the
same 200, a verification resend answers the same 503 as when the provider fails. The
link of an email that did not go out stops working at once: when the cap refused it
(no slot taken) it is deleted, so it counts toward neither the one-a-minute nor the
5-a-day limit of the login; when the provider failed (a slot was taken) it expires
but still counts, so an address the provider refuses, or an outage, costs at most 5
slots per login and kind a day however often someone asks. A
warning without addresses or links is logged, and Sentry gets one "email daily cap
reached" message per day and kind. Nothing is counted while `EMAIL_PROVIDER` is unset.

With a real provider, links are built only from `APP_HOST`: without it nothing is
sent (a warning is logged), never a link from the request's Host header. Scaleway
Transactional Email is called in the `fr-par` region. Tokens are
deleted with the login and the account and are never exported.

### Service emails (package 1, same flag)

Only emails about the account itself: nothing promotes a plan or a feature, no
tracking, plain text, English, a fixed subject without personal data, and a footer
that says why the person gets it plus a Privacy link (`https://<SITE_HOST>/legal/privacy`
when `SITE_HOST` is set, else the app's `/legal/privacy`). Code:
`worker/lib/notifications.ts` (texts, prefs, devices, the timer job),
`worker/routes/emailPrefs.ts` (prefs API and unsubscribe), `worker/scheduled.ts` (cron).

| Email | When | To | Switchable | Default | Kind (daily cap) |
|---|---|---|---|---|---|
| Password changed | after a change in Settings or a reset link | the login | no | always | `service` |
| Account deleted | the owner deleted the whole account | the owner, and each member/viewer it had | no | always | `service` |
| Login deleted | a member/viewer deleted their own login | that login | no | always | `service` |
| Added to an account | the owner created a member/viewer (who added them, role, where to sign in; never the password) | the new login | no | always | `service` |
| Role changed | the owner changed member ↔ viewer (a client-list change alone sends nothing) | that login | no | always | `service` |
| Removed from an account | the owner removed a member/viewer | that login | no | always | `service` |
| New sign-in | sign-in from a device (browser family + OS) this login has not used; never the first device of a login; at most one per device a day | the login | `security_alerts` | on | `security` |
| AI app connected | an OAuth app got its first tokens (not a re-approval of an app still connected) | the login | `security_alerts` | on | `security` |
| New API key | the login created an API key (prefix and scopes, never the key) | the login | `security_alerts` | on | `security` |
| Timer still running | the login's own timer ran past its threshold (1–12 h, default 4); once per time entry; not when the auto-stop limit already ends it | the login that tracks the time | `timer_running` | on, 4 h | `notify` |
| Budget alert | hourly cron: a client's or board's budget reached 80% or is used up; once per budget, threshold and period (see below); all budgets crossed in one run in one email | the account owner only | `budget_alerts` | on | `budget` |

Always-sent emails (`service`) and switchable alerts (`security`) have separate daily
budgets, so a flood of alerts cannot stop a "password changed". Besides the global
cap per kind, each recipient **address** gets at most 5 emails of one topic a day
(`email_recipient_counts`, keyed by an HMAC of the trimmed, lower-case address with a
key derived from `JWT_SECRET`, so a database copy cannot be matched against a list of addresses):
creating and deleting member logins on one address does not reset it. Emails go out
after the answer (`ctx.waitUntil`) and never fail or slow the request.

Switchable emails (alerts and timer reminders) go only to logins whose address is
confirmed (`email_verified_at`). A member or viewer login is created by the owner,
who typed the address: it gets the always-sent emails about that access, but no
switchable ones until the person confirms the address (the "Confirm your email"
strip, or a password reset, which counts as confirming).

The owner's display name appears in members' emails cleaned to letters, digits,
spaces and `. - '` (at most 40 characters; a dot before a letter or digit becomes a
space, so a name cannot look like a domain), always next to the owner's email:
`Ann Smith (ann@example.com)`, or just the email.

- `GET /api/account/email-prefs` → `{ prefs: { security_alerts, timer_running, timer_hours, onboarding_tips, budget_alerts } }`
  and `PATCH` with any of those (booleans; `timer_hours` a whole number 1–12; unknown
  keys are a 400). The signed-in login's own (owner, member or viewer); no row means
  the defaults. REST only: like the password and devices, these are per-login
  account settings that MCP does not manage. 404 while the flag is off.
- Settings → Notifications shows an **Email** card (when `/api/auth/config` says
  `email_flows`); `/settings/notifications` (the emails' footer link) opens it.
- **Unsubscribe** (switchable emails only; never on reset, verify or always-sent
  emails): the footer links to `/unsubscribe#<token>` (a page that asks, then POSTs)
  and the headers `List-Unsubscribe: <https://<app>/api/email/unsubscribe?t=<token>>`
  and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (RFC 8058, sent through
  Scaleway `additional_headers`). `POST /api/email/unsubscribe` (token in `?t=` or a
  JSON `{ token }`) needs no sign-in and reads no cookie; it is the one path exempt
  from the cross-site write check (mail providers post from their own origin), is
  limited per token (10 a minute; mail providers post from shared IPs) with a loose
  per-IP backstop, idempotent, and answers 200 without a redirect; a malformed or
  forged token gets one neutral 400. `GET` on it only redirects to the page. The
  token is `<type>.<login id>.<HMAC-SHA256(K, "email-unsubscribe-v1|login|type|version")>`
  with `K = HKDF-SHA256(JWT_SECRET, info "email-unsubscribe-v1")` and `version` =
  `email_prefs.unsub_version` (0 without a row): nothing else stored, no expiry, it
  can only switch that type off for that login. The token is in a query string, so it
  can reach request logs: to end the links already sent to one login, bump its
  version (`UPDATE email_prefs SET unsub_version = unsub_version + 1 WHERE user_id = ?`,
  or insert a row with `unsub_version = 1`). Rotating `JWT_SECRET` ends every link
  (Settings still works).
  The unsubscribe route works whatever the flag, so a link always does what it says.
- **New-device check**: `login_devices` keeps a SHA-256 of "browser family + OS"
  per login (no IP, no raw User-Agent), with first/last seen; devices unused for a
  year are forgotten. Checked on app sign-in and on a password sign-in in the OAuth
  consent form. Nothing is recorded while the flag is off.
- **Timer job**: cron `7 * * * *` (hourly; `wrangler.jsonc` `triggers`, production
  and staging). `scheduled()` dispatches by the cron string: `7 * * * *` runs the
  email job only while `EMAIL_FLOWS=1` (production: does nothing today), `17 3 * * *`
  stays the backup's (add it to the list when the bucket exists). A sent reminder
  marks the entry (`time_entries.long_run_notified_at`); entries started more than a
  week ago are skipped.
- Data: migration `0032_email_notifications.sql` (`email_prefs`, `login_devices`,
  `email_recipient_counts`, `time_entries.long_run_notified_at`, and the new kinds in
  `email_send_counts`). Prefs and devices are deleted with the login or account and
  are in the login's own export (the owner's in the account export). The per-address
  counters hold no login id, are pruned after two days and are neither deleted with
  an account nor exported (like `email_send_counts`): a deletion must not reset them.

### Budget alerts (same flag)

`worker/lib/budgetAlerts.ts`, run by the hourly cron after the timer and getting-started
jobs. Subjects: "Naykit budget alert: a budget is used up" / "Naykit budget alert: a
budget reached 80%". The body lists each budget (client or board name, % used, hours or
money with currency used of the budget, the period), links to `/time/report` (opens Time →
Report) and carries the one-click opt-out (`/unsubscribe#budget.…`, List-Unsubscribe).

- **Usage** comes from `lib/budget.ts` `budgetStatuses()`, the same function as the Report,
  `get_report` and the in-app alert, called as the owner (all boards, private ones too).
  **Monthly budgets count the calendar month in UTC** (the server has no time zone for
  the owner; the app's report uses the device's, so they can differ by a few hours at
  the turn of a month).
- **Who**: the account owner only (money and rates); never members or viewers. Only with
  the plan feature `budgets` (Pro), a confirmed owner address and `budget_alerts` on
  (default on, also when the owner has no `email_prefs` row).
- **Once**: `clients/boards.budget_alert_80` / `budget_alert_100` hold the key the alert
  was claimed for, `<kind>:<amount>:<period>:<currency>|<YYYY-MM or total>`. A new UTC
  month (monthly budgets) or a changed budget means a new key, so it is alerted again; a
  budget PATCH (REST or MCP) that really changes kind, amount or period also clears both
  in the same `UPDATE` (`resetBudgetAlerts`). A budget that jumps past 100% gets only the
  "used up" email. Claimed with a conditional `UPDATE` before the send (racing runs send
  once); a send that never reached the provider (the daily or per-address cap, or a
  database error while counting it) gives the claims back, a provider failure keeps them.
- **Bounded by D1 queries**: the job runs through a metered database binding and stops
  at 400 queries a run (a batch counts each statement), leaving the rest of the
  per-invocation limit to the other cron jobs; up to 50 owner accounts a run. Every budget
  is counted (no cap of 100 like the report): an account with more budgets than fit is
  counted a page at a time in a stable order (clients, then boards, by id) and continues
  on the next run (`users.budget_alerts_offset`); accounts take turns by
  `users.budget_alerts_checked_at`.
- Client and board names (a member may name a board) are cleaned like display names:
  letters, digits, spaces and `. - '`, a dot before a letter or digit becomes a space,
  at most 60 characters.
- The in-app alert (Settings → Notifications → Budgets, per device, while the app is
  open) stays as it was.
- Data: migration `0039_budget_alerts.sql` (the alert columns on `clients` and `boards`,
  in the owner's export and deleted with the rows; `users.budget_alerts_checked_at` and
  `budget_alerts_offset`;
  `email_prefs.budget_alerts`; the kind `budget` in `email_send_counts`).

### Getting-started emails (package 2, `EMAIL_FLOWS=1` and `ONBOARDING_EMAILS=1`)

Two emails that explain the free product the person already has (no plan, price or
offer), plain text with the same text as simple HTML (no images, no remote content,
no tracking). Their own flag because they sit between service and commercial email
(LSSI-CE art. 21; legal register item 29): staging sets it, production leaves it unset
until a lawyer has looked at them. Code: `worker/lib/onboarding.ts`.

| Email | When | To | Switchable | Default | Kind (daily cap) |
|---|---|---|---|---|---|
| Welcome to Naykit | right after the address is confirmed (verify link, password reset, Google sign-up or Google connected); the hourly cron is a backstop. Only within 2 days of the confirmation and for logins under 30 days old | account owners | `onboarding_tips` | on | `onboarding` |
| Getting started with Naykit | hourly cron, 3 to 10 days after the welcome, only while the owner has not done the basics (a task of their own, time tracked, an AI assistant connected); lists only the missing steps | account owners | `onboarding_tips` | on | `onboarding` |

- **Owners only** (`users.account_id IS NULL`, the people who signed up themselves).
  Members and viewers never: the owner created their login with an address the owner
  typed, and they already get "You were added to a Naykit account".
- **Once each**: `users.welcome_email_at` / `getting_started_email_at` are claimed with
  a conditional `UPDATE` before the send. A send the daily cap refused (or the
  per-address cap skipped) gives the claim back for a later run; a provider failure
  keeps it. The follow-up needs a welcome, so logins from before migration 0036 never
  get one.
- Both carry the one-click opt-out (`/unsubscribe#tips.…`, List-Unsubscribe headers)
  for `onboarding_tips`; Settings → Notifications shows the switch to owners.
- Data: migration `0036_onboarding_emails.sql` (the two `users` columns, in the
  login's export; `email_prefs.onboarding_tips`; the kind `onboarding` in
  `email_send_counts`).

## Paid Pro and Team (optional)

Pro (up to 3 people) and Team (up to 10) can be bought through [Paddle](https://www.paddle.com), the merchant of record: Paddle takes
the payment, charges VAT and sends the invoice; card details never reach Naykit. Off unless every
value below is set and `EMAIL_FLOWS=1` (a buyer needs a confirmed address).

| Name | Kind | What |
|---|---|---|
| `BILLING` | var | `1` puts the plans on sale. Off with the rest set: no new purchases, existing subscriptions keep working |
| `PADDLE_ENV` | var | `sandbox` or `live`; keys of the other environment are refused |
| `PADDLE_CLIENT_TOKEN` | var, public | client-side token for the pay page |
| `PADDLE_PRICE_MONTH`, `PADDLE_PRICE_YEAR`, `PADDLE_PRICE_TEAM_MONTH`, `PADDLE_PRICE_TEAM_YEAR` | var, public | price ids, all four different; the amounts must equal `PLAN_PRICES` in `shared/plans.ts`, tax included |
| `PADDLE_API_KEY` | secret | write access to customers, transactions, subscriptions, adjustments and customer portal sessions |
| `PADDLE_WEBHOOK_SECRET` | secret | secret of the notification destination |

At Paddle: the default payment link is `https://<SITE_HOST>/pay`, and one webhook destination
`https://<APP_HOST>/api/billing/webhook` gets every `subscription.*` event and `adjustment.created`,
`adjustment.updated`.

| Method | Path | |
|---|---|---|
| GET | `/api/billing` | plan, prices and subscription (owner) |
| POST | `/api/billing/checkout` | `{ "plan": "pro" \| "team", "interval": "month" \| "year" }` → `{ url }` of the pay page (owner, browser) |
| POST | `/api/billing/preview` | the same body → `{ amount, currency, next_at }`: what moving the live subscription there costs now |
| POST | `/api/billing/change` | the same body plus the `amount` shown: moves it and charges the card |
| POST | `/api/billing/portal` | `{ url }` of Paddle's customer portal: card, invoices, cancelling |
| POST | `/api/billing/refresh` | after paying: asks Paddle when the webhook is late |
| POST | `/api/billing/webhook` | Paddle's events, HMAC-signed |

- The pay page (`/pay`) loads Paddle's script, so it is served on the site host only, with its own
  CSP; the app's origin never runs it.
- Only the webhook (or asking Paddle) switches Pro on. A subscription belongs to the account whose
  checkout id the server put into the transaction, never to an email typed at the checkout.
- A live subscription only moves up (a bigger plan, a longer period); Paddle takes off what is left of
  the paid period. The person confirms the exact amount, and the Worker refuses to charge more. One change at a time:
  `change_until` locks the subscription while the card is charged. Down:
  cancel and choose again when the paid time ends.
- **People:** `PEOPLE_LIMIT` in `shared/plans.ts` counts the owner and the members, on gifts too. Viewers
  are free. An account over its limit keeps everyone and cannot add more.
- `active`, `trialing` and `past_due` give the plan. Gifts (`plan_grants`) are separate and stay.
- Deleting an account cancels its subscription first and deletes nothing if Paddle cannot confirm
  it. A payment without an account, or a second subscription, is cancelled and refunded
  (`billing_jobs`, retried hourly). A full refund of a payment whose
  period still runs ends the plan at once: mind this with goodwill refunds, also of a month paid before
  moving to a year.
- The owner of a yearly plan gets an email 20 days before it renews (at least 15 are promised): the date,
  the amount read from Paddle and how to cancel (`worker/lib/renewalEmail.ts`, hourly cron, always sent).
- **Apply migrations `0044_billing.sql` to `0046_renewal_notice.sql` before deploying this version**: every signed-in request reads
  `billing_subscriptions`.

## Error reporting (optional)

Errors go to Sentry (EU region) only when a DSN is configured; without one
nothing is sent. No users, cookies, headers, request bodies, query strings,
SQL parameters, local variables or click targets are collected
(`worker/lib/monitoring.ts`, `src/sentryClient.ts`).

- **Worker:** `npx wrangler secret put SENTRY_DSN` (and `--env staging`).
- **Browser:** `VITE_SENTRY_DSN=...` in `.env.production.local` /
  `.env.staging.local` (gitignored), read at build time by both the client and
  the Worker. The browser sends its reports to `POST /api/monitoring/errors`
  (`worker/routes/monitoring.ts`), never to Sentry directly: the Worker accepts
  only envelopes for that same DSN (which must be in Sentry's EU region,
  `oNNN.ingest.de.sentry.io`), only event items, up to 64 KB, 10 a minute per
  IP, rebuilds each event from an allowlist (no user, device, OS, browser,
  culture, headers or extra) and forwards it to the DSN's ingest host without
  the visitor's IP. The browser SDK runs without its default integrations, so
  it reads no user agent, referrer, screen or locale. `connect-src` stays
  `'self'`.

## Backups

Two layers:

- **D1 Time Travel**: the database at any minute in the plan's window
  (`wrangler d1 time-travel restore task-manager-db-eu --timestamp=<ISO time>`).
- **Daily dump to R2** (`worker/lib/backup.ts`, cron at 03:17 UTC): the whole
  database as SQL in a private EU bucket, `d1/YYYY-MM-DD.sql.gz`, kept 30 days.
  Enable it with the commented `r2_buckets` block in `wrangler.jsonc` and by adding
  `"17 3 * * *"` to `triggers.crons` (next to the hourly email job; `worker/scheduled.ts`
  dispatches by the cron string). A failed run shows as a failed cron invocation.

The dump restores into an **empty** database with one command: rows are in
foreign-key order (unlike `wrangler d1 export`) and every INSERT checks that its
parent exists. The dump is read while the app keeps writing, so a row created
during the backup may be skipped on restore; it is in the next day's dump.
The whole dump is built in memory: fine for tens of MB of data, revisit (stream
it or split it) before the database grows near the Worker's 128 MB limit.

## Restoring a backup

A backup brings back the database as it was, including things that were
revoked or deleted since: old passwords and sessions, revoked API keys and
OAuth tokens, earlier roles, and deleted accounts (GDPR). Follow every step.

1. **Before restoring**, save the list of deleted logins from the current
   database (the backup may be older than some deletions):
   `npx wrangler d1 execute task-manager-db-eu --remote --command "SELECT id FROM deleted_accounts"`.
2. **Restore** into a new database, from R2. Backups are encrypted with the
   `BACKUP_ENCRYPTION_KEY` secret (see the secrets step above). Type the key
   without echo, so it stays out of the shell history:
   ```sh
   npx wrangler r2 object get task-manager-backups/d1/2026-12-04.sql.gz.enc --jurisdiction eu --remote --file=restore.sql.gz.enc
   read -rs BACKUP_ENCRYPTION_KEY && export BACKUP_ENCRYPTION_KEY      # PowerShell: $env:BACKUP_ENCRYPTION_KEY = Read-Host -MaskInput
   npm run backup:decrypt -- restore.sql.gz.enc restore.sql.gz
   gzip -d restore.sql.gz
   npx wrangler d1 create task-manager-db-restore --jurisdiction=eu
   npx wrangler d1 execute task-manager-db-restore --remote --file=restore.sql
   rm restore.sql restore.sql.gz.enc   # plain-text dump: do not keep it around
   ```
   or with Time Travel on the existing database.
3. **Delete the deleted logins again**: for every id from step 1 that is back,
   run the statements of `deleteWholeAccount()` (owners,
   `worker/routes/accountData.ts`) or `removeMemberLogin()` (members,
   `worker/routes/members.ts`), and put the ids back into `deleted_accounts`.
4. **Sign everyone out and revoke OAuth**, so a password, session or token
   that was changed or revoked after the backup cannot work again:
   ```sql
   UPDATE users SET sessions_valid_after = strftime('%Y-%m-%dT%H:%M:%fZ', 'now');
   UPDATE oauth_tokens SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE revoked_at IS NULL;
   UPDATE sessions SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE revoked_at IS NULL;
   DELETE FROM oauth_codes;
   -- A client link revoked or replaced after the backup would work again: drop
   -- them all; owners make new ones (Settings -> Clients -> Client link).
   DELETE FROM client_links;
   -- Task totals (migration 0029) as of the rows actually restored: the dump is
   -- not one snapshot, so a total read before a late entry can be off. Dumps from
   -- lib/backup.ts already end with this; run it after Time Travel or a hand-made dump.
   UPDATE tasks SET
     tracked_seconds = COALESCE((SELECT SUM(te.duration_seconds) FROM time_entries te
                                  WHERE te.task_id = tasks.id AND te.ended_at IS NOT NULL), 0),
     pomodoro_total  = (SELECT COUNT(*) FROM pomodoro_done pd WHERE pd.task_id = tasks.id);
   -- Per-board task counts (migration 0034) used by the task cap: same reason,
   -- run after the rows are in (a dump that adds rows under the triggers
   -- counts them twice). Dumps from lib/backup.ts already end with this.
   UPDATE boards SET task_count = (SELECT COUNT(*) FROM tasks t
                                   JOIN columns c ON c.id = t.column_id
                                   WHERE c.board_id = boards.id);
   ```
   With paid Pro on, first switch the webhook destination **off at Paddle**: an event about
   an account the backup does not have cancels its subscription and refunds **all** its
   payments. Look at the payments made since the backup in Paddle's dashboard and decide
   about those by hand, then ask Paddle for every other state again (hourly job, two at a
   time) and switch the destination back on:
   ```sql
   UPDATE billing_subscriptions SET checked_at = '2000-01-01T00:00:00.000Z', period_ends_at = '2000-01-01T00:00:00.000Z' WHERE status <> 'canceled';
   ```
5. **Point `wrangler.jsonc` at the restored database and deploy.**
6. **Tell the owners** the restore time and ask them to check API keys, members
   and roles, to change any password they changed since that time, and to make
   new client links (step 4 removed them).
7. **Delete `restore.sql`** and `restore.sql.gz` from your computer: they hold
   personal data (both are gitignored).

Practise steps 2 and 4 on a scratch database once a quarter. Deleted login ids
are kept 90 days (longer than any restore window), see
`worker/lib/deletedAccounts.ts`.

## License

[GNU AGPL-3.0](LICENSE) (`AGPL-3.0-only`), starting with v1.9.0.

- **v1.8.0 and earlier** were released under the MIT License, and those
  releases stay MIT.
- **v1.9.0 and later** are AGPL-3.0: you can use, modify and self-host it, but if
  you run a modified version as a network service, you must offer its users the
  complete source code of your version under the same license.

Contributions: please open an issue before a pull request. Outside code can
only be merged under a short contributor agreement (CLA), so the author keeps
the right to relicense the project.
