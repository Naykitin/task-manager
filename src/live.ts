import { useEffect, useRef } from "react";

// Live sync: one WebSocket per tab to /api/live. The server only says
// "something changed" (never with data); subscribers then refetch normally.

/** Identifies this tab so the server does not echo our own changes back. */
export const clientId = crypto.randomUUID();

type Listener = () => void;

/** How long a "ping" may wait for its "pong" before the socket counts as dead. */
const PONG_WAIT_MS = 10_000;
const listeners = new Set<Listener>();

function emit() {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // a broken subscriber must not stop the others
    }
  }
}

/** Tell this tab's own subscribers that data changed here (the server only echoes to other tabs). */
export const notifyLocal = emit;

export function subscribeLive(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Re-runs `fn` whenever another device changed something (or we reconnected). */
export function useLive(fn: Listener) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => subscribeLive(() => ref.current()), []);
}

/** Opens and maintains the connection. Returns a stop function. */
export function startLive(): () => void {
  let ws: WebSocket | null = null;
  let stopped = false;
  let retry = 0;
  let everConnected = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  /** Checks the current socket is really alive (ping → pong), else reconnects. */
  let probe: () => void = () => {};
  let debounce: ReturnType<typeof setTimeout> | undefined;
  /** When the tab was last hidden (0: not hidden since load). */
  let hiddenAt = 0;

  const scheduleEmit = () => {
    clearTimeout(debounce);
    debounce = setTimeout(emit, 250);
  };

  function connect() {
    if (stopped || (ws && ws.readyState <= WebSocket.OPEN)) return;
    clearTimeout(reconnectTimer);
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    const socket = new WebSocket(`${scheme}://${location.host}/api/live?cid=${clientId}`);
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
      else if (e.data === "changed") scheduleEmit();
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
