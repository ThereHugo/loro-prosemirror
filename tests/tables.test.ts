// Tables, with two people: a table holds rows, its first row is its header,
// and each header cell is a column by an id of its own, which every other
// cell names (Savoir's specs/tables.md). A row is drawn in its header's
// order, with an empty cell where it has none for a column, written only
// once someone types in it; a cell that names no column of the header is
// drawn after the last column. These tests run what an app does with a
// table through the binding, in both orders of peer id, with undo, in every
// store.
import type { Node } from "prosemirror-model";
import { Schema } from "prosemirror-model";
import { TextSelection } from "prosemirror-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getBlockStore, readKids } from "../src";
import { connect, Replica, schema as base, settle } from "./replica";

const tree = getBlockStore() === "tree";

/** The replicas' schema, with a table's four nodes as an app has them. */
const schema: Schema = new Schema({
  nodes: base.spec.nodes
    .addBefore("text", "table", {
      group: "block",
      content: "tableRow+",
      isolating: true,
      tableRole: "table",
    })
    .addBefore("text", "tableRow", {
      content: "(tableHeader | tableCell)*",
      tableRole: "row",
    })
    .addBefore("text", "tableHeader", {
      content: "inline*",
      attrs: { column: { default: null }, align: { default: null } },
      isolating: true,
      tableRole: "header_cell",
    })
    .addBefore("text", "tableCell", {
      content: "inline*",
      attrs: { column: { default: null } },
      isolating: true,
      tableRole: "cell",
    }),
  marks: base.spec.marks,
});

const p = (text: string): Node =>
  schema.node("paragraph", null, text ? [schema.text(text)] : []);
const text = (value: string) => (value ? [schema.text(value)] : []);

/** A table whose columns are `c0`, `c1`…, with `header`'s texts, and rows of texts. */
const table = (header: string[], ...rows: string[][]): Node =>
  schema.node("table", null, [
    schema.node(
      "tableRow",
      null,
      header.map((each, c) =>
        schema.node("tableHeader", { column: `c${c}` }, text(each)),
      ),
    ),
    ...rows.map((row) =>
      schema.node(
        "tableRow",
        null,
        row.map((each, c) =>
          schema.node("tableCell", { column: `c${c}` }, text(each)),
        ),
      ),
    ),
  ]);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** Where the table starts: the page's first block. */
const TABLE = 0;

/** The table in one line: rows by `|`, cells by `,`, a cell drawn after the last column with `*`. */
const layout = (doc: Node): string => {
  const node = doc.child(TABLE);
  const columns = node.firstChild!.childCount;
  const rows: string[] = [];
  node.forEach((row) => {
    const cells: string[] = [];
    row.forEach((cell, _offset, index) =>
      cells.push(`${index >= columns ? "*" : ""}${cell.textContent}`),
    );
    rows.push(cells.join(","));
  });
  return rows.join("|");
};

/** Where row `r` of the table starts (the header is row 0). */
const rowAt = (doc: Node, r: number): number => {
  const node = doc.child(TABLE);
  let pos = 1;
  for (let i = 0; i < r; i++) {
    pos += node.child(i).nodeSize;
  }
  return pos;
};

/** Where the cell of row `r` drawn at index `c` starts. */
const cellAt = (doc: Node, r: number, c: number): number => {
  const row = doc.nodeAt(rowAt(doc, r))!;
  let pos = rowAt(doc, r) + 1;
  for (let i = 0; i < c; i++) {
    pos += row.child(i).nodeSize;
  }
  return pos;
};

/** Two people on `page`, peers in `order`, written by `a` first. */
const two = (page: Node[], order: readonly [bigint, bigint]) => {
  const a = new Replica("a", order[0], { schema });
  const b = new Replica("b", order[1], { schema });
  connect([a, b]);
  a.fill(...page);
  settle([a, b]);
  return [a, b] as const;
};

/** Both agree, each shows its Loro document: the table, as `layout`. */
const agree = (a: Replica, b: Replica): string => {
  settle([a, b]);
  a.check("agreed");
  b.check("agreed");
  expect(layout(b.state.doc)).toBe(layout(a.state.doc));
  return layout(a.state.doc);
};

const nothingSent = (a: Replica, b: Replica): void => {
  expect(a.outbox.get(b)).toEqual([]);
  expect(b.outbox.get(a)).toEqual([]);
};

