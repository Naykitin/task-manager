import { Raccoon } from "./Raccoon.tsx";

/** The message for a Pro feature on Free; the server says the same in its 403. */
export const PRO_NOTE = "Pro is invitation-only while Naykit is in beta. Paid plans are coming; nothing you create is ever lost.";

/** A small "Pro" label next to a locked control. */
export function ProBadge() {
  return <span className="pro-badge">Pro</span>;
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
  return (
    <div className="settings-card pro-gate" role="note">
      {raccoon && <Raccoon pose="jar" size={88} />}
      <div className="pro-gate-text">
        <h3>
          {feature} <ProBadge />
        </h3>
        <p className="muted">{PRO_NOTE}</p>
        {children}
      </div>
    </div>
  );
}
