# CLAUDE.md

Guidance for Claude Code (and its subagents) working in this repository.
README.md documents the API, setup and deploy steps in full; this file holds the
rules and traps that are easy to get wrong.

## What this is

A multi-tenant Kanban board with a time tracker, timesheet, client rates,
Pomodoro and an MCP endpoint, running on **Cloudflare Workers + static assets +
D1** (not Pages). Open registration; one account can have members.

- `src/` React 18 + Vite + TS client
- `worker/` Worker API: `index.ts` (router), `routes/*`, `mcp/` (MCP server and
  tools), `oauth.ts` (OAuth 2.1 server for MCP clients), `auth.ts`,
  `permissions.ts`, `security.ts`, `hub.ts` (live-sync Durable Object)
- `shared/types.ts` types shared by client and Worker
- `schema.sql` full schema for a fresh DB; `migrations/` incremental changes
- `public/_headers` security headers for static assets

## Commands

```sh
npm run dev        # Vite + Worker locally (local D1, secrets from .dev.vars)
npx tsc -b         # typecheck client + worker
npm run build      # typecheck + production build (run before every commit)
node node_modules/vite/bin/vite.js preview   # production build + Worker, port 4173
                   # (not `npx vite preview`: on Windows stopping npx leaves
                   # node/workerd running and locking node_modules)
npx wrangler d1 migrations apply task-manager-db-eu --local   # local DB schema
npm run build:staging   # build for the staging Worker (Vite mode staging -> .env.staging)
# Staging deploys/migrations (db:staging:migrate, deploy:staging): Claude may run them
# (owner's standing permission, 2026-12-11) from develop, after tests pass.
npm run db:local   # apply schema.sql to the local D1
npm test           # Vitest inside workerd (@cloudflare/vitest-plugin), ~3 s
npm run admin -- <find|stats|delete|log|grant|revoke|plans> --local   # operator CLI (scripts/admin);
                   # --staging/--prod are run by the user, not by Claude
```

## Tests

`test/` runs the real Worker in workerd against a per-file D1 built from
`migrations/` (`vitest.config.ts`, `test/setup.ts`). Test-only secrets live in
`vitest.config.ts`; never use `.dev.vars` values.

- `test/helpers.ts`: `api()` calls the Worker like the browser (same-origin,
  fresh IP per request so rate limits stay out of the way), `seedAccount()`
  builds an account with clients, boards, tasks, checklist, time and a voice
  note, `addMember()`, `snapshot()` (proves a refused request changed nothing),
  `createApiKey()` / `callTool()` for MCP.
- `isolation.accounts.test.ts`: every id-taking route answers 404 for another
  account; lists and searches never leak. `isolation.roles.test.ts`: viewer,
  member and money rules. `isolation.mcp.test.ts`: the same over MCP, including
  name-based column/client references and key scopes.
- **A new route or MCP tool needs a probe in these files.** A 404 from the
  router (`{"error":"Not found"}`) means the probe hit no route; the tests
  reject it so a typo cannot pass silently.
- Outbound `fetch` is mocked to throw in these tests: a missed ownership check
  must fail, not call Anthropic.
- The operator CLI (`scripts/admin`) runs under plain Node and imports Worker
  code (`routes/members.ts`, `routes/accountData.ts`). Those modules must not
  import `cloudflare:workers` at runtime (e.g. via `hub.ts`); `npm test` also
  loads the CLI modules under Node (`scripts/check-admin-import.mjs`) because
  workerd tests cannot catch it.

## Rules

- **Production deploys, production migrations and anything touching production
  are run by the user.** Give the exact command; do not run `npm run deploy`,
  `wrangler deploy` for production, `wrangler d1 ... task-manager-db-eu --remote`,
  `wrangler secret` (any environment) or push `master`, release branches or tags
  yourself.
