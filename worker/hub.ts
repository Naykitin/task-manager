import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env.ts";
import type { LiveKind } from "./lib/liveKinds.ts";
import { accountHub } from "./lib/live.ts";

/**
 * One UserHub per user (addressed by user id). Every open tab/device keeps a
 * WebSocket to it; after any successful change the Worker calls `notify()` and
 * the hub tells the OTHER connected clients to refetch. No data travels over
 * the socket, so authorization stays with the normal API.
 *
 * Uses the WebSocket Hibernation API: idle sockets cost nothing and the object
 * is evicted from memory between messages.
 */
export class UserHub extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Client keep-alive "ping" is answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected a WebSocket upgrade", { status: 426 });
    }
    const clientId = (new URL(request.url).searchParams.get("cid") ?? "").slice(0, 64);
    // Set by the Worker after authentication (never by the browser: the Worker builds
    // this request), so closeActor() can end one login's sockets.
    const actorId = request.headers.get("x-actor-id") ?? "";
    const { 0: client, 1: server } = new WebSocketPair();
    // The client id is stored as a tag so notify() can skip the sender.
    // Client ids are chosen by the browser: a prefix keeps them apart from actor tags.
    const tags = [...(clientId ? [`cid:${clientId}`] : []), ...(actorId ? [`actor:${actorId}`] : [])];
    this.ctx.acceptWebSocket(server, tags);
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * Tell every connected client except `sourceClientId` that data changed, and which kinds
   * (lib/liveKinds.ts). The message is "changed:board,time": no ids, no data.
   */
  async notify(sourceClientId?: string, kinds: readonly string[] = ["board", "time", "account"]): Promise<void> {
    // Everything changed: the bare word, which tabs still running an older app version
    // understand too.
    const message = kinds.length >= 3 ? "changed" : `changed:${kinds.join(",")}`;
    for (const ws of this.ctx.getWebSockets()) {
      if (sourceClientId && this.ctx.getTags(ws).includes(`cid:${sourceClientId}`)) continue;
      try {
        ws.send(message);
      } catch {
        // Socket already closing; the runtime cleans it up.
      }
    }
  }

  /**
   * Closes every socket of one login: its access just changed (removed, demoted,
   * narrowed, password changed). The app reconnects and the Worker checks it again.
   * [announce]: also say "changed" first, because the close itself may reach the app some
   * seconds later (seen locally: 11). Only when somebody else changed the access: a tab that
   * changes its own password would ask before its new cookie arrives, and look signed out.
   */
  async closeActor(actorId: string, announce = false): Promise<void> {
    for (const ws of this.ctx.getWebSockets(`actor:${actorId}`)) {
      if (announce) {
        try {
          ws.send("changed");
        } catch {
          // closing already; the close below still counts
        }
      }
      try {
        ws.close(4001, "Access changed");
      } catch {
        // already closing
      }
    }
  }

  webSocketMessage(): void {
    // Clients never send anything meaningful (pings are auto-answered).
  }

  webSocketClose(ws: WebSocket, code: number): void {
    try {
      ws.close(code === 1005 ? 1000 : code);
    } catch {
      // already closed
    }
  }
}

/** Fire-and-forget change notification; never fails the request that caused it. */
export function notifyUser(
  env: Env,
  ctx: ExecutionContext | undefined,
  userId: string,
  sourceClientId?: string | null,
  kinds: readonly LiveKind[] = ["board", "time", "account"],
): void {
  if (!env.USER_HUB || kinds.length === 0) return;
  const p = accountHub(env.USER_HUB, userId)
    .notify(sourceClientId ?? undefined, kinds)
    .catch((e) => console.error("live notify failed:", e));
  ctx?.waitUntil(p);
}
