// A block that shows a view of a database, with two people: a block that
// holds nothing and stores three attributes, the notebook, the database's
// page and the view it shows, as an app puts a view among a page's blocks
// (Savoir's specs/databases.md, "In a page"). Nothing in the binding is
// particular to it: it is a leaf block with attributes, as a divider with
// attributes would be. These tests run what an app does with it through the
// binding, in both orders of peer id, with undo, and with an older version
// of the app that has no such block. Moving it while the other changes its
// view keeps the change only in the tree store (`LORO_BLOCKS=tree`); in a
// list the block, moved, is a new one, and keeps the view it had.
import type { Node, Schema } from "prosemirror-model";
import { Schema as PmSchema } from "prosemirror-model";
import { NodeSelection, TextSelection } from "prosemirror-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { connect, Replica, schema as base, settle } from "./replica";
import { byStore, storedShape } from "./utils";

/** The newer version's schema: the page's blocks and a view block. */
const schema: Schema = new PmSchema({
  nodes: base.spec.nodes.addBefore("text", "databaseView", {
    group: "block",
    atom: true,
    selectable: true,
    attrs: {
      notebook: { default: null },
      page: { default: null },
      view: { default: null },
    },
  }),
  marks: base.spec.marks,
});

const p = (text: string, on: Schema = schema): Node =>
  on.node("paragraph", null, text ? [on.text(text)] : []);
const view = (page: string, shows = "table"): Node =>
  schema.node("databaseView", { notebook: "nb", page, view: shows });

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** The page in one line: a block by its text, a view block as `<page:view>`. */
const layout = (doc: Node): string => {
  const out: string[] = [];
  doc.forEach((block) => {
    out.push(
      block.type.name === "databaseView"
        ? `<${String(block.attrs.page)}:${String(block.attrs.view)}>`
        : block.textContent,
    );
  });
  return out.join(" ");
};

/** Where the top-level block at `index` starts. */
const startOf = (doc: Node, index: number): number => {
  let pos = 0;
  for (let i = 0; i < index; i++) {
    pos += doc.child(i).nodeSize;
  }
  return pos;
};

/** Where the view block of `page` starts. */
const blockOf = (doc: Node, page: string): number => {
  let found: number | undefined;
  doc.forEach((block, offset) => {
    if (block.type.name === "databaseView" && block.attrs.page === page) {
      found = offset;
    }
  });
  if (found === undefined) {
    throw new Error(`no view block of ${page}`);
  }
  return found;
};

/** Where the text of the block reading `text` ends. */
const endOf = (doc: Node, text: string): number => {
  let found: number | undefined;
  doc.descendants((node, pos) => {
    if (found === undefined && node.isTextblock && node.textContent === text) {
      found = pos + 1 + node.content.size;
    }
    return found === undefined;
  });
  if (found === undefined) {
    throw new Error(`no block ${text}`);
  }
  return found;
};

/** Two people on `page`, peers in `order`, written by `a` first; `b` on `older` when given. */
const two = (
  page: Node[],
  order: readonly [bigint, bigint],
  older?: Schema,
) => {
  const a = new Replica("a", order[0], { schema });
  const b = new Replica("b", order[1], { schema: older ?? schema });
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
  who.caretAt(endOf(who.state.doc, text));
  who.type(more);
};

/** Puts a view block of `page` after the block reading `text`, as a menu does. */
const insertAfter = (who: Replica, text: string, block: Node): void => {
  const end = endOf(who.state.doc, text) + 1;
  who.dispatch(who.state.tr.insert(end, block));
};

/** Shows another view in the view block of `page`, as the block's view bar does. */
const showView = (who: Replica, page: string, shows: string): void => {
  const at = blockOf(who.state.doc, page);
  who.dispatch(who.state.tr.setNodeAttribute(at, "view", shows));
};

/** Selects the view block of `page` and deletes it, as Backspace on it does. */
const remove = (who: Replica, page: string): void => {
  const at = blockOf(who.state.doc, page);
  const tr = who.state.tr.setSelection(NodeSelection.create(who.state.doc, at));
  who.dispatch(tr.deleteSelection());
};

