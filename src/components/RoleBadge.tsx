import type { User } from "../../shared/types.ts";

/** "member" / "viewer" marker next to the email; owners get none. */
export function RoleBadge({ user }: { user: User }) {
  if (user.role === "owner") return null;
  const title =
    user.role === "viewer"
      ? `Read-only access to ${user.account_email}'s account`
      : `Member of ${user.account_email}'s account`;
  return (
    <span className="member-badge" title={title}>
      {user.role}
    </span>
  );
}
