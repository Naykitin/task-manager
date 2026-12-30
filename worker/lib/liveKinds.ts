// Which parts of the app a successful write changes, for live sync. The socket message is
// "changed:<kinds>" (still no ids or data); each open view refetches only for its kinds,
// instead of every tab refetching everything on every write (the performance audit counted
// ~8 requests and ~20k D1 rows per tab per write on a big board).
//
//   board   - boards, columns, tasks, steps, links: the board view
//   time    - timers, time entries, Pomodoro: timer chip, timesheet, reports, budgets
//   account - members, profile, clients, settings: people lists, the signed-in user
//
// A write only its own login can see (API keys, connected apps, sessions, password,
// terms) changes nothing on the account's other devices: no message at all.

export type LiveKind = "board" | "time" | "account";

const ALL: LiveKind[] = ["board", "time", "account"];

/** The kinds a successful /api write changes; [] means: tell nobody. */
export function liveKinds(method: string, [a, b, c]: (string | undefined)[]): LiveKind[] {
  switch (a) {
    case "api-keys":
    case "oauth":
    case "mcp":
    case "billing": // the webhook tells the devices itself (routes/billing.ts)
      return [];
    case "account":
      // This login's own credentials and sessions: its sockets are closed anyway
      // (closeActorSockets), so its tabs reconnect and refetch everything.
      if (b === "sessions" || b === "sign-out-everywhere" || b === "password") return [];
      // Accepting the Terms: the same login's other tabs leave the Terms screen.
      if (b === "terms" || b === "onboarding") return ["account"];
      // Members (a role or scope change stops timers, a removal hands time and Pomodoros
      // to the owner and unassigns cards), the profile (names on cards, timers, the
      // timesheet) and account deletion: rare writes that touch every view.
      return ALL;
    case "settings":
      // Voice, Pomodoro, money and activity visibility change what the views show.
      return ALL;
    case "clients":
      // A client's public link: only the owner's link dialog shows it.
      if (c === "link") return ["account"];
      // Names on boards, rates and currencies in the timesheet.
      return ALL;
    case "timer":
    case "pomodoro":
    case "time-entries":
      // A board shows the running card and time totals.
      return ["time", "board"];
    case "tasks":
      if (c === "timer" || c === "time-entries") return ["time", "board"];
      // A move to another board can move its hours to another board's budget.
      if (c === "move") return ["board", "time"];
      // Deleting a task deletes its time.
      return method === "DELETE" ? ["board", "time"] : ["board"];
    case "boards":
      // A board's client, budget or deletion changes time figures and budgets.
      return method === "POST" ? ["board"] : ["board", "time"];
    case "columns":
      return method === "DELETE" ? ["board", "time"] : ["board"];
    default:
      return ["board"]; // checklist, links, voice notes and anything new
  }
}
