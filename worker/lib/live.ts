import type { Env } from "../env.ts";

// Live-sync calls for code that also runs outside the Worker (the operator CLI imports
// routes/members.ts under plain Node): no runtime import of "cloudflare:workers" here,
// unlike worker/hub.ts, which defines the Durable Object itself.

/**
 * The live-sync room of an account. Created in the EU jurisdiction, like the
 * database: the object only relays "refetch" signals and stores nothing, but it
 * runs (and handles the sockets) inside the EU too. Rooms made before this
 * lived outside a jurisdiction; they held no data and are simply not used again.
 */
export function accountHub(hub: NonNullable<Env["USER_HUB"]>, accountId: string) {
  try {
    return hub.jurisdiction("eu").getByName(accountId);
  } catch (e) {
    // Local workerd (vite dev/preview, tests) has no jurisdictions and says so; Cloudflare
    // does. Any other error is real and must not quietly move the room out of the EU.
    if (e instanceof Error && /not implemented in workerd/i.test(e.message)) return hub.getByName(accountId);
    throw e;
  }
}

/** Ends one login's live sockets in its account's room; never fails the caller. */
export async function closeActorSockets(env: Env, accountId: string, actorId: string, announce = false): Promise<void> {
  if (!env.USER_HUB) return;
  await accountHub(env.USER_HUB, accountId)
    .closeActor(actorId, announce)
    .catch((e: unknown) => console.error("live close failed:", e));
}
