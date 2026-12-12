import { useDroppable } from "@dnd-kit/core";
import { CSS } from "@dnd-kit/utilities";
import {
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import type { ColumnWithTasks, Task } from "../../shared/types.ts";
import { TaskCard } from "./TaskCard.tsx";
import { KebabMenu } from "./Popover.tsx";
import { usePerms } from "../permissions.ts";
import { Raccoon } from "./Raccoon.tsx";
import { BODY_DATA, COLUMN_PREFIX } from "../boardCollision.ts";

export const columnSortId = (id: string) => COLUMN_PREFIX + id;

interface Props {
  column: ColumnWithTasks;
  busy: boolean;
  onAddTask: (columnId: string) => void;
  onRenameColumn: (column: ColumnWithTasks) => void;
  onDeleteColumn: (column: ColumnWithTasks) => void;
  onStart: (task: Task) => void;
  onStop: (task: Task) => void;
  pomodoroEnabled: boolean;
  onPomodoro: (task: Task) => void;
  onEdit: (task: Task) => void;
  onDelete: (task: Task) => void;
  onHistory: (task: Task) => void;
  onNavigateToTask: (taskId: string) => void;
  onToggleChecklist: (taskId: string, itemId: string, done: boolean) => void;
  /** Show the mascot in the empty state (the first column of a board with no tasks). */
  mascot?: boolean;
}

export function ColumnView({
  column,
  busy,
  onAddTask,
  onRenameColumn,
  onDeleteColumn,
  onStart,
  onStop,
  pomodoroEnabled,
  onPomodoro,
  onEdit,
  onDelete,
  onHistory,
  onNavigateToTask,
  onToggleChecklist,
  mascot = false,
}: Props) {
  // Droppable so an empty column still accepts task drops (raw column id).
  const { canEdit } = usePerms();
  const { setNodeRef, isOver } = useDroppable({
    id: column.id,
    data: BODY_DATA,
    disabled: !canEdit,
  });
  // The whole column is sortable under a prefixed id so it never collides with
  // the task drop zone above; dragging starts only from the grip handle.
  const {
    attributes,
    listeners,
    setNodeRef: setColumnRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: columnSortId(column.id), data: { type: "column" }, disabled: !canEdit });

  return (
    <section
      ref={setColumnRef}
      className="column"
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
        opacity: isDragging ? 0.5 : 1,
      }}
    >
      <div className="column-head">
        {canEdit && (
        <button
          ref={setActivatorNodeRef}
          className="column-grip"
          title="Drag to reorder column"
          aria-label={`Reorder column ${column.name}`}
          {...attributes}
          {...listeners}
        >
          {"\u283F"}
        </button>
        )}
        <div className="column-title" onClick={canEdit ? () => onRenameColumn(column) : undefined}>
          {column.name}
          <span className="column-count">{column.tasks.length}</span>
        </div>
        {canEdit && (
        <KebabMenu
          label={`Column actions: ${column.name}`}
          items={[
            { label: "Rename column", onSelect: () => onRenameColumn(column) },
            { label: "Delete column", onSelect: () => onDeleteColumn(column), danger: true },
          ]}
        />
        )}
      </div>

      <SortableContext
        items={column.tasks.map((t) => t.id)}
        strategy={verticalListSortingStrategy}
      >
        <div
          ref={setNodeRef}
          className={isOver ? "column-body over" : "column-body"}
        >
          {column.tasks.map((task) => (
            <TaskCard
              key={task.id}
              task={task}
              busy={busy}
              onStart={onStart}
              onStop={onStop}
              pomodoroEnabled={pomodoroEnabled}
              onPomodoro={onPomodoro}
              onEdit={onEdit}
              onDelete={onDelete}
              onHistory={onHistory}
              onNavigateToTask={onNavigateToTask}
              onToggleChecklist={onToggleChecklist}
            />
          ))}
          {column.tasks.length === 0 &&
            (mascot ? (
              <div className="column-empty with-mascot">
                <Raccoon pose="box" size={96} />
                {canEdit ? "Nothing here yet. Add the first task." : "No tasks yet"}
              </div>
            ) : (
              <div className="column-empty">{canEdit ? "Drop tasks here" : "No tasks"}</div>
            ))}
        </div>
      </SortableContext>

      {canEdit && (
        <button className="add-task" onClick={() => onAddTask(column.id)}>
          + Add task
        </button>
      )}
    </section>
  );
}
