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
}

let host: NativeHost | null = null;

/** Called once by a native app's entry, before the client starts. */
export function setNativeHost(h: NativeHost): void {
  host = h;
}

export function nativeHost(): NativeHost | null {
  return host;
}

/** The server's origin: the page's own on the site. */
export function serverOrigin(): string {
  return host?.server ?? window.location.origin;
}