/** Types `more` at the end of the cell of row `r` drawn at `c`. */
const typeIn = (who: Replica, r: number, c: number, more: string): void => {
  const at = cellAt(who.state.doc, r, c);
  who.caretAt(at + 1 + who.state.doc.nodeAt(at)!.content.size);
  who.type(more);
};

/** A row added after row `after`, with a cell for each column of the header. */
const addRow = (who: Replica, after: number, ...texts: string[]): void => {
  const { doc } = who.state;
  const header = doc.child(TABLE).firstChild!;
  const cells: Node[] = [];
  header.forEach((cell, _offset, c) =>
    cells.push(
      schema.node(
        "tableCell",
        { column: cell.attrs.column },
        text(texts[c] ?? ""),
      ),
    ),
  );
  const at = rowAt(doc, after) + doc.child(TABLE).child(after).nodeSize;
  who.dispatch(who.state.tr.insert(at, schema.node("tableRow", null, cells)));
};

/** A column `id` added at index `c` of every row. */
const addColumn = (who: Replica, c: number, id: string, title: string) => {
  const tr = who.state.tr;
  const node = tr.doc.child(TABLE);
  // From the last row, so that each place still holds.
  for (let r = node.childCount - 1; r >= 0; r--) {
    const cell =
      r === 0
        ? schema.node("tableHeader", { column: id }, text(title))
        : schema.node("tableCell", { column: id });
    tr.insert(cellAt(tr.doc, r, c), cell);
  }
  who.dispatch(tr);
};

/** The column drawn at index `c` deleted from every row. */
const deleteColumn = (who: Replica, c: number): void => {
  const tr = who.state.tr;
  const node = tr.doc.child(TABLE);
  for (let r = node.childCount - 1; r >= 0; r--) {
    const at = cellAt(tr.doc, r, c);
    tr.delete(at, at + tr.doc.nodeAt(at)!.nodeSize);
  }
  who.dispatch(tr);
};

/** The column drawn at `from` moved to index `to`, in every row, its cells as the same nodes. */
const moveColumn = (who: Replica, from: number, to: number): void => {
  const tr = who.state.tr;
  const node = tr.doc.child(TABLE);
  for (let r = node.childCount - 1; r >= 0; r--) {
    const at = cellAt(tr.doc, r, from);
    const cell = tr.doc.nodeAt(at)!;
    tr.delete(at, at + cell.nodeSize);
    tr.insert(cellAt(tr.doc, r, to), cell);
  }
  who.dispatchMovingAny(tr);
};

/** Row `r` deleted. */
const deleteRow = (who: Replica, r: number): void => {
  const at = rowAt(who.state.doc, r);
  who.dispatch(
    who.state.tr.delete(at, at + who.state.doc.nodeAt(at)!.nodeSize),
  );
};

/** Row `from` moved to index `to` of the table without it, as the same node. */
const moveRow = (who: Replica, from: number, to: number): void => {
  const { doc } = who.state;
  const at = rowAt(doc, from);
  const row = doc.nodeAt(at)!;
  const tr = who.state.tr.delete(at, at + row.nodeSize);
  tr.insert(rowAt(tr.doc, to), row);
  who.dispatchMoving(row, tr);
};

/** The cells of each row as Loro has them, by the column each names. */
const stored = (who: Replica): string[][] => {
  const page = readKids(who.doc.getMap("doc"), true)!;
  const node = page.toArray()[TABLE];
  const rows = readKids(node, true)!.toArray();
  return rows.map((row) =>
    (readKids(row, true)?.toArray() ?? []).map((cell) =>
      String(
        (cell as { get(key: string): any }).get("attributes")?.get("column"),
      ),
    ),
  );
};

it("opens a page whose row has no cell for a column, draws an empty one and writes nothing", () => {
  const [a, b] = two([table(["A", "B"], ["1", "2"])], [11n, 12n]);
  addColumn(a, 1, "n", "N");
  addRow(b, 1, "3", "4");
  settle([a, b]);
  const version = a.doc.version().toJSON();
  const c = new Replica("c", 13n, {
    schema,
    from: a.doc.export({ mode: "snapshot" }),
  });
  expect(layout(c.state.doc)).toBe("A,N,B|1,,2|3,,4");
  c.check("opened");
  expect(c.doc.version().toJSON()).toEqual(version);
  // Typing elsewhere writes the cell typed in, and no empty one.
  c.caretAt(cellAt(c.state.doc, 2, 0) + 2);
  c.type("!");
  const page = readKids(c.doc.getMap("doc"), true)!.toArray()[TABLE];
  const rows = readKids(page, true)!.toArray();
  expect(readKids(rows[2], true)!.length).toBe(2);
  c.check("typed");
});

