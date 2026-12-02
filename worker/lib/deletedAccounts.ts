// deleted_accounts keeps the ids of deleted logins only as long as a backup or
// D1 Time Travel could bring them back. Longer than every restore window
// (Time Travel and the planned R2 backups are 30 days), then purged.
import type { Env } from "../env.ts";

export const DELETED_IDS_RETENTION_DAYS = 90;

/** Statement that drops ids older than the retention window; run with each deletion. */
export function purgeOldDeletedIds(env: Env, now: string): D1PreparedStatement {
  return env.DB.prepare(
    `DELETE FROM deleted_accounts
      WHERE deleted_at < strftime('%Y-%m-%dT%H:%M:%fZ', ?, '-${DELETED_IDS_RETENTION_DAYS} days')`,
  ).bind(now);
}
