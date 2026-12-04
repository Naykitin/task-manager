import type { Env } from "../env.ts";

// Live-sync calls for code that also runs outside the Worker (the operator CLI imports
// routes/members.ts under plain Node): no runtime import of "cloudflare:workers" here,
// unlike worker/hub.ts, which defines the Durable Object itself.

/** Ends one login's live sockets in its account's room; never fails the caller. */
export async function closeActorSockets(env: Env, accountId: string, actorId: string): Promise<void> {
  if (!env.USER_HUB) return;
  await env.USER_HUB.getByName(accountId)
    .closeActor(actorId)
    .catch((e: unknown) => console.error("live close failed:", e));
}