describe.each([
  [11n, 12n],
  [12n, 11n],
] as const)("a view block (peers %s and %s)", (...order) => {
  it("keeps a view block one inserts after a line the other types in, through undo and redo", () => {
    const [a, b] = two([p("one"), p("two")], order);
    insertAfter(a, "one", view("db"));
    typeAtEnd(b, "one", "!");
    expect(agree(a, b)).toBe("one! <db:table> two");
    expect(a.undo()).toBe(true);
    expect(agree(a, b)).toBe("one! two");
    expect(a.redo()).toBe(true);
    expect(agree(a, b)).toBe("one! <db:table> two");
  });

  it("keeps both view blocks two insert at one place, in the same order for both", () => {
    const [a, b] = two([p("one"), p("two")], order);
    insertAfter(a, "one", view("da"));
    insertAfter(b, "one", view("db"));
    // The lower peer id's first, in both stores.
    expect(agree(a, b)).toBe(
      order[0] < order[1]
        ? "one <da:table> <db:table> two"
        : "one <db:table> <da:table> two",
    );
    expect(a.undo()).toBe(true);
    expect(agree(a, b)).toBe("one <db:table> two");
  });

  it("keeps the view one shows in a block while the other types around it, through undo", () => {
    const [a, b] = two([p("one"), view("db"), p("two")], order);
    showView(a, "db", "board");
    typeAtEnd(b, "one", "!");
    typeAtEnd(b, "two", "?");
    expect(agree(a, b)).toBe("one! <db:board> two?");
    expect(a.undo()).toBe(true);
    expect(agree(a, b)).toBe("one! <db:table> two?");
    expect(a.redo()).toBe(true);
    expect(agree(a, b)).toBe("one! <db:board> two?");
  });

  it("shows one of two views both choose at the same moment in a block, the same for both, and writes it in place", () => {
    const [a, b] = two([p("one"), view("db"), p("two")], order);
    const before = a.containers();
    showView(a, "db", "board");
    showView(b, "db", "list");
    // Two writes of one attribute at one time: the higher peer id's is kept.
    expect(agree(a, b)).toBe(
      order[0] > order[1] ? "one <db:board> two" : "one <db:list> two",
    );
    // The same block, in its own container: the view is an attribute,
    // never a second block.
    expect(a.state.doc.childCount).toBe(3);
    expect(a.containers()).toEqual(before);
  });

  it("deletes a block one removes while the other chooses its view, and the undo brings it back for both", () => {
    const [a, b] = two([p("one"), view("db"), p("two")], order);
    remove(a, "db");
    showView(b, "db", "board");
    expect(agree(a, b)).toBe("one two");
    expect(a.undo()).toBe(true);
    // Back as one block. In a list the block brought back is a new one: the
    // view written on the deleted one is lost; the tree keeps it.
    expect(agree(a, b)).toBe(
      byStore("one <db:table> two", "one <db:board> two"),
    );
  });

  it("keeps a block one removes while the other types in the line before it, through undo", () => {
    const [a, b] = two([p("one"), view("db"), p("two")], order);
    remove(a, "db");
    typeAtEnd(b, "one", "!");
    expect(agree(a, b)).toBe("one! two");
    expect(a.undo()).toBe(true);
    expect(agree(a, b)).toBe("one! <db:table> two");
    expect(a.redo()).toBe(true);
    expect(agree(a, b)).toBe("one! two");
  });

  it("keeps two blocks of the same database side by side, each with its own view", () => {
    const [a, b] = two(
      [p("one"), view("db"), view("db", "board"), p("two")],
      order,
    );
    const first = startOf(a.state.doc, 1);
    a.dispatch(a.state.tr.setNodeAttribute(first, "view", "list"));
    typeAtEnd(b, "two", "!");
    expect(agree(a, b)).toBe("one <db:list> <db:board> two!");
  });

  it("keeps one block one moves while the other chooses its view, through undo; the view too in the tree store", () => {
    const [a, b] = two([view("db"), p("one"), p("two")], order);
    const blocks = (): number => {
      let count = 0;
      a.state.doc.forEach((block) => {
        if (block.type.name === "databaseView") count++;
      });
      return count;
    };
    a.move(0, 2);
    showView(b, "db", "board");
    // In a list, a move is a new block: the view chosen on the old one is lost.
    const moved = byStore("one two <db:table>", "one two <db:board>");
    expect(agree(a, b)).toBe(moved);
    expect(blocks()).toBe(1);
    expect(a.undo()).toBe(true);
    expect(agree(a, b)).toBe(
      byStore("<db:table> one two", "<db:board> one two"),
    );
    expect(blocks()).toBe(1);
  });
});

describe.each([
  ["the older version has the lower peer id", 12n, 11n],
  ["the newer version has the lower peer id", 11n, 12n],
] as const)("an older version with no view block (%s)", (_, newer, older) => {
  it("keeps the block when it types before and after it, and when it deletes everything it sees", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const [a, b] = two([p("one"), view("db"), p("two")], [newer, older], base);
    expect(b.text).toBe("one\ntwo");
    typeAtEnd(b, "one", "!");
    typeAtEnd(b, "two", "?");
    expect(agree0(a, b)).toBe("one! <db:table> two?");
    // Everything it sees, deleted: what it cannot see stays.
    b.dispatch(
      b.state.tr
        .setSelection(
          TextSelection.create(b.state.doc, 1, b.state.doc.content.size - 1),
        )
        .deleteSelection(),
    );
    // One empty line, then the block, once.
    expect(agree0(a, b)).toBe(" <db:table>");
    expect(b.undo()).toBe(true);
    expect(agree0(a, b)).toBe("one! <db:table> two?");
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it("keeps the view the newer one chooses while it types", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const [a, b] = two([p("one"), view("db"), p("two")], [newer, older], base);
    showView(a, "db", "board");
    typeAtEnd(b, "two", "!");
    expect(agree0(a, b)).toBe("one <db:board> two!");
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });
});

/** Both agree on what is stored; the newer one's page, as `layout`, and the older one's without the block. */
function agree0(a: Replica, b: Replica): string {
  settle([a, b]);
  a.check("agreed");
  b.check("agreed");
  expect(storedShape(b.doc.getMap("doc"))).toEqual(
    storedShape(a.doc.getMap("doc")),
  );
  const shown = layout(a.state.doc);
  expect(layout(b.state.doc)).toBe(
    shown
      .split(" ")
      .filter((part) => !part.startsWith("<"))
      .join(" "),
  );
  return shown;
}
