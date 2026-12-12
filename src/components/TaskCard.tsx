import { useEffect, useState, type ReactNode } from "react";
import { useSortable } from "@dnd-kit/sortable";
import { taskData } from "../boardCollision.ts";
import { CSS } from "@dnd-kit/utilities";
import type { Task, TaskLinkView } from "../../shared/types.ts";
import { formatClock, formatDuration } from "../format.ts";
import { IconChecklist, IconLink, IconPlay, IconStop } from "./Icons.tsx";
import { KebabMenu, type MenuEntry } from "./Popover.tsx";
import { usePerms } from "../permissions.ts";
import { Avatar, usePeople } from "../people.tsx";
import { DescriptionPreview, SafeContent } from "./Markdown.tsx";
import { useWorkingOn, WorkingFaces } from "../presence.tsx";

interface Props {
  task: Task;
  busy: boolean;
  onStart: (task: Task) => void;
  onStop: (task: Task) => void;
  pomodoroEnabled: boolean;
  onPomodoro: (task: Task) => void;
  onEdit: (task: Task) => void;
  onDelete: (task: Task) => void;
  onHistory: (task: Task) => void;
  onNavigateToTask: (taskId: string) => void;
  onToggleChecklist: (taskId: string, itemId: string, done: boolean) => void;
}

/** The kind of a link as seen from this task: icon key and label. */
export function linkKind(link: TaskLinkView): { icon: "related" | "blocks" | "blocked" | "duplicate"; label: string } {
  if (link.relation_type === "blocks") {
    return link.direction === "outgoing" ? { icon: "blocks", label: "Blocks" } : { icon: "blocked", label: "Blocked by" };
  }
  if (link.relation_type === "related") return { icon: "related", label: "Related" };
  return { icon: "duplicate", label: "Duplicate of" };
}

/** One link row: icon, kind, and the other task's title (a button to jump to it). */
export function LinkRow({ link, onOpen, clamp = false }: { link: TaskLinkView; onOpen?: () => void; clamp?: boolean }) {
  const k = linkKind(link);
  return (
    <>
      <span className={`card-link-kind link-${k.icon}`}>
        <IconLink kind={k.icon} />
        {k.label}
      </span>
      <button type="button" className={`card-link-title${clamp ? " clamp" : ""}`} title={link.title} onClick={onOpen}>
        {link.title}
      </button>
    </>
  );
}

export function TaskCard(props: Props) {
  const { task } = props;
  const { canEdit } = usePerms();
  // A viewer sees the card but cannot drag it, track time on it or change its steps.
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id: task.id, data: taskData(task.column_id), disabled: !canEdit });
  const running = task.running_entry != null;
  const { onlyMine, meId, people } = usePeople();
  const faded = onlyMine && people.length > 0 && task.assignee_id !== meId;

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    // Only while dragging, so the "My tasks" fade (a class) is not overridden.
    ...(isDragging ? { opacity: 0.4 } : {}),
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      className={`${running ? "card running" : "card"}${faded ? " not-mine" : ""}`}
    >
      <TaskCardContent
        {...props}
        handle={
          canEdit ? (
            <button
              className="drag-handle"
              aria-label="Drag task"
              {...attributes}
              {...listeners}
            >
              ⠿
            </button>
          ) : null
        }
      />
    </div>
  );
}

/**
 * The current time, ticking every second only while `active`. Each card with a running
 * timer ticks by itself: a ticker in the board used to re-render every card of the board
 * each second (measured ~0.5 s of script per 5 s on a 1,500-card board).
 */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

