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
      return [];
    case "account":
      // Only this login's own credentials, sessions or consent.
      if (b === "sessions" || b === "sign-out-everywhere" || b === "password" || b === "terms") return [];
      return ["account"]; // members, profile, onboarding, account deletion
    case "settings":
      // Voice, Pomodoro, money and activity visibility change what the views show.
      return ALL;
    case "clients":
      // Names on boards, rates and currencies in the timesheet.
      return ALL;
    case "timer":
    case "pomodoro":
    case "time-entries":
      // A board shows the running card and time totals.
      return ["time", "board"];
    case "tasks":
      if (c === "timer" || c === "time-entries") return ["time", "board"];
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
