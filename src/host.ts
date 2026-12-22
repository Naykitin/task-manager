// Where the client runs. On the site there is no host: fetch, WebSocket and the session
// cookie are used as they are. A native app (Naykit for Windows) bundles this same client
// and registers a host before main.tsx loads: requests, the live socket and sign-in then go
// through its native code, which holds the token (the page never sees it).

export interface NativeRequest {
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

/** The part of WebSocket that live.ts uses. */
export type LiveSocket = Pick<
  WebSocket,
  "readyState" | "send" | "close" | "onopen" | "onmessage" | "onclose" | "onerror"
>;

/** Settings of the app itself, kept on the computer. */
export interface NativePrefs {
  autostart: boolean;
  close_to_tray: boolean;
  /** System-wide keyboard shortcuts. */
  shortcuts: boolean;
  /** Set when a shortcut is taken by another program. */
  shortcut_problem: string | null;
}

/** What a host may ask the client to show, e.g. for its keyboard shortcuts. */
export type HostCommand = "board" | "time" | "settings" | "search" | "new-task";

export interface NativeHost {
  /** Shown to the person, e.g. "Naykit for Windows". */
  name: string;
  /** The server's origin, e.g. https://app.naykit.com (addresses people copy). */
  server: string;
  /** A request to a path of the server; answers 401 while nobody is signed in. */
  request(path: string, init: NativeRequest): Promise<Response>;
  openLive(path: string): LiveSocket;
  /** Signs in through the system browser; resolves once signed in. */
  signIn(): Promise<void>;
  signOut(): Promise<void>;
  /** Opens a path of the server in the system browser. */
  openBrowser(path: string): void;
  /** A system notification; the host decides whether the window is already in view. */
  notify(title: string, body: string): void;
  getPrefs(): Promise<NativePrefs>;
  setPrefs(patch: Partial<NativePrefs>): Promise<NativePrefs>;
  /** Keyboard shortcuts of the app, listed in its settings. */
  shortcuts?: { keys: string; does: string }[];
}

let host: NativeHost | null = null;

/** Called once by a native app's entry, before the client starts. */
export function setNativeHost(h: NativeHost): void {
  host = h;
}

export function nativeHost(): NativeHost | null {
  return host;
}

const commands = new Set<(c: HostCommand) => void>();

/** Called by the host; ignored while nobody is signed in or a dialog is open. */
export function sendHostCommand(command: HostCommand): void {
  if (document.querySelector('[role="dialog"]')) return;
  for (const fn of commands) fn(command);
}

export function onHostCommand(fn: (c: HostCommand) => void): () => void {
  commands.add(fn);
  return () => void commands.delete(fn);
}

/** The server's origin: the page's own on the site. */
export function serverOrigin(): string {
  return host?.server ?? window.location.origin;
}
