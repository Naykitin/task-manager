---
description: Run security-reviewer (when sensitive areas changed) and test-runner on the current diff, then return one short summary.
argument-hint: "[git-diff-range, default: develop...HEAD]"
---

Review the current branch before merging.

## 1. Determine the diff

- Use `$ARGUMENTS` as the git diff range if provided; otherwise default to `develop...HEAD`.
- Run `git diff --stat <range>` and `git diff --name-only <range>` (also check `git status --short` for uncommitted changes and note them if present).

## 2. Conditional security review

Check whether the changed files touch any security-sensitive area:
- `worker/` (routes, auth, permissions, plan, hub, oauth, security, db, lib)
- `worker/mcp/` (MCP server or tools)
- SQL / schema (`migrations/`, `schema.sql`)
- Security headers (`public/_headers`, `worker/security.ts`)
- Any auth, permissions, or access-control logic

If **any** of these are touched, invoke the **`security-reviewer`** subagent with the diff range `<range>` and wait for its findings. If none are touched, skip `security-reviewer` and state why in the summary.

## 3. Run verification checks

Invoke the **`test-runner`** subagent to run typecheck (`npx tsc -b`), tests (`npm test`), and build (`npm run build`).

## 4. Report

Return one short, structured summary with three sections:

- **Must fix**: blocking security findings (`must fix` from `security-reviewer`) and any typecheck, test, or build failures. Say "None" if empty.
- **Should fix**: non-blocking findings (`should fix` from `security-reviewer`). Say "None" if empty.
- **Verified**: diff range reviewed, whether `security-reviewer` ran (or why it was skipped), and the `test-runner` pass/fail line.

Do not edit files or commit changes during `/review`.
