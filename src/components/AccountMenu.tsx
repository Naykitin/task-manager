import { useId, useRef, useState } from "react";
import { useAuth } from "../auth.tsx";
import { Popover } from "./Popover.tsx";

/** Phone account button: a circle with the email's first letter, details in a popover. */
export function AccountMenu({ side = false }: { side?: boolean }) {
  const { user, logout } = useAuth();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  if (!user) return null;
  const close = () => setOpen(false);
  const initial = (user.email.trim()[0] ?? "?").toUpperCase();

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
        {initial}
      </button>
      {open && (
        <Popover anchorRef={ref} onClose={close} side={side} id={menuId} label="Account" className="account-menu">
          <div className="menu-note account-note">
            <span className="account-email">{user.email}</span>
            {user.role === "member" && (
              <span className="member-badge" title={`Member of ${user.account_email}'s account`}>
                member
              </span>
            )}
          </div>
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
