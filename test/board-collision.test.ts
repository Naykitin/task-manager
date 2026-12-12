import { describe, expect, it } from "vitest";
import {
  closestCorners,
  type ClientRect,
  type CollisionDetection,
  type DroppableContainer,
} from "@dnd-kit/core";
import {
  BODY_DATA,
  COLUMN_PREFIX,
  boardCollision,
  isColumnId,
  taskData,
} from "../src/boardCollision.ts";

// The board's drag collision (src/boardCollision.ts) on a synthetic layout: plain
// rects, no DOM. Columns 300 wide with a 16 px gap; cards 80 tall with a 10 px gap.

const COL_W = 300;
const GAP = 16;
const CARD_H = 80;
const CARD_GAP = 10;
const BODY_TOP = 60;

type Layout = {
  containers: DroppableContainer[];
  rects: Map<string, ClientRect>;
  bodies: { id: string; rect: ClientRect; cards: string[] }[];
};

function rect(left: number, top: number, width: number, height: number): ClientRect {
  return { left, top, width, height, right: left + width, bottom: top + height };
}

function container(id: string, data: Record<string, unknown>): DroppableContainer {
  return {
    id,
    key: id,
    data: { current: data },
    disabled: false,
    node: { current: null },
    rect: { current: null },
  } as unknown as DroppableContainer;
}

/** `counts[i]` cards in column i; bodies 800 px tall (scrolled columns: cards run past it). */
function layout(counts: number[]): Layout {
  const containers: DroppableContainer[] = [];
  const rects = new Map<string, ClientRect>();
  const bodies: Layout["bodies"] = [];
  counts.forEach((n, i) => {
    const colId = `c${i}`;
    const left = i * (COL_W + GAP);
    containers.push(container(COLUMN_PREFIX + colId, { type: "column" }));
    rects.set(COLUMN_PREFIX + colId, rect(left, 0, COL_W, 900));
    const body = rect(left, BODY_TOP, COL_W, 800);
    containers.push(container(colId, BODY_DATA));
    rects.set(colId, body);
    const cards: string[] = [];
    for (let k = 0; k < n; k++) {
      const id = `t${i}-${k}`;
      cards.push(id);
      containers.push(container(id, taskData(colId)));
      rects.set(id, rect(left + 10, BODY_TOP + 4 + k * (CARD_H + CARD_GAP), COL_W - 20, CARD_H));
    }
    bodies.push({ id: colId, rect: body, cards });
  });
  return { containers, rects, bodies };
}

// The previous detection: closestCorners over every task and body on the board.
const previous: CollisionDetection = (args) => {
  const dragColumn = isColumnId(String(args.active.id));
  return closestCorners({
    ...args,
    droppableContainers: args.droppableContainers.filter(
      (c) => isColumnId(String(c.id)) === dragColumn,
    ),
  });
};

function run(fn: CollisionDetection, l: Layout, activeId: string, card: ClientRect) {
  const collisions = fn({
    active: { id: activeId, data: { current: {} }, rect: { current: { initial: null, translated: null } } },
    collisionRect: card,
    droppableRects: l.rects,
    droppableContainers: l.containers,
    pointerCoordinates: { x: card.left + 10, y: card.top + 10 },
  } as unknown as Parameters<CollisionDetection>[0]);
  return collisions[0]?.id ?? null;
}

/** A dragged card (280 x 80) centred on (x, y). */
const dragged = (x: number, y: number) => rect(x - 140, y - 40, 280, 80);
const colCentre = (i: number) => i * (COL_W + GAP) + COL_W / 2;
const cardCentre = (k: number) => BODY_TOP + 4 + k * (CARD_H + CARD_GAP) + CARD_H / 2;

describe("board drag collision", () => {
  const l = layout([5, 0, 3, 8]);

  it("reorders within a column: the card under the dragged one", () => {
    expect(run(boardCollision, l, "t0-0", dragged(colCentre(0), cardCentre(3)))).toBe("t0-3");
  });

  it("moves between columns: a card of the column it is over", () => {
    expect(run(boardCollision, l, "t0-0", dragged(colCentre(3), cardCentre(6)))).toBe("t3-6");
    // Hanging over the gap but mostly in column 2.
    expect(run(boardCollision, l, "t0-0", dragged(colCentre(2) + 120, cardCentre(1)))).toBe("t2-1");
  });

  it("an empty column is a drop target", () => {
    expect(run(boardCollision, l, "t0-0", dragged(colCentre(1), cardCentre(2)))).toBe("c1");
  });

  it("below the last card of a short column: that column, not a neighbour's card", () => {
    const id = run(boardCollision, l, "t3-0", dragged(colCentre(2), cardCentre(6)));
    expect(id === "c2" || id === "t2-2").toBe(true);
  });

  it("past the last column or above the bodies: the nearest column", () => {
    expect(run(boardCollision, l, "t0-0", dragged(colCentre(3) + 400, cardCentre(0)))).toBe("t3-0");
    expect(run(boardCollision, l, "t0-0", dragged(colCentre(1), 0))).toBe("c1");
  });

  it("column drag compares columns only", () => {
    expect(run(boardCollision, l, COLUMN_PREFIX + "c0", rect(colCentre(2) - 150, 0, 300, 900))).toBe(
      COLUMN_PREFIX + "c2",
    );
  });

  it("matches the previous detection across a big board", () => {
    // 1 500 cards over 6 columns, the dragged card over each card of each column.
    // (Past a column's last card the old one could pick a neighbour's card at the
    // same height, moving the task to the wrong column; that is not kept.)
    const big = layout([400, 300, 0, 500, 250, 50]);
    let compared = 0;
    big.bodies.forEach((b, i) => {
      const x = colCentre(i);
      for (let y = BODY_TOP; y < BODY_TOP + b.cards.length * (CARD_H + CARD_GAP); y += 37) {
        const card = dragged(x, y);
        expect(run(boardCollision, big, "t0-0", card)).toBe(run(previous, big, "t0-0", card));
        compared++;
      }
    });
    expect(compared).toBeGreaterThan(1000);
  });
});
