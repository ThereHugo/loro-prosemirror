// Columns, with two people: a set of columns at the page's top level, each
// column a block that holds blocks, as an app lays blocks side by side
// (Savoir's specs/columns.md). Nothing in the binding is particular to them:
// a column is a block that holds blocks, as a list item is. These tests run
// what an app does with them through the binding, in both orders of peer
// id, with undo. With the blocks in a plain list a block moved into a column
// is created again there, so the cases that keep typing across a move are
// the tree's: `LORO_BLOCKS=tree pnpm test`.
import type { Node, Schema } from "prosemirror-model";
import { Schema as PmSchema } from "prosemirror-model";
import type { Transaction } from "prosemirror-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getBlockStore } from "../src";
import { connect, Replica, schema as base, settle } from "./replica";

const tree = getBlockStore() === "tree";

/** The replicas' schema, with a set of columns that only the page holds, and columns of blocks. */
const schema: Schema = new PmSchema({
  nodes: base.spec.nodes
    .update("doc", { content: "(block | columns)+" })
    .addBefore("text", "columns", { content: "column*", isolating: true })
    .addBefore("text", "column", { content: "block+", isolating: true }),
  marks: base.spec.marks,
});

const p = (text: string): Node =>
  schema.node("paragraph", null, text ? [schema.text(text)] : []);
const column = (...texts: string[]): Node =>
  schema.node("column", null, texts.map(p));
const set = (...columns: Node[]): Node => schema.node("columns", null, columns);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** The page in one line: a block by its text, a set as `[a,b|c]`. */
const layout = (doc: Node): string => {
  const out: string[] = [];
  doc.forEach((block) => {
    if (block.type.name !== "columns") {
      out.push(block.textContent);
      return;
    }
    const columns: string[] = [];
    block.forEach((each) => {
      const blocks: string[] = [];
      each.forEach((inner) => blocks.push(inner.textContent));
      columns.push(blocks.join(","));
    });
    out.push(`[${columns.join("|")}]`);
  });
  return out.join(" ");
};

/** Where the block that reads `text` starts. */
const at = (doc: Node, text: string): number => {
  let found: number | undefined;
  doc.descendants((node, pos) => {
    if (found === undefined && node.isTextblock && node.textContent === text) {
      found = pos;
    }
    return found === undefined;
  });
  if (found === undefined) {
    throw new Error(`no block ${text}`);
  }
  return found;
};

/** Where the column that holds the block reading `text` starts. */
const columnOf = (doc: Node, text: string): number =>
  doc.resolve(at(doc, text)).before(2);

/** Two people on `page`, peers in `order`, written by `a` first. */
const two = (page: Node[], order: readonly [bigint, bigint]) => {
  const a = new Replica("a", order[0], { schema });
  const b = new Replica("b", order[1], { schema });
  connect([a, b]);
  a.fill(...page);
  settle([a, b]);
  return [a, b] as const;
};

/** Both agree, each shows its Loro document: the page, as `layout`. */
const agree = (a: Replica, b: Replica): string => {
  settle([a, b]);
  a.check("agreed");
  b.check("agreed");
  expect(layout(b.state.doc)).toBe(layout(a.state.doc));
  return layout(a.state.doc);
};

const typeAtEnd = (who: Replica, text: string, more: string): void => {
  who.caretAt(at(who.state.doc, text) + 1 + text.length);
  who.type(more);
};

/** Moves the block reading `text` to `to` (a place in the page as it is), as the same node, as a drag does. */
const drag = (who: Replica, text: string, to: number): void => {
  const { doc } = who.state;
  const from = at(doc, text);
  const block = doc.nodeAt(from)!;
  const tr: Transaction = who.state.tr.delete(from, from + block.nodeSize);
  tr.insert(tr.mapping.map(to), block);
  who.dispatchMoving(block, tr);
};

const nothingSent = (a: Replica, b: Replica): void => {
  expect(a.outbox.get(b)).toEqual([]);
  expect(b.outbox.get(a)).toEqual([]);
};

