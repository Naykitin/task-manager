import { useEffect, useState } from "react";
import { startLive } from "./live.ts";
import { useAuth } from "./auth.tsx";
import { useShell } from "./useMedia.ts";
import { AuthPage } from "./components/AuthPage.tsx";
import { TermsGate } from "./components/TermsGate.tsx";
import { Welcome } from "./components/Welcome.tsx";
import { BoardView, LAST_BOARD_KEY, type OpenBoardRequest } from "./components/BoardView.tsx";
import { Timesheet } from "./components/Timesheet.tsx";
import { PomodoroBar } from "./components/PomodoroBar.tsx";
import { Settings } from "./components/Settings.tsx";
import { StatusProvider } from "./status.tsx";
import { AccountMenu } from "./components/AccountMenu.tsx";
import { RoleBadge } from "./components/RoleBadge.tsx";
import { SideRail } from "./components/SideRail.tsx";
import { MobileDock, type View } from "./components/MobileDock.tsx";

export function App() {
  const { user, loading, logout, notice, dismissNotice } = useAuth();
  const [view, setView] = useState<View>("board");
  const shell = useShell();
  const isPhone = shell === "phone";

  // "Show this board" request from the phone timer pill. A mounted Board tab
  // switches boards on it; otherwise the tab mounts and reads LAST_BOARD_KEY.
  const [boardRequest, setBoardRequest] = useState<OpenBoardRequest | null>(null);
  const openBoard = (id: string) => {
    try {
      localStorage.setItem(LAST_BOARD_KEY, id);
    } catch {
      /* storage unavailable: the request below still switches a mounted board */
    }
    setBoardRequest((r) => ({ id, seq: (r?.seq ?? 0) + 1 }));
    setView("board");
  };

  // Keep this tab in sync with changes made on other devices.
  const signedIn = Boolean(user);
  useEffect(() => (signedIn ? startLive() : undefined), [signedIn]);

  if (loading) {
    return (
      <div className="center-screen">
        <div className="spinner" />
      </div>
    );
  }

  if (!user) return <AuthPage />;
  if (user.terms_pending) return <TermsGate version={user.terms_pending} />;

  return (
    <StatusProvider>
    <div className={shell === "rail" ? "app shell-rail" : "app"}>
      {shell === "rail" ? (
        <SideRail view={view} onView={setView} onOpenBoard={openBoard} />
      ) : isPhone ? (
        <header className="topbar topbar-phone">
          <div className="brand">
            <span className="brand-mark" aria-hidden="true">
              ◆
            </span>
            <span className="sr-only">NayFlow</span>
          </div>
          <div className="topbar-right">
            <AccountMenu />
          </div>
        </header>
      ) : (
        <>
          <header className="topbar">
            <div className="brand">
              <span className="brand-mark">◆</span> NayFlow
              <span className="brand-by">by Naykitin</span>
            </div>
            <nav className="tabs" aria-label="Main">
              <button
                className={view === "board" ? "tab active" : "tab"}
                aria-current={view === "board" ? "page" : undefined}
                onClick={() => setView("board")}
              >
                Board
              </button>
              <button
                className={view === "timesheet" ? "tab active" : "tab"}
                aria-current={view === "timesheet" ? "page" : undefined}
                onClick={() => setView("timesheet")}
              >
                Timesheet
              </button>
            </nav>
            <div className="topbar-right">
              <button
                className={view === "settings" ? "icon-btn gear active" : "icon-btn gear"}
                title="Settings"
                aria-label="Settings"
                aria-current={view === "settings" ? "page" : undefined}
                onClick={() => setView("settings")}
              >
                {"⚙"}
              </button>
              <span className="user-email">{user.email}</span>
              <RoleBadge user={user} />
              <button className="btn ghost" onClick={() => logout()}>
                Log out
              </button>
            </div>
          </header>

          <PomodoroBar />
        </>
      )}

      {notice && (
        <div className="banner-notice" role="status">
          <span>{notice}</span>
          <button type="button" className="icon-btn" aria-label="Dismiss" onClick={dismissNotice}>
            ✕
          </button>
        </div>
      )}

      <main className="main">
        {view === "board" && <BoardView openBoard={boardRequest} />}
        {view === "timesheet" && <Timesheet />}
        {view === "settings" && <Settings />}
      </main>

      {isPhone && <MobileDock view={view} onView={setView} onOpenBoard={openBoard} />}
      {user.onboarding_pending && <Welcome />}
    </div>
    </StatusProvider>
  );
}
