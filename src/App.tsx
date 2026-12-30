import { Component, lazy, Suspense, useEffect, useState, type ComponentType, type ReactNode } from "react";
import { startLive } from "./live.ts";
import { useAuth } from "./auth.tsx";
import { useShell } from "./useMedia.ts";
import { AuthPage } from "./components/AuthPage.tsx";
import { NativeSignIn } from "./components/NativeSignIn.tsx";
import { nativeHost, onHostCommand } from "./host.ts";
// Reads a "Continue with Google" result from the address before the paths below drop it.
import "./googleResult.ts";
import { EmailLinkPage, emailLinkKind } from "./components/EmailLinkPage.tsx";
import { UnsubscribePage, isUnsubscribePage } from "./components/UnsubscribePage.tsx";
import { needsVerifyBanner, VerifyEmailBanner } from "./components/VerifyEmailBanner.tsx";
import { TermsGate } from "./components/TermsGate.tsx";
import { BoardView, LAST_BOARD_KEY, type BoardCommand, type OpenBoardRequest } from "./components/BoardView.tsx";
import { Segmented } from "./components/Segmented.tsx";
import { PomodoroChip } from "./components/PomodoroChip.tsx";
import { StatusProvider } from "./status.tsx";
import { Reminders } from "./components/Reminders.tsx";
import { Toasts } from "./components/Toasts.tsx";
import { AccountMenu } from "./components/AccountMenu.tsx";
import "./paidReturn.ts"; // reads ?paid=1 before the address bar is cleaned below
import { SECTIONS, sectionOfPath, type Section } from "./settingsSections.ts";
import { recall, remember } from "./remember.ts";
import { RoleBadge } from "./components/RoleBadge.tsx";
import { SideRail } from "./components/SideRail.tsx";
import { MobileDock, type View } from "./components/MobileDock.tsx";

/**
 * Loads a part of the app on first use instead of with the first page (Settings, the
 * time pages and the welcome tour were ~90 KB of the 400 KB bundle). After a deploy an
 * open tab may ask for a chunk name that no longer exists: reload once to get the new
 * version. The time of that reload is kept in sessionStorage: a second failure within
 * 30 s is not a stale tab but a broken chunk, so it shows an error instead of looping.
 */
function lazyPart<P extends object>(load: () => Promise<ComponentType<P>>) {
  return lazy(async () => {
    try {
      return { default: await load() };
    } catch (e) {
      let recent = true; // no storage: never risk a loop
      try {
        recent = Date.now() - Number(sessionStorage.getItem("chunk-reload") ?? 0) < 30_000;
        if (!recent) sessionStorage.setItem("chunk-reload", String(Date.now()));
      } catch {
        /* storage unavailable */
      }
      if (!recent) location.reload();
      throw e;
    }
  });
}

/** A lazy part that failed to load shows this instead of blanking the whole app. */
class PartBoundary extends Component<{ children: ReactNode; quiet?: boolean }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    if (this.props.quiet) return null; // an optional extra (the welcome tour): just skip it
    return (
      <div className="center-pad">
        <p>This part of the app could not be loaded.</p>
        <button type="button" onClick={() => location.reload()}>
          Reload
        </button>
      </div>
    );
  }
}

const Settings = lazyPart(() => import("./components/Settings.tsx").then((m) => m.Settings));
const TimeView = lazyPart(() => import("./components/TimeView.tsx").then((m) => m.TimeView));
const Welcome = lazyPart(() => import("./components/Welcome.tsx").then((m) => m.Welcome));

const pageLoading = (
  <div className="center-pad">
    <div className="spinner" />
  </div>
);

/**
 * /settings/<section> opens Settings there: the footer link of our emails (notifications),
 * where "Connect Google" comes back (account; its query is read by googleResult.ts first,
 * imported above), and what the phone app opens in the browser. The address bar goes back
 * to "/". Read once per page load.
 */
const openAtSection = (() => {
  const section = sectionOfPath(location.pathname);
  if (section) history.replaceState(null, "", "/");
  return section;
})();

/**
 * /time/report (the link in budget alert emails, worker/lib/budgetAlerts.ts) opens the
 * Report; the address bar goes back to "/". Read once per page load.
 */
const openAtReport = (() => {
  if (location.pathname.replace(/\/+$/, "") !== "/time/report") return false;
  history.replaceState(null, "", "/");
  return true;
})();

