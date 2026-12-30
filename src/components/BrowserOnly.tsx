import type { ReactNode } from "react";
import { nativeHost } from "../host.ts";
import type { Section } from "../settingsSections.ts";

/**
 * Passwords, keys, members and public links are managed in the browser only: the server
 * refuses them to a native app (worker/nativeAuth.ts requireBrowserFor), so the app shows
 * where to go instead of a form that cannot work. On the site this is just its children.
 * `section`: where in Settings the browser opens.
 */
export function BrowserOnly({
  title,
  text,
  section,
  children,
}: {
  title: string;
  text: string;
  section: Section;
  children: ReactNode;
}) {
  const host = nativeHost();
  if (!host) return <>{children}</>;
  return (
    <div className="settings-card">
      <h3>{title}</h3>
      <p className="muted">{text}</p>
      <div className="settings-actions">
        <button type="button" className="btn" onClick={() => host.openBrowser(`/settings/${section}`)}>
          Open in the browser
        </button>
      </div>
    </div>
  );
}