describe.each([
  [11n, 12n],
  [12n, 11n],
] as const)("columns (peers %s and %s)", (...order) => {
  it.runIf(tree)(
    "keeps what one types in a block the other drags into a column, through undo and redo",
    () => {
      const [a, b] = two([p("X"), set(column("A"), column("B"))], order);
      drag(a, "X", at(a.state.doc, "B"));
      typeAtEnd(b, "X", "!");
      expect(agree(a, b)).toBe("[A|X!,B]");
      expect(a.undo()).toBe(true);
      expect(agree(a, b)).toBe("X! [A|B]");
      expect(a.redo()).toBe(true);
      expect(agree(a, b)).toBe("[A|X!,B]");
    },
  );

  it.runIf(tree)(
    "keeps what one types in a block the other drags out of a column, and from one column to another",
    () => {
      const [a, b] = two([set(column("A", "B"), column("C")), p("D")], order);
      drag(a, "B", at(a.state.doc, "C"));
      typeAtEnd(b, "B", "!");
      expect(agree(a, b)).toBe("[A|B!,C] D");
      drag(a, "B!", a.state.doc.content.size);
      typeAtEnd(b, "B!", "?");
      expect(agree(a, b)).toBe("[A|C] D B!?");
    },
  );

  it.runIf(tree)(
    "keeps what both type in two blocks one makes a set of, through undo",
    () => {
      const [a, b] = two([p("X"), p("Y")], order);
      const { doc } = a.state;
      const x = doc.child(0);
      const y = doc.child(1);
      const tr = a.state.tr.replaceWith(
        0,
        doc.content.size,
        set(schema.node("column", null, [y]), schema.node("column", null, [x])),
      );
      a.dispatchMovingAny(tr);
      typeAtEnd(b, "X", "!");
      typeAtEnd(b, "Y", "?");
      expect(agree(a, b)).toBe("[Y?|X!]");
      expect(a.undo()).toBe(true);
      expect(agree(a, b)).toBe("X! Y?");
    },
  );

  it.runIf(tree)(
    "lands a block both drag into two columns in one of them, the same for both",
    () => {
      const [a, b] = two([p("X"), set(column("A"), column("B"))], order);
      drag(a, "X", at(a.state.doc, "A"));
      drag(b, "X", at(b.state.doc, "B"));
      expect(["[X,A|B]", "[A|X,B]"]).toContain(agree(a, b));
    },
  );

  it("drops what one types in a column the other deletes", () => {
    const [a, b] = two([set(column("A"), column("B"), column("C"))], order);
    const col = columnOf(a.state.doc, "B");
    a.dispatch(a.state.tr.delete(col, col + a.state.doc.nodeAt(col)!.nodeSize));
    typeAtEnd(b, "B", "!");
    expect(agree(a, b)).toBe("[A|C]");
  });

  it.runIf(tree)(
    "puts back a block one drags into a column of the set the other deletes",
    () => {
      const [a, b] = two(
        [p("X"), set(column("A"), column("B")), p("Y")],
        order,
      );
      const { doc } = a.state;
      const start = doc.child(0).nodeSize;
      a.dispatch(a.state.tr.delete(start, start + doc.child(1).nodeSize));
      drag(b, "X", at(b.state.doc, "A"));
      expect(agree(a, b)).toBe("X Y");
    },
  );

  it("shows a set the two leave with one column as it is, and writes nothing for it", () => {
    const [a, b] = two([set(column("A"), column("B"), column("C"))], order);
    const colA = columnOf(a.state.doc, "A");
    a.dispatch(
      a.state.tr.delete(colA, colA + a.state.doc.nodeAt(colA)!.nodeSize),
    );
    const colB = columnOf(b.state.doc, "B");
    b.dispatch(
      b.state.tr.delete(colB, colB + b.state.doc.nodeAt(colB)!.nodeSize),
    );
    expect(agree(a, b)).toBe("[C]");
    nothingSent(a, b);
    typeAtEnd(a, "C", "!");
    expect(agree(a, b)).toBe("[C!]");
  });

  it("shows a set the two leave with no column, and a column left with no block, writing nothing", () => {
    const [a, b] = two([set(column("A", "B"), column("C")), p("D")], order);
    const delA = at(a.state.doc, "A");
    a.dispatch(a.state.tr.delete(delA, delA + 3));
    const delB = at(b.state.doc, "B");
    b.dispatch(b.state.tr.delete(delB, delB + 3));
    // The column left with nothing shows an empty paragraph, which no one writes.
    expect(agree(a, b)).toBe("[|C] D");
    nothingSent(a, b);
    // Typing there writes the paragraph, with what is typed.
    a.caretAt(at(a.state.doc, "") + 1);
    a.type("E");
    expect(agree(a, b)).toBe("[E|C] D");
    const colE = columnOf(a.state.doc, "E");
    a.dispatch(
      a.state.tr.delete(colE, colE + a.state.doc.nodeAt(colE)!.nodeSize),
    );
    const colC = columnOf(b.state.doc, "C");
    b.dispatch(
      b.state.tr.delete(colC, colC + b.state.doc.nodeAt(colC)!.nodeSize),
    );
    expect(agree(a, b)).toBe("[] D");
    nothingSent(a, b);
  });
});
