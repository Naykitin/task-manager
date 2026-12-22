import { useEffect, useRef } from "react";
import { nativeHost, type LiveSocket } from "./host.ts";

// Live sync: one WebSocket per tab to /api/live. The server only says what kind of
// thing changed ("changed:board,time", never ids or data; worker/lib/liveKinds.ts);
// subscribers of those kinds then refetch normally.

/** Identifies this tab so the server does not echo our own changes back. */
export const clientId = crypto.randomUUID();

type Listener = () => void;

/** What changed: the board view, time figures, or the account (people, settings). */
export type LiveKind = "board" | "time" | "account";
const ALL: readonly LiveKind[] = ["board", "time", "account"];

/** "changed" (no kinds: an older server) means everything. Unknown kinds are ignored. */
function parseKinds(message: string): LiveKind[] | null {
  if (message === "changed") return [...ALL];
  if (!message.startsWith("changed:")) return null;
  return message
    .slice("changed:".length)
    .split(",")
    .filter((k): k is LiveKind => (ALL as readonly string[]).includes(k));
}

/** How long a "ping" may wait for its "pong" before the socket counts as dead. */
const PONG_WAIT_MS = 10_000;
interface Subscriber {
  fn: Listener;
  kinds: readonly LiveKind[];
}
const listeners = new Set<Subscriber>();

function emit(kinds: Iterable<LiveKind> = ALL) {
  const changed = new Set(kinds);
  for (const sub of listeners) {
    if (!sub.kinds.some((k) => changed.has(k))) continue;
    try {
      sub.fn();
    } catch {
      // a broken subscriber must not stop the others
    }
  }
}

/** Tell this tab's own subscribers that data changed here (the server only echoes to other tabs). */
export function notifyLocal(kinds: readonly LiveKind[] = ALL): void {
  emit(kinds);
}

/** Calls `fn` when one of `kinds` changed elsewhere (default: any), or after a reconnect. */
export function subscribeLive(fn: Listener, kinds: readonly LiveKind[] = ALL): () => void {
  const sub = { fn, kinds };
  listeners.add(sub);
  return () => listeners.delete(sub);
}

/** Re-runs `fn` whenever another device changed one of `kinds` (or we reconnected). */
export function useLive(fn: Listener, kinds: readonly LiveKind[] = ALL) {
  const ref = useRef(fn);
  ref.current = fn;
  const key = kinds.join(",");
  useEffect(() => subscribeLive(() => ref.current(), key.split(",") as LiveKind[]), [key]);
}

/** Opens and maintains the connection. Returns a stop function. */
export function startLive(): () => void {
  let ws: LiveSocket | null = null;
  let stopped = false;
  let retry = 0;
  let everConnected = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  /** Checks the current socket is really alive (ping → pong), else reconnects. */
  let probe: () => void = () => {};
  let debounce: ReturnType<typeof setTimeout> | undefined;
  /** When the tab was last hidden (0: not hidden since load). */
  let hiddenAt = 0;

  // Kinds that changed since the last emit; a burst of messages becomes one refetch per view.
  const pending = new Set<LiveKind>();
  const scheduleEmit = (kinds: Iterable<LiveKind> = ALL) => {
    for (const k of kinds) pending.add(k);
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      const now = [...pending];
      pending.clear();
      if (!stopped) emit(now);
    }, 250);
  };

  function connect() {
    if (stopped || (ws && ws.readyState <= WebSocket.OPEN)) return;
    clearTimeout(reconnectTimer);
    const path = `/api/live?cid=${clientId}`;
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    const socket: LiveSocket = nativeHost()?.openLive(path) ?? new WebSocket(`${scheme}://${location.host}${path}`);
    ws = socket;

    // Timers of this socket only (an old socket closing late must not clear the new one's).
    let pingTimer: ReturnType<typeof setInterval> | undefined;
    let pongWait: ReturnType<typeof setTimeout> | undefined;
    // The server answers "ping" with "pong" without waking up (hub.ts). A socket can look
    // OPEN after the network dropped it (phone screen locked, NAT timeout, laptop sleep):
    // no pong within PONG_WAIT_MS means it is dead, so replace it; the new socket's
    // onopen refetches what was missed.
    const check = () => {
      if (socket.readyState !== WebSocket.OPEN) return;
      socket.send("ping");
      clearTimeout(pongWait);
      pongWait = setTimeout(() => {
        if (ws === socket) ws = null;
        socket.close();
        connect();
      }, PONG_WAIT_MS);
    };

    socket.onopen = () => {
      retry = 0;
      // Anything that changed while we were disconnected is unknown: refetch.
      if (everConnected) scheduleEmit();
      everConnected = true;
      probe = check;
      pingTimer = setInterval(check, 30_000);
    };
    socket.onmessage = (e) => {
      if (e.data === "pong") clearTimeout(pongWait);
      else if (typeof e.data === "string") {
        const kinds = parseKinds(e.data);
        if (kinds && kinds.length > 0) scheduleEmit(kinds);
      }
    };
    socket.onclose = () => {
      clearInterval(pingTimer);
      clearTimeout(pongWait);
      if (ws !== socket) return; // already replaced (dead socket closing late)
      ws = null;
      if (stopped) return;
      // Jitter: after a deploy every tab loses its socket at once; spread the reconnects
      // (and the refetch each one triggers) instead of all arriving together.
      const delay = Math.min(30_000, 1000 * 2 ** retry++) * (0.5 + Math.random());
      reconnectTimer = setTimeout(connect, delay);
    };
    socket.onerror = () => socket.close();
  }

  // Phones suspend background tabs: catch up as soon as we are visible again. A socket
  // that stayed open delivered every change meanwhile, so a quick tab switch refetches
  // nothing; after a few seconds away we first check the socket is alive (a dead one is
  // replaced and the new one refetches); after a long absence we refetch anyway, in
  // case a suspended tab missed messages.
  const onVisible = () => {
    if (document.visibilityState !== "visible") {
      hiddenAt = Date.now();
      return;
    }
    const away = hiddenAt ? Date.now() - hiddenAt : 0;
    if (ws?.readyState === WebSocket.OPEN) {
      if (away > 5_000) probe();
      if (away > 60_000) scheduleEmit();
    } else {
      connect();
    }
  };
  const onOnline = () => {
    connect();
    scheduleEmit();
  };
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("online", onOnline);
  connect();

  return () => {
    stopped = true;
    clearTimeout(reconnectTimer);
    clearTimeout(debounce);
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("online", onOnline);
    ws?.close();
  };
}