describe.each([
  [11n, 12n],
  [12n, 11n],
] as const)("tables (peers %s and %s)", (...order) => {
  it("draws a row added while a column is added with an empty cell there, written only when typed in", () => {
    const [a, b] = two([table(["A", "B"], ["1", "2"]), p("")], order);
    addColumn(a, 1, "n", "N");
    addRow(b, 1, "3", "4");
    expect(agree(a, b)).toBe("A,N,B|1,,2|3,,4");
    nothingSent(a, b);
    expect(stored(a)[2]).toEqual(["c0", "c1"]);
    // Typing in the empty cell writes that one cell, naming its column.
    typeIn(b, 2, 1, "x");
    expect(agree(a, b)).toBe("A,N,B|1,,2|3,x,4");
    expect(stored(a)[2]).toEqual(["c0", "c1", "n"]);
    nothingSent(a, b);
    // Undo, one step each.
    expect(b.undo()).toBe(true);
    expect(agree(a, b)).toBe("A,N,B|1,,2|3,,4");
    expect(a.undo()).toBe(true);
    expect(agree(a, b)).toBe("A,B|1,2|3,4");
    expect(b.undo()).toBe(true);
    expect(agree(a, b)).toBe("A,B|1,2");
  });

  it("draws a row added while a column moves in the new order, and writes one move", () => {
    const [a, b] = two([table(["A", "B", "C"], ["1", "2", "3"])], order);
    moveColumn(a, 0, 2);
    addRow(b, 1, "4", "5", "6");
    expect(agree(a, b)).toBe("B,C,A|2,3,1|5,6,4");
    nothingSent(a, b);
    // The cells of no row moved.
    expect(stored(a).slice(1)).toEqual([
      ["c0", "c1", "c2"],
      ["c0", "c1", "c2"],
    ]);
    expect(a.undo()).toBe(true);
    expect(agree(a, b)).toBe("A,B,C|1,2,3|4,5,6");
  });

  it("draws the cell of a column deleted while a row is added after the last column, and brings it back with undo", () => {
    const [a, b] = two([table(["A", "B", "C"], ["1", "2", "3"])], order);
    deleteColumn(a, 1);
    addRow(b, 1, "4", "5", "6");
    expect(agree(a, b)).toBe("A,C|1,3|4,6,*5");
    nothingSent(a, b);
    expect(a.undo()).toBe(true);
    expect(agree(a, b)).toBe("A,B,C|1,2,3|4,5,6");
  });

  it("deletes a cell drawn after the last column, and nothing else", () => {
    const [a, b] = two([table(["A", "B"], ["1", "2"])], order);
    deleteColumn(a, 1);
    addRow(b, 1, "3", "4");
    expect(agree(a, b)).toBe("A|1|3,*4");
    const at = cellAt(a.state.doc, 2, 1);
    a.dispatch(a.state.tr.delete(at, at + a.state.doc.nodeAt(at)!.nodeSize));
    expect(agree(a, b)).toBe("A|1|3");
    expect(stored(b)[2]).toEqual(["c0"]);
  });

  it("keeps a cell that names no column one cell when both type in it, in its place", () => {
    const loose = schema.node("table", null, [
      schema.node("tableRow", null, [
        schema.node("tableHeader", { column: "c0" }, text("A")),
      ]),
      schema.node("tableRow", null, [
        schema.node("tableCell", { column: "c0" }, text("1")),
        schema.node("tableCell", null, text("s")),
        schema.node("tableCell", null, text("t")),
      ]),
    ]);
    const [a, b] = two([loose, p("")], order);
    expect(agree(a, b)).toBe("A|1,*s,*t");
    typeIn(a, 1, 1, "a");
    typeIn(b, 1, 1, "b");
    const both = agree(a, b);
    expect(["A|1,*sab,*t", "A|1,*sba,*t"]).toContain(both);
    expect(stored(a)[1]).toHaveLength(3);
    nothingSent(a, b);
  });

  it("drops what one types in a cell of a row the other deletes, and undo brings both back", () => {
    const [a, b] = two([table(["A", "B"], ["1", "2"], ["3", "4"])], order);
    deleteRow(a, 1);
    typeIn(b, 1, 0, "!");
    expect(agree(a, b)).toBe("A,B|3,4");
    // A row deleted from a plain list comes back as a new container, without it.
    expect(a.undo()).toBe(true);
    expect(agree(a, b)).toBe(tree ? "A,B|1!,2|3,4" : "A,B|1,2|3,4");
  });

  it("keeps each cell's text in its cell when one deletes a row and types in the next in one change, after a column moved", () => {
    const [a, b] = two([table(["A", "B"], ["1", "2"], ["3", "4"])], order);
    moveColumn(a, 1, 0);
    typeIn(b, 1, 0, "!");
    const { doc } = a.state;
    const at = rowAt(doc, 1);
    const tr = a.state.tr.delete(at, at + doc.nodeAt(at)!.nodeSize);
    const cell = cellAt(tr.doc, 1, 1);
    tr.insertText("?", cell + 1 + tr.doc.nodeAt(cell)!.content.size);
    a.dispatch(tr);
    expect(agree(a, b)).toBe("B,A|4,3?");
  });

  it("keeps what one types in a cell of a column the other moves", () => {
    const [a, b] = two([table(["A", "B", "C"], ["1", "2", "3"])], order);
    moveColumn(a, 0, 2);
    typeIn(b, 1, 0, "!");
    typeIn(b, 0, 0, "?");
    // A header cell moved in a plain list is written again, without it.
    expect(agree(a, b)).toBe(tree ? "B,C,A?|2,3,1!" : "B,C,A|2,3,1!");
    expect(a.undo()).toBe(true);
    expect(agree(a, b)).toBe(tree ? "A?,B,C|1!,2,3" : "A,B,C|1!,2,3");
  });

  it("drops what one types in a cell of a column the other deletes, and undo brings it back typed", () => {
    const [a, b] = two([table(["A", "B"], ["1", "2"])], order);
    deleteColumn(a, 1);
    typeIn(b, 1, 1, "!");
    expect(agree(a, b)).toBe("A|1");
    expect(a.undo()).toBe(true);
    // From a plain list the cell comes back as a new container, without it.
    expect(agree(a, b)).toBe(tree ? "A,B|1,2!" : "A,B|1,2");
  });

  it("keeps both cells two people type in one drawn empty cell, the first in the row in the column, the same for both", () => {
    const [a, b] = two([table(["A", "B"], ["1", "2"])], order);
    addColumn(a, 2, "n", "N");
    addRow(b, 1, "3", "4");
    expect(agree(a, b)).toBe("A,B,N|1,2,|3,4,");
    typeIn(a, 2, 2, "x");
    typeIn(b, 2, 2, "y");
    const both = agree(a, b);
    expect(["A,B,N|1,2,|3,4,x,*y", "A,B,N|1,2,|3,4,y,*x"]).toContain(both);
    nothingSent(a, b);
    // Each undoes their own: the other's cell takes the column.
    expect(a.undo()).toBe(true);
    expect(agree(a, b)).toBe("A,B,N|1,2,|3,4,y");
  });

  it("keeps a row moved with what the other types in it", () => {
    const [a, b] = two(
      [table(["A", "B"], ["1", "2"], ["3", "4"], ["5", "6"])],
      order,
    );
    moveRow(a, 1, 3);
    typeIn(b, 1, 1, "!");
    // A row moved in a plain list is written again: typing in it then is lost.
    expect(agree(a, b)).toBe(tree ? "A,B|3,4|5,6|1,2!" : "A,B|3,4|5,6|1,2");
    expect(a.undo()).toBe(true);
    expect(agree(a, b)).toBe(tree ? "A,B|1,2!|3,4|5,6" : "A,B|1,2|3,4|5,6");
  });

  it("adds two columns both add at one place, and rows added by both", () => {
    const [a, b] = two([table(["A"], ["1"])], order);
    addColumn(a, 1, "x", "X");
    addColumn(b, 1, "y", "Y");
    addRow(a, 1, "2", "x");
    addRow(b, 1, "3", "y");
    const both = agree(a, b);
    expect(both.split("|")[0]).toMatch(/^A,(X,Y|Y,X)$/);
    // Each row has a cell under each column, empty where it had none.
    for (const row of both.split("|").slice(1)) {
      expect(row.split(",")).toHaveLength(3);
    }
    nothingSent(a, b);
  });

  it("moves a column back and forth through undo and redo while the other types in it", () => {
    const [a, b] = two([table(["A", "B"], ["1", "2"])], order);
    moveColumn(a, 1, 0);
    expect(agree(a, b)).toBe("B,A|2,1");
    typeIn(b, 1, 0, "!");
    expect(agree(a, b)).toBe("B,A|2!,1");
    expect(a.undo()).toBe(true);
    expect(agree(a, b)).toBe("A,B|1,2!");
    expect(a.redo()).toBe(true);
    expect(agree(a, b)).toBe("B,A|2!,1");
  });

  it("puts the caret back in a cell of a row drawn in another order, after an undo", () => {
    const [a, b] = two([table(["A", "B", "C"], ["1", "2", "3"])], order);
    moveColumn(b, 2, 0);
    expect(agree(a, b)).toBe("C,A,B|3,1,2");
    // `a` types in the cell drawn first, the third of its row in Loro.
    typeIn(a, 1, 0, "!");
    expect(agree(a, b)).toBe("C,A,B|3!,1,2");
    a.caretAt(cellAt(a.state.doc, 1, 1) + 1);
    expect(a.undo()).toBe(true);
    expect(agree(a, b)).toBe("C,A,B|3,1,2");
    const { selection } = a.state;
    expect(selection).toBeInstanceOf(TextSelection);
    const $from = a.state.doc.resolve(selection.from);
    expect($from.parent.attrs.column).toBe("c2");
    expect($from.parentOffset).toBe(1);
  });
});

