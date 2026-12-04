import { createContext, useContext, type ReactNode } from "react";
import type { Person } from "../shared/types.ts";

/**
 * The people of the account on the current board (BoardView loads them when
 * team features are on), plus the "My tasks" focus. Cards read it for the
 * assignee's initials and the "Assign to me" item.
 */
export interface PeopleValue {
  /** Empty while team features are off: cards then show no assignee at all. */
  people: Person[];
  byId: Map<string, Person>;
  meId: string | null;
  /** "My tasks": other tasks are faded (not hidden, so drag and drop keeps its places). */
  onlyMine: boolean;
  /** Sets or clears a task's assignee and reloads the board. */
  assign: (taskId: string, personId: string | null) => Promise<void>;
}

const EMPTY: PeopleValue = { people: [], byId: new Map(), meId: null, onlyMine: false, assign: async () => {} };
const PeopleContext = createContext<PeopleValue>(EMPTY);

export function PeopleProvider({ value, children }: { value: PeopleValue; children: ReactNode }) {
  return <PeopleContext.Provider value={value}>{children}</PeopleContext.Provider>;
}

export function usePeople(): PeopleValue {
  return useContext(PeopleContext);
}

/** Two letters from an email: "anna.k@x" -> "AK", "bob@x" -> "BO". */
export function initials(email: string): string {
  const name = email.split("@")[0] ?? email;
  const parts = name.split(/[._\-+]+/).filter(Boolean);
  const s = parts.length >= 2 ? parts[0][0] + parts[1][0] : name.slice(0, 2);
  return s.toUpperCase();
}

/** A stable hue per person, so the same colleague always has the same colour. */
function hue(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) % 360;
  return h;
}

const HUES = ["a", "b", "c", "d", "e", "f"] as const;

/** Round initials with the email as tooltip and accessible name. */
export function Avatar({ person, size = "sm" }: { person: Person; size?: "sm" | "md" }) {
  const tone = HUES[hue(person.id) % HUES.length];
  return (
    <span className={`avatar avatar-${size} avatar-${tone}`} title={person.email} aria-label={`Assigned to ${person.email}`} role="img">
      {initials(person.email)}
    </span>
  );
}