/** The inside of a card. Also drawn (inert) in the drag overlay, so the whole card follows the pointer. */
export function TaskCardContent({
  task,
  busy,
  onStart,
  onStop,
  pomodoroEnabled,
  onPomodoro,
  onEdit,
  onDelete,
  onHistory,
  onNavigateToTask,
  onToggleChecklist,
  handle,
}: Props & { handle?: ReactNode }) {
  const [stepsOpen, setStepsOpen] = useState(false);
  const { canEdit, canTrack } = usePerms();
  const { byId, meId, assign } = usePeople();
  // Team features off: byId is empty, so no initials and no assign items.
  const assignee = task.assignee_id ? byId.get(task.assignee_id) : undefined;
  const me = meId ? byId.get(meId) : undefined;
  // Colleagues tracking time on it now (team features on and allowed by the owner).
  const working = useWorkingOn(task.id);
  const running = task.running_entry != null;
  const nowMs = useNow(running);
  const liveExtra = running
    ? Math.max(0, Math.floor((nowMs - new Date(task.running_entry!.started_at).getTime()) / 1000))
    : 0;
  const displayTotal = task.total_seconds + liveExtra;

  const doneCount = task.checklist.filter((i) => i.done).length;
  const menuItems: MenuEntry[] = [
    { label: "Time log", onSelect: () => onHistory(task) },
    ...(canTrack && pomodoroEnabled && !running
      ? [{ label: "Start Pomodoro", onSelect: () => onPomodoro(task), disabled: busy }]
      : []),
    ...(canEdit && me?.assignable && task.assignee_id !== meId
      ? [{ label: "Assign to me", onSelect: () => void assign(task.id, meId) }]
      : []),
    ...(canEdit && assignee
      ? [{ label: "Unassign", onSelect: () => void assign(task.id, null) }]
      : []),
    ...(canEdit
      ? [
          { label: "Edit", onSelect: () => onEdit(task) },
          { label: "Delete", onSelect: () => onDelete(task), danger: true },
        ]
      : []),
  ];

  return (
    <>
      <div className="card-head">
        {handle}
        <div className="card-title" onClick={() => onEdit(task)}>
          {task.title}
        </div>
        <KebabMenu label={`Task actions: ${task.title}`} items={menuItems} />
      </div>

      {task.description && (
        <div className="card-desc">
          <SafeContent fallback={task.description.slice(0, 300)}>
            <DescriptionPreview source={task.description} />
          </SafeContent>
        </div>
      )}

      {task.links.length > 0 && (
        <ul className="card-links">
          {task.links.map((link, i) => (
            <li key={i} className="card-link-row">
              <LinkRow link={link} clamp onOpen={() => onNavigateToTask(link.task_id)} />
            </li>
          ))}
        </ul>
      )}

      <div className="card-meta">
        {!canTrack ? (
          <span className="time-btn static" title="Total tracked">
            <span className="time-value">{formatDuration(displayTotal)}</span>
          </span>
        ) : running ? (
          <button
            className="time-btn running"
            disabled={busy}
            aria-label={`Stop timer: ${task.title}`}
            onClick={() => onStop(task)}
          >
            <IconStop />
            <span className="time-value live">{formatClock(displayTotal)}</span>
            <span className="rec-dot" aria-hidden="true" />
          </button>
        ) : (
          <button
            className="time-btn"
            disabled={busy}
            aria-label={`Start timer: ${task.title}`}
            onClick={() => onStart(task)}
          >
            <IconPlay />
            <span className="time-value">{formatDuration(displayTotal)}</span>
          </button>
        )}
        {task.checklist.length > 0 && (
          <button
            type="button"
            className="checklist-badge"
            aria-expanded={stepsOpen}
            aria-label={`Checklist, ${doneCount} of ${task.checklist.length} done`}
            onClick={() => setStepsOpen((v) => !v)}
          >
            <IconChecklist />
            <span>
              {doneCount}/{task.checklist.length}
            </span>
            <span className="checklist-bar" aria-hidden="true">
              <span style={{ width: `${Math.round((doneCount / task.checklist.length) * 100)}%` }} />
            </span>
          </button>
        )}
        {(task.pomodoro_count ?? 0) > 0 && (
          <span className="pomo-count" title="Completed Pomodoro focus intervals">
            🍅 {task.pomodoro_count}
          </span>
        )}
        {(working.length > 0 || assignee) && (
          <span className="card-people">
            <WorkingFaces workers={working} />
            {assignee && (
              <span className="card-assignee">
                <Avatar person={assignee} label={`Assigned to ${assignee.name || assignee.email}`} />
              </span>
            )}
          </span>
        )}
      </div>

      {stepsOpen && task.checklist.length > 0 && (
        <ul className="checklist-list">
          {task.checklist.map((item) => (
            <li key={item.id}>
              <label>
                <input
                  type="checkbox"
                  checked={item.done}
                  disabled={!canEdit}
                  onChange={(e) => onToggleChecklist(task.id, item.id, e.target.checked)}
                />
                <span className={item.done ? "done" : undefined}>{item.text}</span>
              </label>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
