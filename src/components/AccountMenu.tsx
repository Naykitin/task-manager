import { useId, useRef, useState } from "react";
import { useAuth } from "../auth.tsx";
import { useFeatures } from "../features.ts";
import { visibleSections, type Section } from "../settingsSections.ts";
import { Popover } from "./Popover.tsx";
import { RoleBadge } from "./RoleBadge.tsx";
import { Avatar } from "../people.tsx";
import { promptInstall, useInstall } from "../install.ts";
import { useSiteLinks } from "../siteLinks.ts";

/** Settings sections the menu links to directly (when this login sees them). */
const SHORTCUTS: Section[] = ["account", "members", "notifications", "appearance", "integrations"];

/**
 * Phone and rail account button: the login's avatar (emoji or initials). The menu
 * shows who is signed in, shortcuts into Settings, installing the app, links to the
 * public site (once it is served) and Log out.
 */
export function AccountMenu({
  side = false,
  onOpenSettings,
}: {
  side?: boolean;
  onOpenSettings: (section: Section) => void;
}) {
  const { user, logout } = useAuth();
  const features = useFeatures();
  const install = useInstall();
  const site = useSiteLinks();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  if (!user) return null;
  const close = () => setOpen(false);
  const shortcuts = visibleSections(user, features).filter((s) => SHORTCUTS.includes(s.id));
  const go = (section: Section) => {
    close();
    onOpenSettings(section);
  };

  return (
    <>
      <button
        ref={ref}
        type="button"
        className="avatar-btn"
        aria-label={`Account: ${user.email}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((v) => !v)}
      >
        {/* The profile's emoji or initials in its colour, as on cards and in the Timesheet. */}
        <Avatar
          person={{ id: user.id, email: user.email, name: user.display_name, avatar: user.avatar, avatar_tone: user.avatar_tone }}
          size="md"
        />
      </button>
      {open && (
        <Popover anchorRef={ref} onClose={close} side={side} id={menuId} label="Account" className="account-menu">
          <div className="menu-note account-note">
            <span className="account-email">{user.email}</span>
            <RoleBadge user={user} />
          </div>
          {shortcuts.map((s) => (
            <button key={s.id} type="button" role="menuitem" className="menu-item" onClick={() => go(s.id)}>
              {s.label}
            </button>
          ))}
          {(install.canPrompt || install.iosHint) && (
            <>
              <div className="menu-sep" role="separator" />
              <button
                type="button"
                role="menuitem"
                className="menu-item"
                onClick={() => {
                  if (install.canPrompt) {
                    close();
                    void promptInstall();
                  } else go("appearance"); // Safari: the steps are explained there
                }}
              >
                Install app
              </button>
            </>
          )}
          {site && (
            <>
              <div className="menu-sep" role="separator" />
              <a role="menuitem" className="menu-item" href={site.about} target="_blank" rel="noopener" onClick={close}>
                About Naykit
              </a>
              {site.support && (
                <a role="menuitem" className="menu-item" href={site.support} onClick={close}>
                  Contact support
                </a>
              )}
              <div className="menu-links">
                <a href={site.terms} target="_blank" rel="noopener" onClick={close}>
                  Terms
                </a>
                <a href={site.privacy} target="_blank" rel="noopener" onClick={close}>
                  Privacy
                </a>
              </div>
            </>
          )}
          <div className="menu-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            className="menu-item"
            onClick={() => {
              close();
              void logout();
            }}
          >
            Log out
          </button>
        </Popover>
      )}
    </>
  );
}