// A table of 1,000 cells (10 columns, a header and 99 rows), with ids as
// long as an app's (11 characters): the page's size, and how long the
// binding takes to show someone else's change, from the import to the
// editor's state. Printed, and held to a loose bound that only a binding
// reading the whole table for each change would pass over.
/** The real clock, taken before the fake timers stand in for it. */
const clock = performance.now.bind(performance);

describe("a table of 1,000 cells", () => {
  const id = (c: number) => `col${c}`.padStart(11, "x");
  const big = (): Node =>
    schema.node(
      "table",
      null,
      Array.from({ length: 100 }, (_, r) =>
        schema.node(
          "tableRow",
          null,
          Array.from({ length: 10 }, (_, c) =>
            r === 0
              ? schema.node("tableHeader", { column: id(c) }, text(`H${c}`))
              : schema.node("tableCell", { column: id(c) }, text(`${r}.${c}`)),
          ),
        ),
      ),
    );

  /** How long `b` takes to take in what `a` sent: the median of `runs`. */
  const shown = (a: Replica, b: Replica, change: () => void, runs = 7) => {
    const times: number[] = [];
    for (let k = 0; k < runs; k++) {
      change();
      vi.runAllTimers();
      expect(a.outbox.get(b)!.length).toBeGreaterThan(0);
      const start = clock();
      b.receive(a, 1e9);
      times.push(clock() - start);
    }
    times.sort((x, y) => x - y);
    return times[Math.floor(runs / 2)];
  };

  it("is measured for size and for the time to show someone else's change", () => {
    const [a, b] = two([big(), p("")], [11n, 12n]);
    const size = a.doc.export({ mode: "snapshot" }).length;
    const typed = shown(a, b, () => typeIn(a, 50, 5, "x"));
    const row = shown(a, b, () => addRow(a, 50, "n"));
    const moved = shown(a, b, () => moveColumn(a, 0, 9), 3);
    const added = shown(
      a,
      b,
      () => addColumn(a, 0, `n${Math.random()}`, "N"),
      3,
    );
    agree(a, b);
    console.log(
      `${getBlockStore()} store: ${(size / 1000).toFixed(1)} kB; shown: a character ${typed.toFixed(2)} ms, a row ${row.toFixed(2)} ms, a column moved ${moved.toFixed(2)} ms, a column added ${added.toFixed(2)} ms`,
    );
    expect(typed).toBeLessThan(50);
  });
});
