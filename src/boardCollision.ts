import {
  closestCorners,
  type ClientRect,
  type CollisionDetection,
  type DroppableContainer,
} from "@dnd-kit/core";

/**
 * Collision detection for the board's single DndContext (columns and tasks).
 *
 * Ids: a column's sortable wrapper is `col:<id>` (dragged by its grip), a column's
 * body is a plain droppable with the raw column id (so an empty column accepts
 * drops), and each task card is a sortable with the task id. The ColumnView body
 * and TaskCard droppables carry `data` (`BODY_DATA` / `taskData()`) so this code
 * can tell them apart without knowing the board's state.
 *
 * A task drag used to run `closestCorners` over every card on the board: on a
 * board with ~1 500 cards that is ~1 500 rect reads (each a scroll-offset lookup
 * in dnd-kit's Rect getters) plus a sort, on every pointer move. Now it picks the
 * column first (the body nearest the dragged card's centre: a handful of rects)
 * and only then compares the cards of that column.
 */

export const COLUMN_PREFIX = "col:";
export const isColumnId = (id: string) => id.startsWith(COLUMN_PREFIX);

/** `data` of a column body droppable. */
export const BODY_DATA = { type: "column-body" } as const;
/** `data` of a task card sortable. */
export const taskData = (columnId: string) => ({ type: "task", columnId }) as const;

function dataOf(c: DroppableContainer): { type?: string; columnId?: string } | undefined {
  return c.data.current as { type?: string; columnId?: string } | undefined;
}

/** Distance from a point to a rect (0 inside it). */
function distanceToRect(x: number, y: number, r: ClientRect): number {
  const dx = x < r.left ? r.left - x : x > r.left + r.width ? x - r.left - r.width : 0;
  const dy = y < r.top ? r.top - y : y > r.top + r.height ? y - r.top - r.height : 0;
  return Math.hypot(dx, dy);
}

export const boardCollision: CollisionDetection = (args) => {
  const { active, collisionRect, droppableRects, droppableContainers } = args;

  // Column drag: only the column wrappers (a handful), as before.
  if (isColumnId(String(active.id))) {
    return closestCorners({
      ...args,
      droppableContainers: droppableContainers.filter((c) => isColumnId(String(c.id))),
    });
  }

  // Task drag, step 1: the column whose body is nearest the dragged card's centre.
  const cx = collisionRect.left + collisionRect.width / 2;
  const cy = collisionRect.top + collisionRect.height / 2;
  let body: DroppableContainer | null = null;
  let best = Infinity;
  for (const c of droppableContainers) {
    if (dataOf(c)?.type !== BODY_DATA.type) continue;
    const rect = droppableRects.get(c.id);
    if (!rect) continue;
    const d = distanceToRect(cx, cy, rect);
    if (d < best) {
      best = d;
      body = c;
    }
  }

  // Step 2: that body and its cards only. The body stays a candidate so an empty
  // column (or the space under its last card) is still a drop target.
  const columnId = body ? String(body.id) : null;
  const candidates = body
    ? droppableContainers.filter(
        (c) => c === body || dataOf(c)?.columnId === columnId,
      )
    : // Nothing measured yet (should not happen during a drag): old behaviour.
      droppableContainers.filter((c) => !isColumnId(String(c.id)));
  return closestCorners({ ...args, droppableContainers: candidates });
};
