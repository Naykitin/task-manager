import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  KeyboardSensor,
  MeasuringStrategy,
  MeasuringFrequency,
  type MeasuringConfiguration,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  horizontalListSortingStrategy,
  sortableKeyboardCoordinates,
} from "@dnd-kit/sortable";
import type { Board, Client, ColumnWithTasks, Task } from "../../shared/types.ts";
import { api, ApiError, editConflictOf } from "../api.ts";
import { FREE_BOARD_LIMIT, usePerms } from "../permissions.ts";
import { useProNote } from "./ProGate.tsx";
import { useFeatures } from "../features.ts";
import { PeopleProvider, type PeopleValue } from "../people.tsx";
import { PresenceProvider } from "../presence.tsx";
import { useAuth } from "../auth.tsx";
import type { Person } from "../../shared/types.ts";
import { useLive } from "../live.ts";
import { PomodoroSync, requestPomodoroNotifications } from "./PomodoroBar.tsx";
import { TimerSync } from "./ActiveTimerPill.tsx";
import { clientGroupLabel, formatDuration, formatMoney } from "../format.ts";
import { ColumnView, columnSortId } from "./ColumnView.tsx";
import { boardCollision, isColumnId } from "../boardCollision.ts";
import { ConfirmModal } from "./ConfirmModal.tsx";
import { InputModal } from "./InputModal.tsx";
import { TaskModal, type TaskFormValues } from "./TaskModal.tsx";
import { TimeLogModal } from "./TimeLogModal.tsx";
import { VoiceInbox } from "./VoiceInbox.tsx";
import { TaskCardContent } from "./TaskCard.tsx";
import { SwingOverlay } from "./SwingOverlay.tsx";
import { useColumnScroll } from "../useColumnScroll.ts";
import { BoardSwitcher } from "./BoardSwitcher.tsx";
import { KebabMenu } from "./Popover.tsx";
import { IconClose, IconLock, IconSearch } from "./Icons.tsx";
import { BudgetFields, budgetOf, draftOf, type BudgetDraft } from "./BudgetFields.tsx";
import { Modal } from "./Modal.tsx";
import { AiNudge } from "./AiNudge.tsx";
import { Raccoon } from "./Raccoon.tsx";

export const LAST_BOARD_KEY = "tm_last_board_id";

function findContainerId(
  columns: ColumnWithTasks[],
  id: string,
): string | undefined {
  if (columns.some((c) => c.id === id)) return id;
  return columns.find((c) => c.tasks.some((t) => t.id === id))?.id;
}

// Droppable rects are measured once when a drag starts and again only when the
// droppables change during it (a card moved to another column), never while idle:
// on a ~1 500-card board an idle re-measure would be ~1 500 layout reads per
// render. Explicit so a dnd-kit default change cannot slow big boards down.
const measuring: MeasuringConfiguration = {
  droppable: {
    strategy: MeasuringStrategy.WhileDragging,
    frequency: MeasuringFrequency.Optimized,
  },
};

/** A request from outside (the phone timer pill) to show a particular board. */
export interface OpenBoardRequest {
  id: string;
  seq: number;
}

/** From a native app's shortcuts (host.ts). */
export type BoardCommand = "search" | "new-task";

const noop = () => {};

