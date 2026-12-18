---
description: Implement or plan a new REST route or MCP tool using the full CLAUDE.md security, isolation, plan, and schema checklist.
argument-hint: "<feature description>"
---

Implement the requested REST route and/or MCP tool: **$ARGUMENTS**

Read `CLAUDE.md` first. Work through **every** item below in order without skipping any. For any item that genuinely does not apply (for example, no new table or not Pro-gated), explicitly state `N/A` and why before moving on.

## Checklist

1. **REST route (`worker/routes/*` and `worker/index.ts`)**
   - Add or update the handler in `worker/routes/*` and wire it in `worker/index.ts`.
   - Validate and bound inputs; parse JSON with `readJson`; bind all SQL parameters (never interpolate).
   - Keep `actorId` vs `accountId` straight: shared data (`boards`, `clients`, `voice_notes`) uses `accountId`; per-user data (credentials, timers, Pomodoro, API keys, OAuth tokens, `time_entries.user_id`) uses `actorId`.
   - For deletes, remove child rows explicitly in one `env.DB.batch([...])` (D1 does not reliably cascade).

2. **MCP parity (`worker/mcp/tools.ts`)**
   - Add or update the corresponding MCP tool in `worker/mcp/tools.ts` with the exact same permission, visibility, and plan rules.
   - Ensure viewer keys respect `effectiveScopes()`, and name-based lookups (columns, clients, boards) go through `visibleBoards()` / `visibleClients()`.

3. **Permissions and visibility (`worker/permissions.ts`, `worker/db.ts`)**
   - Gate writes with `requireCan(who, action)` (do not compare roles inline).
   - Scope reads with `visibleBoards()` / `visibleClients()` and scope writes on an id with `assert*Visible` guards in `worker/db.ts`.
   - Return **404** for another account's or hidden resource (including private boards and narrowed `clientScope`); return **403** for a forbidden action on a visible resource.
   - Pass money fields through `redactMoney()` where members or viewers can read them.

4. **Isolation tests**
   - Add probes in:
     - `test/isolation.accounts.test.ts` (other account gets 404; lists/searches do not leak)
     - `test/isolation.roles.test.ts` (viewer, member, narrowed client scope, and money rules)
     - `test/isolation.mcp.test.ts` (same rules over MCP, including key scopes)
   - Confirm probes hit the real route (not router 404 `{"error":"Not found"}`).

5. **Plan gating (if Pro/Team feature)**
   - Add the feature to `NEEDS` in `worker/plan.ts` and enforce `requirePlan(who, feature)` (or slot guard).
   - Add a probe in `test/plans.test.ts`.
   - Never delete user data when a plan is lost.

6. **Database schema and migrations (if schema changes)**
   - Add a new numbered additive migration in `migrations/` (expand -> migrate -> contract) **and** update `schema.sql` to match.

7. **User-data table hooks (if adding a new table with user data)**
   - Add deletion to `deleteWholeAccount()` in `worker/routes/accountData.ts`.
   - Add per-login deletion to `removeMemberLogin()` in `worker/routes/members.ts` if the table stores per-login rows.
   - Add the table to the export allowlists in `worker/routes/accountData.ts`.
   - Add the table name to `KNOWN_TABLES` in `test/account-deletion.test.ts`.
   - Keep `worker/routes/accountData.ts` and `worker/routes/members.ts` free of runtime `cloudflare:workers` imports (verified by `scripts/check-admin-import.mjs`).

8. **Verify**
   - Run `/review` (or `security-reviewer` + `test-runner`: `npx tsc -b`, `npm test`, `npm run build`) and confirm every item above is satisfied.