export function App() {
  const { user, loading, unreachable, retry, logout, notice, dismissNotice } = useAuth();
  const [view, setView] = useState<View>(
    () => (openAtSection ? "settings" : openAtReport ? "timesheet" : recall("view", ["board", "timesheet", "settings"])) ?? "board",
  );
  // Which Settings section is open; the account menu opens Settings at one of them.
  const [settingsSection, setSettingsSection] = useState<Section>(
    () => openAtSection ?? recall("section", SECTIONS.map((s) => s.id)) ?? "account",
  );
  // A reload comes back to the same screen (remember.ts).
  useEffect(() => remember("view", view), [view]);
  useEffect(() => remember("section", settingsSection), [settingsSection]);
  const openSettings = (section: Section) => {
    setSettingsSection(section);
    setView("settings");
  };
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

  const signedIn = Boolean(user);
  // A native app's shortcuts. Search and a new task belong to the board, which may have to
  // load first: it takes the command when it is ready.
  const [boardCommand, setBoardCommand] = useState<BoardCommand | null>(null);
  useEffect(() => {
    if (!signedIn) return;
    return onHostCommand((c) => {
      setBoardCommand(c === "search" || c === "new-task" ? c : null);
      setView(c === "time" ? "timesheet" : c === "settings" ? "settings" : "board");
    });
  }, [signedIn]);

  // Keep this tab in sync with changes made on other devices.
  useEffect(() => (signedIn ? startLive() : undefined), [signedIn]);

  useEffect(() => {
    if (!unreachable) return;
    const id = setInterval(retry, 15_000);
    window.addEventListener("online", retry);
    return () => {
      clearInterval(id);
      window.removeEventListener("online", retry);
    };
  }, [unreachable, retry]);

  // /reset#token and /verify#token from an email: their own page, signed in or not.
  const linkKind = emailLinkKind();
  if (linkKind) return <EmailLinkPage kind={linkKind} />;
  // /unsubscribe#token from a switchable email: no sign-in needed.
  if (isUnsubscribePage()) return <UnsubscribePage />;

  if (loading) {
    return (
      <div className="center-screen">
        <div className="spinner" />
      </div>
    );
  }

  if (unreachable) {
    return (
      <div className="center-screen">
        <div className="auth-card" role="status">
          <h1 className="auth-title">No connection to Naykit</h1>
          <p className="auth-sub">You are still signed in. Naykit tries again by itself.</p>
          <button type="button" className="btn primary block" onClick={retry}>
            Try now
          </button>
        </div>
      </div>
    );
  }

  const native = nativeHost();
  if (!user) return native ? <NativeSignIn host={native} /> : <AuthPage />;
  if (user.terms_pending) return <TermsGate version={user.terms_pending} />;

  return (
    <StatusProvider>
    <div className={shell === "rail" ? "app shell-rail" : "app"}>
      {shell === "rail" ? (
        <SideRail view={view} onView={setView} onOpenBoard={openBoard} onOpenSettings={openSettings} />
      ) : isPhone ? (
        <header className="topbar topbar-phone">
          <button type="button" className="brand brand-btn" onClick={() => setView("board")} title="Board">
            <img className="brand-logo" src="/icons/raccoon-head.svg" alt="" width="26" height="26" />
            <span className="sr-only">Naykit: go to the board</span>
          </button>
          <div className="topbar-right">
            <AccountMenu onOpenSettings={openSettings} />
          </div>
        </header>
      ) : (
        <>
          <header className="topbar">
            <button type="button" className="brand brand-btn" onClick={() => setView("board")} title="Board">
              <img className="brand-logo" src="/icons/raccoon-head.svg" alt="" width="26" height="26" /> Naykit
            </button>
            <Segmented
              kind="nav"
              label="Main"
              value={view === "board" || view === "timesheet" ? view : null}
              options={[
                { id: "board", label: "Board" },
                { id: "timesheet", label: "Time" },
              ]}
              onChange={setView}
            />
            <PomodoroChip />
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

      {needsVerifyBanner(user) && <VerifyEmailBanner user={user} />}

      <main className="main">
        {view === "board" && <BoardView openBoard={boardRequest} command={boardCommand} onCommandTaken={() => setBoardCommand(null)} />}
        <PartBoundary key={view}>
          <Suspense fallback={pageLoading}>
            {view === "timesheet" && <TimeView report={openAtReport} />}
            {view === "settings" && <Settings section={settingsSection} onSection={setSettingsSection} />}
          </Suspense>
        </PartBoundary>
      </main>

      {isPhone && <MobileDock view={view} onView={setView} onOpenBoard={openBoard} />}
      {user.onboarding_pending && (
        <PartBoundary quiet>
          <Suspense fallback={null}>
            <Welcome />
          </Suspense>
        </PartBoundary>
      )}
    </div>
      <Reminders />
      <Toasts />
    </StatusProvider>
  );
}