export function BoardView({
  openBoard,
  command,
  onCommandTaken,
}: {
  openBoard?: OpenBoardRequest | null;
  command?: BoardCommand | null;
  onCommandTaken?: () => void;
}) {
  const [boards, setBoards] = useState<Board[]>([]);
  const [clients, setClients] = useState<Client[]>([]);
  const [currentBoardId, setCurrentBoardId] = useState<string | null>(null);
  const [columns, setColumnsState] = useState<ColumnWithTasks[]>([]);
  const columnsRef = useRef<ColumnWithTasks[]>([]);
  const columnsScrollRef = useColumnScroll();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const perms = usePerms();
  const proNote = useProNote();
  const { canEdit, canDeleteBoard, canVoice, isOwner } = perms;
  const features = useFeatures();
  const { user } = useAuth();
  const [people, setPeople] = useState<Person[]>([]);
  const [onlyMine, setOnlyMine] = useState<boolean>(() => {
    try {
      return localStorage.getItem("tm_only_mine") === "1";
    } catch {
      return false;
    }
  });
  const [activeTask, setActiveTask] = useState<Task | null>(null);

  const [modal, setModal] = useState<
    | { mode: "create"; columnId: string }
    | { mode: "edit"; task: Task }
    | null
  >(null);
  const [historyTask, setHistoryTask] = useState<Task | null>(null);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [clientPicker, setClientPicker] = useState(false);
  const [budgetDraft, setBudgetDraft] = useState<BudgetDraft | null>(null);
  // The budget the dialog started from (edit conflict check) and the notice when it
  // was changed meanwhile.
  const [budgetBase, setBudgetBase] = useState<Board["budget"]>(null);
  const [budgetConflict, setBudgetConflict] = useState<string | null>(null);
  // Voice Inbox is opt-in per user (Settings > AI & Voice); hidden unless available.
  const [voiceAvailable, setVoiceAvailable] = useState(false);

  // In-board task search (Search expand in the board header).
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setSearchQuery("");
    setSearchOpen(false);
  }, [currentBoardId]);

  // Press "/" outside inputs to expand and focus board task search.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
      if (modal || historyTask || voiceOpen || clientPicker || budgetDraft || document.querySelector('[role="dialog"]')) return;
      e.preventDefault();
      setSearchOpen(true);
      requestAnimationFrame(() => searchInputRef.current?.focus());
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [modal, historyTask, voiceOpen, clientPicker, budgetDraft]);

  useEffect(() => {
    if (!command || loading) return;
    onCommandTaken?.();
    if (command === "search") {
      setSearchOpen(true);
      requestAnimationFrame(() => searchInputRef.current?.focus());
    } else if (canEdit && columns.length > 0) {
      setModal({ mode: "create", columnId: columns[0].id });
    }
  }, [command, loading, onCommandTaken, canEdit, columns]);

  const trimmedQuery = searchQuery.trim().toLowerCase();
  const isFiltering = trimmedQuery.length > 0;
  const displayColumns = useMemo(() => {
    if (!isFiltering) return columns;
    return columns.map((col) => ({
      ...col,
      tasks: col.tasks.filter((t) => {
        if (t.title.toLowerCase().includes(trimmedQuery)) return true;
        if (t.description && t.description.toLowerCase().includes(trimmedQuery)) return true;
        if (t.checklist?.some((item) => item.text.toLowerCase().includes(trimmedQuery))) return true;
        return false;
      }),
    }));
  }, [columns, isFiltering, trimmedQuery]);

  const totalTaskCount = useMemo(
    () => columns.reduce((s, c) => s + c.tasks.length, 0),
    [columns],
  );
  const matchedTaskCount = useMemo(
    () => displayColumns.reduce((s, c) => s + c.tasks.length, 0),
    [displayColumns],
  );
  useEffect(() => {
    if (!canVoice) {
      setVoiceAvailable(false);
      return;
    }
    api
      .getVoiceAvailability()
      .then(({ available }) => setVoiceAvailable(available))
      .catch(() => setVoiceAvailable(false));
  }, [canVoice]);
  const [confirmModal, setConfirmModal] = useState<
    { title: string; message: string; onConfirm: () => void } | null
  >(null);
  const closeConfirm = () => setConfirmModal(null);
  const [inputModal, setInputModal] = useState<
    | {
        title: string;
        label: string;
        submitLabel: string;
        initial?: string;
        choices?: { label: string; options: { id: string; name: string }[] };
        onSubmit: (value: string, choice?: string) => Promise<void>;
      }
    | null
  >(null);

  const setColumns = useCallback((next: ColumnWithTasks[]) => {
    columnsRef.current = next;
    setColumnsState(next);
  }, []);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  // The board is no longer visible to us (a role or client list changed, or it
  // was deleted elsewhere): forget it, open the first visible one, or show none.
  const openFirstVisible = useCallback(async () => {
    const { boards: fresh } = await api.listBoards();
    setBoards(fresh);
    const first = fresh[0];
    try {
      if (first) localStorage.setItem(LAST_BOARD_KEY, first.id);
      else localStorage.removeItem(LAST_BOARD_KEY);
    } catch {
      /* storage unavailable */
    }
    if (!first) {
      setCurrentBoardId(null);
      setColumns([]);
      return;
    }
    try {
      const { board } = await api.getBoard(first.id);
      setCurrentBoardId(first.id);
      setColumns(board.columns);
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) throw e;
      setCurrentBoardId(null);
      setColumns([]);
    }
  }, [setColumns]);

  const loadBoard = useCallback(
    async (boardId: string) => {
      try {
        const { board } = await api.getBoard(boardId);
        setColumns(board.columns);
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) {
          await openFirstVisible();
          return;
        }
        throw e;
      }
    },
    [setColumns, openFirstVisible],
  );

  const reload = useCallback(async () => {
    if (currentBoardId) await loadBoard(currentBoardId);
  }, [currentBoardId, loadBoard]);

  // Another device changed something: refresh quietly (never mid-drag).
  const boardIdRef = useRef<string | null>(null);
  boardIdRef.current = currentBoardId;
  const draggingRef = useRef(false);
  const syncPendingRef = useRef(false);

  const syncFromServer = useCallback(async () => {
    if (draggingRef.current) {
      syncPendingRef.current = true;
      return;
    }
    try {
      const [{ boards: fresh }, { clients: freshClients }] = await Promise.all([
        api.listBoards(),
        api.listClients(),
      ]);
      setBoards(fresh);
      setClients(freshClients);
      const cur = boardIdRef.current;
      if (cur && fresh.some((b) => b.id === cur)) {
        await loadBoard(cur);
      } else if (fresh[0]) {
        setCurrentBoardId(fresh[0].id);
        localStorage.setItem(LAST_BOARD_KEY, fresh[0].id);
        await loadBoard(fresh[0].id);
      } else {
        setCurrentBoardId(null);
        setColumns([]);
      }
    } catch {
      // transient network error: the next change or focus will retry
    }
  }, [loadBoard, setColumns]);
  useLive(syncFromServer, ["board", "time"]); // cards, running timers, totals

  // People of the account, for assignees: only while team features are on.
  const loadPeople = useCallback(async () => {
    if (!features.team || !currentBoardId) {
      setPeople([]);
      return;
    }
    try {
      setPeople((await api.people(currentBoardId)).people);
    } catch {
      setPeople([]);
    }
  }, [features.team, currentBoardId]);
  useEffect(() => {
    void loadPeople();
  }, [loadPeople, user?.team_size]);
  useLive(loadPeople, ["account"]);

  const peopleValue: PeopleValue = useMemo(
    () => ({
      people,
      byId: new Map(people.map((p) => [p.id, p])),
      meId: user?.id ?? null,
      onlyMine: features.team && onlyMine,
      assign: async (taskId, personId) => {
        try {
          await api.updateTask(taskId, { assignee_id: personId });
          await reload();
        } catch (e) {
          setError(e instanceof Error ? e.message : "Failed to assign");
        }
      },
    }),
    [people, user?.id, features.team, onlyMine, reload],
  );

  // Initial boards load.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [{ boards }, { clients: initialClients }] = await Promise.all([
          api.listBoards(),
          api.listClients(),
        ]);
        if (cancelled) return;
        setBoards(boards);
        setClients(initialClients);
        // The key is read only after the fetch, so a board the timer pill asked
        // for while we were loading is picked up here (no second load needed).
        const savedId = localStorage.getItem(LAST_BOARD_KEY);
        const target = boards.find((b) => b.id === savedId) ?? boards[0];
        if (!target) {
          try {
            localStorage.removeItem(LAST_BOARD_KEY);
          } catch {
            /* storage unavailable */
          }
        } else {
          loadedInitialRef.current = target.id;
          setCurrentBoardId(target.id);
          await loadBoard(target.id);
        }
      } catch (e) {
        if (!cancelled)
          setError(e instanceof Error ? e.message : "Failed to load boards");
      } finally {
        if (!cancelled) {
          initialDoneRef.current = true;
          setLoading(false);
          // A request that arrived after the key was read but before we finished.
          const pending = pendingOpenRef.current;
          pendingOpenRef.current = null;
          if (pending && pending !== loadedInitialRef.current) void switchBoard(pending);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadBoard]);

  // Open-board requests from outside. One that is already present when we mount
  // is covered by LAST_BOARD_KEY (read by the initial load), so it is skipped here.
  const handledSeqRef = useRef(openBoard?.seq ?? 0);
  const initialDoneRef = useRef(false);
  const loadedInitialRef = useRef<string | null>(null);
  const pendingOpenRef = useRef<string | null>(null);
  useEffect(() => {
    if (!openBoard || openBoard.seq === handledSeqRef.current) return;
    handledSeqRef.current = openBoard.seq;
    if (!initialDoneRef.current) {
      pendingOpenRef.current = openBoard.id;
      return;
    }
    if (openBoard.id !== boardIdRef.current) void switchBoard(openBoard.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openBoard]);

  async function switchBoard(boardId: string) {
    setCurrentBoardId(boardId);
    localStorage.setItem(LAST_BOARD_KEY, boardId);
    setLoading(true);
    try {
      await loadBoard(boardId);
    } finally {
      setLoading(false);
    }
  }

  async function withBusy<T>(fn: () => Promise<T>): Promise<T | undefined> {
    setBusy(true);
    setError(null);
    try {
      return await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong");
      return undefined;
    } finally {
      setBusy(false);
    }
  }

  // ---- Timer ----
  const onStart = (task: Task) =>
    withBusy(async () => {
      await api.startTimer(task.id);
      PomodoroSync.changed(); // starting by hand ends a Pomodoro session
      TimerSync.changed();
      await reload();
    });
  const onStop = (task: Task) =>
    withBusy(async () => {
      await api.stopTimer(task.id);
      PomodoroSync.changed();
      TimerSync.changed();
      await reload();
    });
  const onPomodoro = (task: Task) =>
    withBusy(async () => {
      requestPomodoroNotifications();
      await api.pomodoroStart(task.id);
      PomodoroSync.changed();
      TimerSync.changed();
      await reload();
    });

  // ---- Task CRUD ----
  async function submitTask(values: TaskFormValues) {
    if (!modal) return;
    if (modal.mode === "create") {
      const { task } = await api.createTask(modal.columnId, values.title, values.description, values.assignee_id);
      if (values.steps.length > 0) await api.addChecklistItems(task.id, values.steps);
    } else {
      await api.updateTask(modal.task.id, {
        title: values.title,
        description: values.description,
        ...(values.assignee_id !== undefined ? { assignee_id: values.assignee_id } : {}),
        ...(values.base ? { base: values.base } : {}),
        ...(values.force ? { force: true } : {}),
      });
    }
    setModal(null);
    await reload();
  }

  const onDeleteTask = (task: Task) => {
    setConfirmModal({
      title: "Delete task",
      message: `Delete task "${task.title}"?`,
      onConfirm: () => {
        closeConfirm();
        withBusy(async () => {
          await api.deleteTask(task.id);
          await reload();
        });
      },
    });
  };

  // Ticking a step on a card: optimistic, reload if the server rejects it.
  const onToggleChecklist = (taskId: string, itemId: string, done: boolean) => {
    setColumns(
      columnsRef.current.map((c) => ({
        ...c,
        tasks: c.tasks.map((t) =>
          t.id !== taskId
            ? t
            : {
                ...t,
                checklist: t.checklist.map((i) => (i.id === itemId ? { ...i, done } : i)),
              },
        ),
      })),
    );
    api.updateChecklistItem(itemId, { done }).catch(async (e) => {
      setError(e instanceof Error ? e.message : "Failed to update step");
      await reload();
    });
  };

  // Clicking a linked task's title "navigates" to it the same way the
  // existing card-title click does: open its edit modal. No separate
  // route/highlight mechanism exists in this app to reuse instead.
  const onNavigateToTask = (taskId: string) => {
    for (const c of columns) {
      const task = c.tasks.find((t) => t.id === taskId);
      if (task) {
        setModal({ mode: "edit", task });
        return;
      }
    }
  };

  // ---- Columns ----
  const onAddColumn = () => {
    const boardId = currentBoardId;
    if (!boardId) return;
    setInputModal({
      title: "New column",
      label: "Column name",
      submitLabel: "Create",
      onSubmit: async (name) => {
        await api.createColumn(boardId, name);
        await reload();
      },
    });
  };

  const onRenameColumn = (column: ColumnWithTasks) =>
    setInputModal({
      title: "Rename column",
      label: "Column name",
      submitLabel: "Save",
      initial: column.name,
      onSubmit: async (name) => {
        if (name === column.name) return;
        await api.updateColumn(column.id, { name });
        await reload();
      },
    });

  const onDeleteColumn = (column: ColumnWithTasks) => {
    setConfirmModal({
      title: "Delete column",
      message: `Delete column "${column.name}" and its ${column.tasks.length} task(s)?`,
      onConfirm: () => {
        closeConfirm();
        withBusy(async () => {
          await api.deleteColumn(column.id);
          await reload();
        });
      },
    });
  };

  const onAddBoard = () => {
    if (!perms.hasPro && boards.length >= FREE_BOARD_LIMIT) {
      setError(`More than one board is part of Pro. ${proNote}`);
      return;
    }
    // Limited to some clients: the board must belong to one of them.
    const mine = clients.filter((c) => !c.archived_at).map((c) => ({ id: c.id, name: c.name }));
    if (perms.isNarrowed && mine.length === 0) {
      setError("You have no clients to put a board under. Ask the owner to give you access to one.");
      return;
    }
    setInputModal({
      title: "New board",
      label: "Board name",
      submitLabel: "Create",
      choices: perms.isNarrowed ? { label: "Client", options: mine } : undefined,
      onSubmit: async (name, choice) => {
        const { board } = await api.createBoard(name, choice || null);
        setBoards((b) => [...b, board]);
        await switchBoard(board.id);
      },
    });
  };

  const onRenameBoard = () => {
    const board = boards.find((b) => b.id === currentBoardId);
    if (!board) return;
    let baseName = board.name;
    setInputModal({
      title: "Rename board",
      label: "Board name",
      submitLabel: "Save",
      initial: board.name,
      onSubmit: async (name) => {
        if (name === baseName) return;
        try {
          const { board: updated } = await api.updateBoard(board.id, { name, base: { name: baseName } });
          setBoards((bs) => bs.map((b) => (b.id === updated.id ? updated : b)));
        } catch (e) {
          const conflict = editConflictOf(e);
          if (!conflict?.board) throw e;
          // Renamed meanwhile: the next Save replaces that name, Cancel keeps it.
          const now = conflict.board;
          baseName = now.name;
          setBoards((bs) => bs.map((b) => (b.id === now.id ? now : b)));
          throw new Error(`Someone renamed this board to "${now.name}" meanwhile. Save again to use your name, or Cancel to keep theirs.`);
        }
      },
    });
  };

  const onChangeClient = async (clientId: string) => {
    const board = boards.find((b) => b.id === currentBoardId);
    if (!board) return;
    try {
      const { board: updated } = await api.updateBoard(board.id, { client_id: clientId || null });
      setBoards((bs) => bs.map((b) => (b.id === updated.id ? updated : b)));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to change client");
    }
  };

  const onTogglePrivate = async () => {
    const board = boards.find((b) => b.id === currentBoardId);
    if (!board) return;
    const makePrivate = board.private !== 1;
    const apply = async () => {
      try {
        const { board: updated } = await api.updateBoard(board.id, { private: makePrivate });
        setBoards((bs) => bs.map((b) => (b.id === updated.id ? updated : b)));
      } catch (e) {
        setError(e instanceof Error ? e.message : "Failed to change the board");
      }
    };
    if (!makePrivate) return void apply();
    // Hiding a board takes it away from everyone else at once; say so first.
    setConfirmModal({
      title: "Make this board private?",
      message: `Only you will see "${board.name}", its tasks and the time on it. Members and viewers lose access at once and any timer they have running on it stops (their tracked time stays).`,
      onConfirm: () => {
        closeConfirm();
        void apply();
      },
    });
  };

  const onDeleteBoard = () => {
    const board = boards.find((b) => b.id === currentBoardId);
    if (!board) return;
    setConfirmModal({
      title: "Delete board",
      message: `Delete board "${board.name}" and all of its columns, tasks, and time entries? This cannot be undone.`,
      onConfirm: () => {
        closeConfirm();
        withBusy(async () => {
          await api.deleteBoard(board.id);
          const remaining = boards.filter((b) => b.id !== board.id);
          setBoards(remaining);
          if (remaining[0]) {
            await switchBoard(remaining[0].id);
          } else {
            setCurrentBoardId(null);
            localStorage.removeItem(LAST_BOARD_KEY);
            setColumns([]);
          }
        });
      },
    });
  };

  // ---- Drag and drop ----
  function finishDrag() {
    draggingRef.current = false;
    if (syncPendingRef.current) {
      syncPendingRef.current = false;
      void syncFromServer();
    }
  }

  function onDragStart(event: DragStartEvent) {
    if (isFiltering) return;
    draggingRef.current = true;
    const id = String(event.active.id);
    if (isColumnId(id)) return;
    for (const c of columnsRef.current) {
      const t = c.tasks.find((x) => x.id === id);
      if (t) {
        setActiveTask(t);
        return;
      }
    }
  }

  function onDragOver(event: DragOverEvent) {
    if (isFiltering) return;
    const { active, over } = event;
    if (!over || isColumnId(String(active.id))) return;
    const activeId = String(active.id);
    const overId = String(over.id);
    const cols = columnsRef.current;
    const activeContainer = findContainerId(cols, activeId);
    const overContainer = findContainerId(cols, overId);
    if (
      !activeContainer ||
      !overContainer ||
      activeContainer === overContainer
    )
      return;

    const activeCol = cols.find((c) => c.id === activeContainer)!;
    const overCol = cols.find((c) => c.id === overContainer)!;
    const moved = activeCol.tasks.find((t) => t.id === activeId);
    if (!moved) return;

    const overIndex =
      overId === overContainer
        ? overCol.tasks.length
        : overCol.tasks.findIndex((t) => t.id === overId);
    const insertAt = overIndex < 0 ? overCol.tasks.length : overIndex;

    const next = cols.map((c) => {
      if (c.id === activeContainer) {
        return { ...c, tasks: c.tasks.filter((t) => t.id !== activeId) };
      }
      if (c.id === overContainer) {
        const tasks = [...c.tasks];
        tasks.splice(insertAt, 0, { ...moved, column_id: overContainer });
        return { ...c, tasks };
      }
      return c;
    });
    setColumns(next);
  }

  function onColumnDragEnd(activeId: string, overId: string) {
    const cols = columnsRef.current;
    const oldIndex = cols.findIndex((c) => columnSortId(c.id) === activeId);
    const newIndex = cols.findIndex((c) => columnSortId(c.id) === overId);
    if (oldIndex < 0 || newIndex < 0 || oldIndex === newIndex || !currentBoardId) return;
    const next = arrayMove(cols, oldIndex, newIndex);
    setColumns(next);
    const boardId = currentBoardId;
    void (async () => {
      try {
        await api.reorderColumns(boardId, next.map((c) => c.id));
      } catch (e) {
        setError(e instanceof Error ? e.message : "Failed to reorder columns");
        await reload();
      }
    })();
  }

  function onDragEnd(event: DragEndEvent) {
    setActiveTask(null);
    queueMicrotask(finishDrag);
    if (isFiltering) return;
    const { active, over } = event;
    if (!over) return;
    if (isColumnId(String(active.id))) {
      onColumnDragEnd(String(active.id), String(over.id));
      return;
    }
    const activeId = String(active.id);
    const overId = String(over.id);
    const cols = columnsRef.current;
    const activeContainer = findContainerId(cols, activeId);
    const overContainer = findContainerId(cols, overId);
    if (!activeContainer || !overContainer) return;

    let next = cols;
    if (activeContainer === overContainer && activeId !== overId) {
      next = cols.map((c) => {
        if (c.id !== activeContainer) return c;
        const oldIndex = c.tasks.findIndex((t) => t.id === activeId);
        const newIndex =
          overId === overContainer
            ? c.tasks.length - 1
            : c.tasks.findIndex((t) => t.id === overId);
        if (oldIndex < 0 || newIndex < 0 || oldIndex === newIndex) return c;
        return { ...c, tasks: arrayMove(c.tasks, oldIndex, newIndex) };
      });
      setColumns(next);
    }

    // Persist final position.
    const finalCol = next.find((c) => c.tasks.some((t) => t.id === activeId));
    if (!finalCol) return;
    const index = finalCol.tasks.findIndex((t) => t.id === activeId);
    void (async () => {
      try {
        await api.moveTask(activeId, finalCol.id, index);
      } catch (e) {
        setError(e instanceof Error ? e.message : "Failed to move task");
        await reload();
      }
    })();
  }

  if (loading) {
    return (
      <div className="center-pad">
        <div className="spinner" />
      </div>
    );
  }

  const currentBoard = boards.find((b) => b.id === currentBoardId);

  // Boards grouped by client (personal projects marked), boards without a client
  // next, and the owner's private boards in a group of their own at the end.
  const sharedBoards = boards.filter((b) => b.private !== 1);
  const privateBoards = boards.filter((b) => b.private === 1);
  const boardGroups: { key: string; label: string; boards: Board[] }[] = [];
  for (const c of clients) {
    const own = sharedBoards.filter((b) => b.client_id === c.id);
    if (own.length === 0) continue;
    boardGroups.push({
      key: c.id,
      label: clientGroupLabel(c),
      boards: own,
    });
  }
  const known = new Set(clients.map((c) => c.id));
  const unassigned = sharedBoards.filter((b) => !b.client_id || !known.has(b.client_id));
  if (unassigned.length > 0) {
    // With no clients at all, keep the plain flat list look.
    boardGroups.push({
      key: "none",
      label: boardGroups.length === 0 && privateBoards.length === 0 ? "Boards" : "No client",
      boards: unassigned,
    });
  }
  if (privateBoards.length > 0) {
    boardGroups.push({ key: "private", label: "Private", boards: privateBoards });
  }

  const currentClient = clients.find((c) => c.id === currentBoard?.client_id);

  const boardTotal = columns.reduce(
    (s, c) => s + c.tasks.reduce((ss, t) => ss + t.total_seconds, 0),
    0,
  );
  // A board without a single task: the mascot shows up in the first column.
  const boardEmpty = !isFiltering && columns.every((c) => c.tasks.length === 0);

  return (
    <PeopleProvider value={peopleValue}>
    <PresenceProvider enabled={features.team && user?.team_activity === true}>
    <div className="board-wrap">
      <div className="board-head">
        <BoardSwitcher groups={boardGroups} current={currentBoard} onSelect={(id) => void switchBoard(id)} />
        {currentBoard && (
          <>
            {currentBoard.private === 1 && (
              <span className="board-private-tag" title="Private: only you see this board">
                <IconLock /> Private
              </span>
            )}
            {currentClient && (
              <span className="board-client-tag" title={`Client: ${currentClient.name}`}>
                {currentClient.name}
              </span>
            )}
            {voiceAvailable && (
              <button type="button" className="btn sm ghost" onClick={() => setVoiceOpen(true)} title="Turn a note into tasks">
                🎤 Capture <span className="alpha-badge">Alpha</span>
              </button>
            )}
            {features.team && people.length > 1 && (
              <button
                type="button"
                className={`btn sm ghost mine-toggle${onlyMine ? " on" : ""}`}
                aria-pressed={onlyMine}
                title="Fade the tasks not assigned to you"
                onClick={() => {
                  const next = !onlyMine;
                  setOnlyMine(next);
                  try {
                    localStorage.setItem("tm_only_mine", next ? "1" : "0");
                  } catch {
                    // per-device convenience only
                  }
                }}
              >
                My tasks
              </button>
            )}
            <div className={`board-search${searchOpen || isFiltering ? " open" : ""}`}>
              <button
                type="button"
                className="board-search-btn"
                aria-label={searchOpen || isFiltering ? "Focus task search" : "Search tasks in this board (/)"}
                title="Search tasks (/)"
                onClick={() => {
                  if (searchOpen && !isFiltering) {
                    setSearchOpen(false);
                  } else {
                    setSearchOpen(true);
                    requestAnimationFrame(() => searchInputRef.current?.focus());
                  }
                }}
              >
                <IconSearch size={15} />
              </button>
              <input
                ref={searchInputRef}
                type="text"
                className="board-search-input"
                placeholder="Search tasks…"
                aria-label="Search tasks in this board"
                tabIndex={searchOpen || isFiltering ? 0 : -1}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onBlur={() => {
                  if (!searchQuery.trim()) setSearchOpen(false);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.stopPropagation();
                    setSearchQuery("");
                    setSearchOpen(false);
                    searchInputRef.current?.blur();
                  }
                }}
              />
              {isFiltering && (
                <>
                  <span className="board-search-count" aria-live="polite">
                    {matchedTaskCount}/{totalTaskCount}
                  </span>
                  <button
                    type="button"
                    className="board-search-clear"
                    aria-label="Clear search"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      setSearchQuery("");
                      searchInputRef.current?.focus();
                    }}
                  >
                    <IconClose size={13} />
                  </button>
                </>
              )}
            </div>
            <span className="board-head-total" title="Total tracked on this board">
              {formatDuration(boardTotal)}
            </span>
            {canEdit && (
              <KebabMenu
                className="board-kebab"
                label="Board actions"
                popoverClassName="board-menu"
                header={
                  <div className="menu-note">
                    Total tracked on this board: <strong>{formatDuration(boardTotal)}</strong>
                    {!perms.canManageClients && currentClient && (
                      <>
                        <br />
                        Client: <strong>{currentClient.name}</strong>
                      </>
                    )}
                  </div>
                }
                items={[
                  {
                    label: !perms.hasPro && boards.length >= FREE_BOARD_LIMIT ? "New board · Pro" : "New board",
                    onSelect: onAddBoard,
                  },
                  { label: "Rename board", onSelect: onRenameBoard },
                  // Only the owner moves a board to another client (its hours and its
                  // client's viewers go with it).
                  ...(perms.canManageClients
                    ? [{ label: `Client: ${currentClient?.name ?? "none"}`, onSelect: () => setClientPicker(true) }]
                    : []),
                  ...(isOwner
                    ? [
                        {
                          label: !perms.hasPro
                            ? "Set a budget · Pro"
                            : currentBoard.budget
                            ? `Budget: ${currentBoard.budget.kind === "hours" ? `${currentBoard.budget.hours} h` : formatMoney(currentBoard.budget.amount_minor ?? null, currentClient?.currency)}${currentBoard.budget.period === "month" ? " / month" : ""}`
                            : "Set a budget",
                          onSelect: () =>
                            perms.hasPro
                              ? (setBudgetBase(currentBoard.budget ?? null),
                                setBudgetConflict(null),
                                setBudgetDraft(draftOf(currentBoard.budget, currentClient?.currency)))
                              : setError(`Budgets are part of Pro. ${proNote}`),
                        },
                        // Private only means something with other people around; an already
                        // private board can always be made shared again.
                        ...(features.team || currentBoard.private === 1
                          ? [
                              {
                                label: currentBoard.private === 1 ? "Make shared again" : "Make private (only me)",
                                onSelect: () => void onTogglePrivate(),
                              },
                            ]
                          : []),
                      ]
                    : []),
                  ...(canDeleteBoard
                    ? [{ label: "Delete board", onSelect: onDeleteBoard, danger: true }]
                    : []),
                ]}
              />
            )}
          </>
        )}
        {!currentBoard && canEdit && (
          <button className="btn ghost sm" onClick={onAddBoard}>
            + New board
          </button>
        )}
      </div>

      {error && <div className="banner-error">{error}</div>}
      {currentBoard && <AiNudge />}


      {!currentBoard ? (
        <div className="empty-block with-mascot">
          <Raccoon pose={canEdit ? "wave" : "box"} size={140} />
          {canEdit
            ? "No boards yet. Create your first board to get started."
            : "No boards are shared with you yet."}
        </div>
      ) : (
        <DndContext
          sensors={sensors}
          collisionDetection={boardCollision}
          measuring={measuring}
          onDragStart={onDragStart}
          onDragOver={onDragOver}
          onDragEnd={onDragEnd}
          onDragCancel={() => {
            setActiveTask(null);
            finishDrag();
          }}
        >
          <SortableContext
            items={displayColumns.map((c) => columnSortId(c.id))}
            strategy={horizontalListSortingStrategy}
          >
          <div className="columns" ref={columnsScrollRef}>
            {displayColumns.map((column, i) => (
              <ColumnView
                key={column.id}
                column={column}
                mascot={i === 0 && boardEmpty}
                busy={busy}
                onAddTask={(columnId) => setModal({ mode: "create", columnId })}
                onRenameColumn={onRenameColumn}
                onDeleteColumn={onDeleteColumn}
                onStart={onStart}
                onStop={onStop}
                pomodoroEnabled={currentBoard.pomodoro_enabled === 1}
                onPomodoro={onPomodoro}
                onEdit={(task) => setModal({ mode: "edit", task })}
                onDelete={onDeleteTask}
                onHistory={(task) => setHistoryTask(task)}
                onNavigateToTask={onNavigateToTask}
                onToggleChecklist={onToggleChecklist}
              />
            ))}
            {canEdit && (
              <button className="add-column" onClick={onAddColumn}>
                + Add column
              </button>
            )}
          </div>
          </SortableContext>

          <DragOverlay>
            {activeTask ? (
              <SwingOverlay>
                <TaskCardContent
                  task={activeTask}
                  busy
                  handle={
                    <span className="drag-handle">⠿</span>
                  }
                  pomodoroEnabled={false}
                  onStart={noop}
                  onStop={noop}
                  onPomodoro={noop}
                  onEdit={noop}
                  onDelete={noop}
                  onHistory={noop}
                  onNavigateToTask={noop}
                  onToggleChecklist={noop}
                />
              </SwingOverlay>
            ) : null}
          </DragOverlay>
        </DndContext>
      )}

      {modal && (
        <TaskModal
          mode={modal.mode}
          initial={modal.mode === "edit" ? modal.task : undefined}
          onCancel={() => setModal(null)}
          onSubmit={submitTask}
          onChecklistChanged={reload}
          readOnly={!canEdit}
          people={features.team ? people : []}
          onNavigateToTask={onNavigateToTask}
          onTimeLog={(task) => setHistoryTask(task)}
        />
      )}
      {voiceOpen && currentBoard && (
        <Modal title="Capture tasks" onClose={() => setVoiceOpen(false)}>
          <VoiceInbox key={currentBoard.id} boardId={currentBoard.id} onApplied={reload} />
        </Modal>
      )}
      {historyTask && (
        <TimeLogModal
          task={historyTask}
          onClose={() => setHistoryTask(null)}
          onChange={reload}
        />
      )}
      {inputModal && (
        <InputModal
          title={inputModal.title}
          label={inputModal.label}
          submitLabel={inputModal.submitLabel}
          initial={inputModal.initial}
          choices={inputModal.choices}
          onCancel={() => setInputModal(null)}
          onSubmit={inputModal.onSubmit}
        />
      )}
      {budgetDraft && currentBoard && (
        <Modal title="Board budget" onClose={() => setBudgetDraft(null)}>
          <p className="muted">
            A limit for the time (or, for a board with a client, the money) tracked on this board. The
            Report shows how much of it is used; at 80% it turns amber.
          </p>
          <BudgetFields value={budgetDraft} currency={currentClient?.currency} onChange={setBudgetDraft} />
          {budgetConflict && (
            <div className="edit-conflict" role="alert">
              <p>{budgetConflict}</p>
            </div>
          )}
          <div className="modal-actions">
            <button type="button" className="btn ghost" onClick={() => setBudgetDraft(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={budgetOf(budgetDraft, currentClient?.currency) === undefined}
              onClick={async () => {
                const budget = budgetOf(budgetDraft, currentClient?.currency) ?? null;
                try {
                  const { board: updated } = await api.updateBoard(currentBoard.id, {
                    budget,
                    base: { budget: budgetBase ?? null },
                  });
                  setBoards((bs) => bs.map((b) => (b.id === updated.id ? updated : b)));
                  setBudgetDraft(null);
                } catch (e) {
                  const conflict = editConflictOf(e);
                  if (conflict?.board) {
                    // Changed meanwhile: show it; saving again replaces it, Cancel keeps it.
                    const now = conflict.board;
                    setBoards((bs) => bs.map((b) => (b.id === now.id ? now : b)));
                    setBudgetBase(now.budget ?? null);
                    setBudgetConflict(
                      "Someone changed this board's budget while you were editing it. Save again to replace it with yours, or Cancel to keep theirs.",
                    );
                    return;
                  }
                  setError(e instanceof Error ? e.message : "Failed to save the budget");
                  setBudgetDraft(null);
                }
              }}
            >
              Save
            </button>
          </div>
        </Modal>
      )}
      {clientPicker && currentBoard && (
        <Modal title="Client" onClose={() => setClientPicker(false)}>
          <p className="muted client-picker-hint">Client this board's time is tracked for.</p>
          <div className="client-picker" role="radiogroup" aria-label="Client">
            {[...(perms.isNarrowed ? [] : [{ id: "", name: "— none —" }]), ...clients.filter((c) => !c.archived_at || c.id === currentBoard.client_id)].map((c) => {
              const selected = (currentBoard.client_id ?? "") === c.id;
              return (
                <button
                  key={c.id || "none"}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className={selected ? "menu-item client-option current" : "menu-item client-option"}
                  onClick={() => {
                    setClientPicker(false);
                    if (!selected) void onChangeClient(c.id);
                  }}
                >
                  {c.name}
                </button>
              );
            })}
          </div>
        </Modal>
      )}
      {confirmModal && (
        <ConfirmModal
          title={confirmModal.title}
          message={confirmModal.message}
          onCancel={closeConfirm}
          onConfirm={confirmModal.onConfirm}
        />
      )}
    </div>
    </PresenceProvider>
    </PeopleProvider>
  );
}