- **Pushing `develop` is allowed** (owner's standing permission, 2026-12-11): push
  it after merging and green tests. Never force-push.
- **Staging is the exception:** Claude may run `npm run db:staging:migrate` and
  `npm run deploy:staging` itself, from `develop` (check the branch first), once
  `npx tsc -b` and `npm test` pass, then verify staging (e.g. `curl` the health and
  config endpoints) and report the version id. Staging secrets stay with the user.
- **Never print raw user data** (emails, password hashes, tokens, task content)
  from DB dumps or queries. Report counts and aggregates only.
- `private/` is local-only (excluded via `.git/info/exclude`; the repo is
  public). Never `git add -f` anything from it. Backups `backup-*.sql` are
  gitignored and must stay out of git.
- **Features with a legal angle** (other people's data, money, public links, files,
  monitoring of people, a new third-party service) get a row in
  `private/legal-review-register.md` *before* they are built. Nothing in that
  register ships in a public launch (Pro, payments, domain) until its status is
  verified by a lawyer or gestor. Never claim "no legal problems": state what was
  researched and that a professional must confirm.
- License is **AGPL-3.0-only** (v1.9.0+). Outside code needs a CLA.

## Security model (read before touching `worker/`)

- **Identity** (`auth.ts`): `actorId` = who is signed in; `accountId` = whose
  data it is (the owner). Roles: `owner`, `member`, `viewer`.
- **Native apps** (`nativeAuth.ts`): built-in OAuth clients (`oauth_clients.first_party`)
  call `/api` with a Bearer token of scope `app`; registration can never grant it. API keys
  and MCP tokens stay refused on `/api`, `app` tokens on `/mcp`. Each device is one
  `grant_id`. A route that changes credentials or access must be in `requireBrowserFor()`
  (writes under `/api/account` are blocked unless listed) with a probe in
  `test/native-auth.test.ts`.
- **Shared data is keyed by the account**: `boards.user_id`, `clients.user_id`,
  `voice_notes.user_id` hold the **accountId**, despite the column name.
  Credentials, timers, Pomodoro, API keys and OAuth tokens belong to the
  **actor**. `time_entries.user_id` is the actor who tracked the time.
- **`worker/permissions.ts` is the single source of truth.** Writes call
  `requireCan(who, action)`; reads filter with `visibleBoards()` /
  `visibleClients()` (members and viewers can be narrowed to a client list:
  `Identity.clientScope`, `isNarrowed()`); writes on an id resolve it with the
  `assert*Visible` guards in `db.ts` (404 for hidden), MCP name lookups
  (`resolveColumn`) go through `visibleBoards` too; money fields go through `redactMoney()`; API keys and
  OAuth tokens of viewers are cut down by `effectiveScopes()`. Nothing else
  compares roles.
- **`worker/plan.ts` is the same for plans** (Free / Pro / Team, per account):
  `requirePlan(who, feature)` (403 `code: "plan_required"`), `requireBoardSlot()`;
  `requireClientSlot()`; `Identity.plan` comes from `plan_grants` in
  `IDENTITY_COLUMNS`. AI assistants (MCP) work on Free within the same limits.
  A new Pro feature goes in
  `NEEDS` there and gets a probe in `test/plans.test.ts`. Losing a plan never
  deletes data. Tests: `register()` grants Pro unless `{ plan: "free" }`.
- **Private boards** (`boards.private = 1`): `visibleBoards()` hides them from
  everyone except the owner, so every query that goes through it (and the
  `assert*Visible` guards) skips them; setting the flag needs `board:private`
  (owner only). `lib/scope.ts` holds the same rule in SQL for code with only
  ids (`boardInScope`, `stopTimersOutsideScope`): keep the two in sync.
- A narrowed member must not end up with something they cannot see: a new
  board needs one of their clients, detaching is refused, and
  `lib/scope.ts` `stopTimersOutsideScope()` stops their timer when a list, a
  board's client or a client changes.
- A resource of another account must answer **404**, not 403 (do not reveal
  that it exists). A forbidden action on a visible resource answers 403.
- Every SQL statement on account data must be scoped by `accountId` (or go
  through a row already loaded with that scope). Bind values, never
  interpolate.
- REST and MCP must enforce the same rules: a change to a route usually needs
  the same change in `worker/mcp/tools.ts`.
- `/api/*` writes from another site are refused in `index.ts`
  (`isCrossSiteWrite`). Security headers: `public/_headers` for static assets,
  `worker/security.ts` for Worker responses; keep them in sync. The CSP allows
  no inline `<script>`/`<style>`.
- No `dangerouslySetInnerHTML`; links in user content only `http(s):`/`mailto:`.
- User Anthropic keys are encrypted (`lib/secretbox.ts`); there is no
  server-wide key.

## Database (D1)

- Production DB: `task-manager-db-eu` (EU jurisdiction). Local D1 data is keyed
  by `database_id`.
- **D1 does not reliably cascade deletes.** Delete child rows explicitly in one
  `env.DB.batch([...])`.
- Schema changes: add a new numbered file in `migrations/` **and** update
  `schema.sql`. Migrations are additive (expand → migrate → contract), so a code
  rollback never breaks the DB.
- **A new table with user data** must be added to account deletion
  (`deleteWholeAccount()` in `routes/accountData.ts`, and `removeMemberLogin()`
  in `routes/members.ts` if it holds per-login rows), to the export allowlists
  in `accountData.ts`, and to `KNOWN_TABLES` in `test/account-deletion.test.ts`
  (the test fails until it is). Deleted login ids go to `deleted_accounts`.
  The operator CLI (`scripts/admin`) records and reuses these same functions,
  so it needs no change; keep them free of reads that decide what to delete.
- `tasks.tracked_seconds` and `tasks.pomodoro_total` are kept by triggers on
  `time_entries` and `pomodoro_done` (migration `0029`). Never write them by hand;
  a dump must create triggers after the rows (`lib/backup.ts` does), or a restore
  counts time twice. `test/task-totals.test.ts` checks them against a live sum.
- `boards.task_count` is kept the same way by triggers on `tasks` and `columns`
  (migration `0034`); the task cap (`plan.ts` `ACCOUNT_TASK_COUNT`) sums it per
  account. Never write it by hand; `lib/backup.ts` recomputes it on restore;
  `test/board-task-counts.test.ts` checks it against a live count.
- `wrangler d1 export` writes tables in an order that violates foreign keys on
  import; a dump must be rebuilt in FK order before `d1 execute --file`.

## Git and releases

Git-flow: `feature/*`, `fix/*`, `chore/*` branch from `develop` and merge back
with `--no-ff`. A release: `release/vX.Y.Z` from `develop` →
`npm version X.Y.Z --no-git-tag-version` → commit
`chore(release): prepare vX.Y.Z` → merge `--no-ff` into `master` with message
`Release vX.Y.Z: <summary>` → annotated tag with the same message → merge back
into `develop` → push `master`, `develop` and the tag → a GitHub Release for the
tag (`gh release create vX.Y.Z --verify-tag --title "vX.Y.Z — <summary>"
--notes-file <notes>`: a line on the theme, a short list of changes, and which
migrations it needs; publishing it is the user's call, like the push).
Conventional commit prefixes (`feat`, `fix(security)`, `chore`).

## Subagents

- `security-reviewer` (Opus, read-only): run on the diff before merging any
  change to `worker/`, auth, permissions, SQL or headers.
- `test-runner` (Haiku): runs typecheck/build/tests and reports only failures.
- Built-in `Explore` for wide code searches.

## Agent tooling

- `.claude/hooks/guard-bash.mjs` (`PreToolUse` on `Bash` and `PowerShell` via
  `.claude/settings.json`): blocks production deploy, remote prod D1, `wrangler
  secret`, any `git push` except `git push origin develop`, `admin --prod/--staging`,
  and `gh release create`, so agents cannot touch prod or publish. Staging deploy
  and staging migration are allowed only from the `develop` branch. It affects
  only the agent's tool calls, not the owner's own terminal. Tests:
  `node --test .claude/hooks/guard-bash.test.mjs`.
- `/review` (`.claude/commands/review.md`): runs `security-reviewer` when
  sensitive areas changed, then `test-runner`, and returns one short summary.
- `/new-route` (`.claude/commands/new-route.md`): enforces the full REST/MCP,
  permissions, isolation tests, plan, migration, and account-deletion checklist.
