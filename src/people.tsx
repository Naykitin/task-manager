import { createContext, useContext, type ReactNode } from "react";
import type { Person } from "../shared/types.ts";
import { AVATARS, isAvatarKey, isAvatarTone } from "../shared/avatars.ts";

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

/** How a person is named in the UI: their display name, else their email. */
export function personLabel(p: Pick<Person, "name" | "email">): string {
  return p.name || p.email;
}

/** Two letters: from the name ("Anna Kim" -> "AK"), else the email ("anna.k@x" -> "AK"). */
export function initials(email: string, name?: string | null): string {
  const src = name?.trim() || email.split("@")[0] || email;
  const parts = src.split(name?.trim() ? /\s+/ : /[._\-+]+/).filter(Boolean);
  const s = parts.length >= 2 ? [...parts[0]][0] + [...parts[1]][0] : [...src].slice(0, 2).join("");
  return s.toUpperCase();
}

/** A stable hue per person, so the same colleague always has the same colour. */
function hue(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) % 360;
  return h;
}

const HUES = ["a", "b", "c", "d", "e", "f"] as const;

/** The person's chosen emoji or their initials, in their colour; the name as tooltip. */
export function Avatar({
  person,
  size = "sm",
  label,
}: {
  person: Pick<Person, "id" | "email" | "name" | "avatar" | "avatar_tone">;
  size?: "sm" | "md" | "lg";
  /** Accessible name; defaults to the person's name. */
  label?: string;
}) {
  const tone = isAvatarTone(person.avatar_tone) ? person.avatar_tone : HUES[hue(person.id) % HUES.length];
  const emoji = isAvatarKey(person.avatar) ? AVATARS[person.avatar] : null;
  const name = personLabel(person);
  return (
    <span
      className={`avatar avatar-${size} avatar-${tone}${emoji ? " avatar-emoji" : ""}`}
      title={person.name ? `${person.name} (${person.email})` : person.email}
      aria-label={label ?? name}
      role="img"
    >
      {emoji ?? initials(person.email, person.name)}
    </span>
  );
}
