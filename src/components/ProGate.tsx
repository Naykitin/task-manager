import { useAuth } from "../auth.tsx";
import { nativeHost } from "../host.ts";
import { Raccoon } from "./Raccoon.tsx";

/**
 * What to do about a Pro feature on Free. A native app never says where to buy (the app
 * stores' rules on purchases outside the app, private/legal-review-register.md item 40).
 */
export function useProNote(): string {
  const { user } = useAuth();
  if (!user?.billing) return "Pro is invitation-only while Naykit is in beta. Paid plans are coming; nothing you create is ever lost.";
  if (nativeHost()) return "It is not included in this account's plan.";
  return user.role === "owner" ? "You can get it in Settings → Plan." : "The owner of the account can get it in Settings → Plan.";
}

/** A small "Pro" label next to a locked control ("Team" where the plan itself is named). */
export function ProBadge({ plan = "pro" }: { plan?: "pro" | "team" }) {
  return <span className="pro-badge">{plan === "team" ? "Team" : "Pro"}</span>;
}

/** In place of a Pro screen on the Free plan. */
export function ProGate({
  feature,
  children,
  raccoon = true,
}: {
  feature: string;
  children?: React.ReactNode;
  /** Off where a raccoon is already on screen (Settings has one beside the menu). */
  raccoon?: boolean;
}) {
  const note = useProNote();
  return (
    <div className="settings-card pro-gate" role="note">
      {raccoon && <Raccoon pose="jar" size={88} />}
      <div className="pro-gate-text">
        <h3>
          {feature} <ProBadge />
        </h3>
        <p className="muted">{note}</p>
        {children}
      </div>
    </div>
  );
}
