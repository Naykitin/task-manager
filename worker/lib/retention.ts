// How long data that only serves operations is kept. Stated in the Privacy Policy.

/** The AI activity log (mcp_audit_log), days. */
export const AUDIT_RETENTION_DAYS = 90;

/** ISO cutoff: entries created before it are past the retention window. */
export function auditCutoff(now = Date.now()): string {
  return new Date(now - AUDIT_RETENTION_DAYS * 86_400_000).toISOString();
}
