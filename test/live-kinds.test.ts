// Live sync tells other devices what kind of thing changed (worker/lib/liveKinds.ts), so a
// view refetches only for its kinds; writes only the own login can see tell nobody.
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { liveKinds } from "../worker/lib/liveKinds.ts";
import { BASE, addMember, ok, seedAccount, type Session } from "./helpers.ts";

/** Opens a live socket as `who` and collects messages while `action` runs. */
async function messagesDuring(who: Session, action: () => Promise<unknown>): Promise<string[]> {
  const res = await exports.default.fetch(
    new Request(`${BASE}/api/live?cid=watcher`, { headers: { Upgrade: "websocket", Origin: BASE, cookie: who.cookie } }),
  );
  const ws = res.webSocket!;
  ws.accept();
  const got: string[] = [];
  ws.addEventListener("message", (e) => got.push(String(e.data)));
  await action();
  await new Promise((r) => setTimeout(r, 400));
  ws.close();
  return got;
}

describe("live sync kinds", () => {
  it("each write tells the other devices what changed", async () => {
    const A = await seedAccount("live-kinds");
    const member = await addMember(A.owner, "live-kinds-member@example.test", "member");
    const cases: [string, () => Promise<unknown>, string][] = [
      ["task edit", () => ok(`/api/tasks/${A.taskId}`, { method: "PATCH", as: A.owner, body: { title: "Edited" } }), "changed:board"],
      ["timer start", () => ok(`/api/tasks/${A.taskId}/timer/start`, { method: "POST", as: A.owner }), "changed:time,board"],
      // Everything: the bare word, which older app versions understand too.
      ["settings", () => ok("/api/settings", { method: "PATCH", as: A.owner, body: { members_see_activity: true } }), "changed"],
    ];
    for (const [label, action, expected] of cases) {
      expect(await messagesDuring(member, action), label).toEqual([expected]);
    }
  });

  it("writes only the own login sees tell nobody", async () => {
    const A = await seedAccount("live-kinds-quiet");
    const member = await addMember(A.owner, "live-kinds-quiet-member@example.test", "member");
    const got = await messagesDuring(member, () =>
      ok("/api/api-keys", { method: "POST", as: A.owner, body: { name: "Quiet key", scopes: ["read"] } }),
    );
    expect(got).toEqual([]);
  });

  it("maps routes to kinds", () => {
    expect(liveKinds("PATCH", ["tasks", "x"])).toEqual(["board"]);
    expect(liveKinds("DELETE", ["tasks", "x"])).toEqual(["board", "time"]);
    expect(liveKinds("POST", ["tasks", "x", "time-entries"])).toEqual(["time", "board"]);
    expect(liveKinds("POST", ["account", "password"])).toEqual([]);
    expect(liveKinds("DELETE", ["account", "members", "x"])).toEqual(["board", "time", "account"]);
    expect(liveKinds("PATCH", ["account", "members", "x"])).toEqual(["board", "time", "account"]);
    expect(liveKinds("POST", ["account", "terms"])).toEqual(["account"]);
    expect(liveKinds("PATCH", ["tasks", "x", "move"])).toEqual(["board", "time"]);
    expect(liveKinds("PATCH", ["boards", "x"])).toEqual(["board", "time"]);
    expect(liveKinds("POST", ["checklist", "x"])).toEqual(["board"]);
  });
});
