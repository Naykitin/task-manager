import { useEffect, useId, useRef, useState } from "react";
import type { Board } from "../../shared/types.ts";
import { useShell } from "../useMedia.ts";
import { BottomSheet } from "./BottomSheet.tsx";
import { IconChevron, IconLock } from "./Icons.tsx";
import { Popover } from "./Popover.tsx";

export interface BoardGroup {
  key: string;
  label: string;
  boards: Board[];
}

interface Props {
  groups: BoardGroup[];
  current: Board | undefined;
  onSelect: (boardId: string) => void;
}

/** "My Board ▾": opens the board list (bottom sheet on phones, popover elsewhere). */
export function BoardSwitcher({ groups, current, onSelect }: Props) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const listId = useId();
  // A bottom sheet would cover most of a low screen: the rail uses the popover.
  const isPhone = useShell() === "phone";
  const close = () => setOpen(false);
  // Sheet and popover are different surfaces: when the layout flips between
  // them, close the list cleanly (the sheet returns focus to the button).
  const wasPhone = useRef(isPhone);
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => {
    if (wasPhone.current === isPhone) return;
    wasPhone.current = isPhone;
    if (!openRef.current) return;
    ref.current?.focus();
    setOpen(false);
  }, [isPhone]);

  const list = (
    <>
      {groups.map((g) => (
        <div key={g.key} role="group" aria-label={g.label} className="board-group">
          <div className="board-group-label">{g.label}</div>
          {g.boards.map((b) => (
            <button
              key={b.id}
              type="button"
              role="menuitemradio"
              aria-checked={b.id === current?.id}
              aria-current={b.id === current?.id ? "true" : undefined}
              className={b.id === current?.id ? "menu-item board-option current" : "menu-item board-option"}
              onClick={() => {
                close();
                if (b.id !== current?.id) onSelect(b.id);
              }}
            >
              <span className="ellipsis" title={b.name}>{b.name}</span>
              {b.private === 1 && (
                <span className="board-lock" title="Private: only you see it">
                  <IconLock />
                  <span className="sr-only">Private</span>
                </span>
              )}
            </button>
          ))}
        </div>
      ))}
    </>
  );

  return (
    <>
      <button
        ref={ref}
        type="button"
        className="board-title-btn"
        aria-haspopup={isPhone ? "dialog" : "menu"}
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={current ? `Board: ${current.name}. Switch board` : "Boards"}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="ellipsis">{current?.name ?? "No board"}</span>
        <IconChevron />
      </button>
      {open &&
        (isPhone ? (
          <BottomSheet title="Boards" onClose={close} returnFocusRef={ref}>
            <div id={listId}>{list}</div>
          </BottomSheet>
        ) : (
          <Popover anchorRef={ref} onClose={close} align="start" id={listId} label="Boards" className="board-popover">
            {list}
          </Popover>
        ))}
    </>
  );
}
