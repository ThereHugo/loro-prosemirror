// Lists, with two people: a block put into a list, an item indented and
// taken out again, through the commands an editor runs. With the blocks in a
// plain list each of these creates the block again; in a tree the block is
// moved. Run both ways: `pnpm test` and `LORO_BLOCKS=tree pnpm test`.
import { joinBackward, splitBlock } from "prosemirror-commands";
import { LoroDoc, type LoroEventBatch, LoroTree } from "loro-crdt";
import type { Node } from "prosemirror-model";
import {
  liftListItem,
  sinkListItem,
  splitListItem,
  wrapInList,
} from "prosemirror-schema-list";
import {
  type Command,
  EditorState,
  TextSelection,
  type Transaction,
} from "prosemirror-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getBlockStore, setBlockStore } from "../src";
import {
  clearChangedNodes,
  createNodeFromLoroObj,
  updateLoroToPmState,
  type LoroDocType,
  type LoroNode,
  type LoroNodeMapping,
} from "../src/lib";
import { WEAK_NODE_TO_LORO_CONTAINER_MAPPING } from "../src/lib";
import {
  connect,
  item,
  p,
  pair,
  random,
  Replica,
  schema,
  settle,
} from "./replica";
import { storedShape } from "./utils";

const tree = getBlockStore() === "tree";
const { bulletList, listItem } = schema.nodes;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** The textblock that reads `text`, and where its content starts. */
const find = (replica: Replica, text: string): { node: Node; pos: number } => {
  let found: { node: Node; pos: number } | null = null;
  replica.state.doc.descendants((node, pos) => {
    if (node.isTextblock && node.textContent === text) {
      found = { node, pos: pos + 1 };
    }
    return found == null;
  });
  if (found == null) {
    throw new Error(`${replica.name} has no block "${text}"`);
  }
  return found;
};

const containerOf = (replica: Replica, text: string) =>
  WEAK_NODE_TO_LORO_CONTAINER_MAPPING.get(find(replica, text).node);

/** Put the caret at the end of the block that reads `text`, and run a command. */
const run = (replica: Replica, text: string, command: Command): boolean => {
  const { node, pos } = find(replica, text);
  replica.caretAt(pos + node.content.size);
  return command(replica.state, (tr) => replica.dispatch(tr));
};

const typeIn = (replica: Replica, text: string, more: string) => {
  const { node, pos } = find(replica, text);
  replica.caretAt(pos + node.content.size);
  replica.type(more);
};

const list = (...texts: string[]): Node =>
  schema.node("bulletList", null, texts.map(item));

const agree = (replicas: Replica[], where: string) => {
  settle(replicas);
  for (const replica of replicas) {
    replica.check(where);
    expect(replica.state.doc.toJSON(), where).toEqual(
      replicas[0].state.doc.toJSON(),
    );
    expect(storedShape(replica.doc.getMap("doc")), where).toEqual(
      storedShape(replicas[0].doc.getMap("doc")),
    );
  }
};

/** A page as one line: `-` before an item for each level, `|` between blocks. */
const outline = (replica: Replica): string => {
  const out: string[] = [];
  const walk = (node: Node, depth: number) => {
    node.forEach((child) => {
      if (child.isTextblock) {
        out.push(`${"-".repeat(depth)}${child.textContent}`);
      } else {
        walk(child, depth + (child.type === bulletList ? 1 : 0));
      }
    });
  };
  walk(replica.state.doc, 0);
  return out.join(" | ");
};

const orders: [bigint, bigint][] = [
  [11n, 12n],
  [12n, 11n],
];

describe.each(orders)("a block and a list (peers %s and %s)", (pa, pb) => {
  const cases: {
    name: string;
    page: () => Node[];
    block: string;
    act: Command;
    after: string;
  }[] = [
    {
      name: "puts it into a list",
      page: () => [p("alpha"), p("bravo"), p("charlie")],
      block: "bravo",
      act: wrapInList(bulletList),
      after: "alpha | -bravo-B | charlie",
    },
    {
      name: "indents its item",
      page: () => [list("alpha", "bravo", "charlie")],
      block: "bravo",
      act: sinkListItem(listItem),
      after: "-alpha | --bravo-B | -charlie",
    },
    {
      name: "takes its item out of the list",
      page: () => [list("alpha", "bravo", "charlie")],
      block: "bravo",
      act: liftListItem(listItem),
      after: "-alpha | bravo-B | -charlie",
    },
  ];

  for (const c of cases) {
    it(`keeps what one types in a block when the other ${c.name}, at the same moment`, () => {
      const [a, b] = pair(pa, pb);
      a.fill(...c.page());
      settle([a, b]);
      const before = containerOf(a, c.block);
      expect(run(a, c.block, c.act)).toBe(true);
      typeIn(b, c.block, "-B");
      agree([a, b], c.name);
      if (tree) {
        expect(outline(a)).toBe(c.after);
        expect(containerOf(a, `${c.block}-B`)).toBe(before);
      } else {
        // The block was created again: the typing went with the old one.
        expect(outline(a)).toBe(c.after.replace("-B", ""));
      }
    });

    it(`keeps it when the one who ${c.name} undoes that, and redoes it`, () => {
      const [a, b] = pair(pa, pb);
      a.fill(...c.page());
      settle([a, b]);
      const start = outline(a);
      expect(run(a, c.block, c.act)).toBe(true);
      settle([a, b]);
      typeIn(b, c.block, "-B");
      settle([a, b]);
      expect(a.undo()).toBe(true);
      agree([a, b], "after the undo");
      if (tree) {
        expect(outline(a)).toBe(start.replace(c.block, `${c.block}-B`));
      }
      expect(a.redo()).toBe(true);
      agree([a, b], "after the redo");
      if (tree) {
        expect(outline(a)).toBe(c.after);
      }
    });
  }

  it("indents an item once when both indent it at the same moment", () => {
    const [a, b] = pair(pa, pb);
    a.fill(list("alpha", "bravo", "charlie"));
    settle([a, b]);
    expect(run(a, "bravo", sinkListItem(listItem))).toBe(true);
    expect(run(b, "bravo", sinkListItem(listItem))).toBe(true);
    agree([a, b], "both indented");
    console.info(`BOTH INDENT (${getBlockStore()}): ${outline(a)}`);
    if (tree) {
      expect(outline(a).split("bravo").length - 1).toBe(1);
    }
  });

  it("says what is left when one indents an item under another that the other deletes at the same moment", () => {
    const [a, b] = pair(pa, pb);
    a.fill(list("alpha", "bravo", "charlie"));
    settle([a, b]);
    expect(run(a, "bravo", sinkListItem(listItem))).toBe(true);
    // b deletes the whole first item.
    const first = b.state.doc.child(0).child(0);
    b.dispatch(b.state.tr.delete(1, 1 + first.nodeSize));
    agree([a, b], "indented under a deleted item");
    console.info(`INDENT UNDER DELETED (${getBlockStore()}): ${outline(a)}`);
  });

  it("keeps the sub-item that one adds under an item while the other indents that item", () => {
    const [a, b] = pair(pa, pb);
    a.fill(
      list("alpha"),
      schema.node("bulletList", null, [
        item("first"),
        schema.node("listItem", null, [p("top"), list("sub1")]),
      ]),
    );
    settle([a, b]);
    expect(run(a, "top", sinkListItem(listItem))).toBe(true);
    expect(run(b, "sub1", splitListItem(listItem))).toBe(true);
    b.type("sub2");
    agree([a, b], "a sub-item added under an item being indented");
    console.info(`SUB-ITEM ADDED (${getBlockStore()}): ${outline(a)}`);
    if (tree) {
      expect(outline(a)).toContain("--top | ---sub1 | ---sub2");
    }
  });
});

describe("random sessions with lists", () => {
  it("stays equal to the Loro document and converges, over 200 sessions", () => {
    const tally: Record<string, number> = {};
    const count = (what: string) => {
      tally[what] = (tally[what] ?? 0) + 1;
    };
    for (let seed = 1; seed <= 200; seed++) {
      const rnd = random(seed);
      const people = ["a", "b", "c"].map(
        (name, i) => new Replica(name, BigInt(seed) * 8n + BigInt(2 + i)),
      );
      connect(people);
      people[0].fill(p("one"), list("two", "three"), p("four"));
      settle(people);
      let word = 0;
      for (let step = 0; step < 60; step++) {
        const who = people[rnd.below(people.length)];
        const carets = who.carets();
        const here = () => who.caretAt(carets[rnd.below(carets.length)]);
        const command = (name: string, cmd: Command) => {
          here();
          count(cmd(who.state, (tr) => who.dispatch(tr)) ? name : `no ${name}`);
        };
        const roll = rnd.below(100);
        if (roll < 30) {
          here();
          who.type(`w${word++} `);
          count("type");
        } else if (roll < 38) {
          command("wrap in a list", wrapInList(bulletList));
        } else if (roll < 48) {
          command("indent", sinkListItem(listItem));
        } else if (roll < 58) {
          command("outdent", liftListItem(listItem));
        } else if (roll < 64) {
          here();
          const split = splitListItem(listItem);
          const done =
            split(who.state, (tr) => who.dispatch(tr)) ||
            splitBlock(who.state, (tr) => who.dispatch(tr));
          count(done ? "enter" : "no enter");
        } else if (roll < 68) {
          command("backspace at a start", joinBackward);
        } else if (roll < 76) {
          count(who.undo() ? "undo" : "nothing to undo");
        } else if (roll < 80) {
          count(who.redo() ? "redo" : "nothing to redo");
        } else {
          const from = people[rnd.below(people.length)];
          if (from !== who) {
            who.receive(from, 1 + rnd.below(3));
            count("receive");
          }
        }
        who.check(`seed ${seed}, step ${step}`);
      }
      agree(people, `seed ${seed}, at the end`);
    }
    console.info(`TALLY (${getBlockStore()}) ${JSON.stringify(tally)}`);
  });
});

// The same, with what a drag does: a block put at another place as the very
// node it is (a copy), a block deleted and put elsewhere in one change (a
// move), and a block deleted.
describe("random sessions with copies, moves and deletions", () => {
  /** Every block, list and item of the page, with where it starts. */
  const blocksOf = (replica: Replica): { node: Node; pos: number }[] => {
    const out: { node: Node; pos: number }[] = [];
    replica.state.doc.descendants((node, pos) => {
      if (node.isInline) {
        return false;
      }
      out.push({ node, pos });
      return true;
    });
    return out;
  };

  /** Dispatches the change if the page it gives is one the schema takes. */
  const attempt = (
    replica: Replica,
    build: (tr: Transaction) => Transaction,
    /** The block the change moves, if it moves one. */
    moving?: Node,
  ): boolean => {
    let tr: Transaction;
    try {
      tr = build(replica.state.tr);
      tr.doc.check();
    } catch {
      return false;
    }
    if (!tr.docChanged || tr.doc.childCount === 0) {
      return false;
    }
    if (moving != null && tree) {
      replica.dispatchMoving(moving, tr);
    } else if (moving != null) {
      replica.dispatchMovingAny(tr);
    } else {
      replica.dispatch(tr);
    }
    return true;
  };

  const sessions = Number(process.env.SESSIONS ?? 150);
  for (const undo of [false, true]) {
    it(`stays equal to the Loro document and converges, over ${sessions} sessions${undo ? " with undo and redo" : ""}`, () => {
      const tally: Record<string, number> = {};
      const count = (what: string) => {
        tally[what] = (tally[what] ?? 0) + 1;
      };
      for (let seed = Number(process.env.SEED ?? 1); seed <= sessions; seed++) {
        const rnd = random(seed);
        const people = ["a", "b"].map(
          (name, i) => new Replica(name, BigInt(seed) * 8n + BigInt(2 + i)),
        );
        connect(people);
        people[0].fill(p("one"), list("two", "three"), p("four"));
        settle(people);
        let word = 0;
        for (let step = 0; step < 50; step++) {
          const who = people[rnd.below(people.length)];
          const carets = who.carets();
          const here = () => who.caretAt(carets[rnd.below(carets.length)]);
          const command = (name: string, cmd: Command) => {
            here();
            count(
              cmd(who.state, (tr) => who.dispatch(tr)) ? name : `no ${name}`,
            );
          };
          const all = blocksOf(who);
          const one = all[rnd.below(all.length)];
          const other = all[rnd.below(all.length)];
          const target =
            other.pos + (rnd.below(2) === 0 ? 0 : other.node.nodeSize);
          const roll = rnd.below(100);
          const page = who.state.doc.toString();
          const had = who.containers().join(",");
          try {
            if (roll < 20) {
              here();
              who.type(`w${word++} `);
              count("type");
            } else if (roll < 26) {
              command("wrap in a list", wrapInList(bulletList));
            } else if (roll < 33) {
              command("indent", sinkListItem(listItem));
            } else if (roll < 40) {
              command("outdent", liftListItem(listItem));
            } else if (roll < 45) {
              here();
              const split = splitListItem(listItem);
              const done =
                split(who.state, (tr) => who.dispatch(tr)) ||
                splitBlock(who.state, (tr) => who.dispatch(tr));
              count(done ? "enter" : "no enter");
            } else if (roll < 49) {
              command("backspace at a start", joinBackward);
            } else if (roll < 61) {
              count(
                attempt(who, (tr) => tr.insert(target, one.node))
                  ? "copy"
                  : "no copy",
              );
            } else if (roll < 71) {
              count(
                attempt(
                  who,
                  (tr) => {
                    tr.delete(one.pos, one.pos + one.node.nodeSize);
                    return tr.insert(tr.mapping.map(target), one.node);
                  },
                  one.node,
                )
                  ? "move"
                  : "no move",
              );
            } else if (roll < 77) {
              count(
                attempt(who, (tr) =>
                  tr.delete(one.pos, one.pos + one.node.nodeSize),
                )
                  ? "delete"
                  : "no delete",
              );
            } else if (undo && roll < 84) {
              count(who.undo() ? "undo" : "nothing to undo");
            } else if (undo && roll < 88) {
              count(who.redo() ? "redo" : "nothing to redo");
            } else {
              const from = people[rnd.below(people.length)];
              if (from !== who) {
                who.receive(from, 1 + rnd.below(3));
                count("receive");
              }
            }
            who.check(`seed ${seed}, step ${step}`);
          } catch (error) {
            throw new Error(
              `seed ${seed}, step ${step}, ${who.name}, roll ${roll}, block at ${one.pos} to ${target}, on ${page} [${had}] now ${who.state.doc.toString()} [${who.containers().join(",")}]: ${String(error)}`,
            );
          }
        }
        agree(people, `seed ${seed}, at the end`);
      }
      console.info(
        `TALLY with copies${undo ? " and undo" : ""} (${getBlockStore()}) ${JSON.stringify(tally)}`,
      );
    });
  }
});

// PERF=1 [PAGE=20000]: what a key costs to write on a long page, and what a
// key from someone else costs to read, with the store the run uses. The
// binding's functions are called directly: a `Replica` reads every block on
// each change to check it.
describe.runIf(process.env.PERF)("a long page", () => {
  it("is timed", () => {
    const size = Number(process.env.PAGE ?? 2000);
    const page = schema.node(
      "doc",
      null,
      Array.from({ length: size }, (_, i) => p(`paragraph ${i} of the page`)),
    );
    const doc = new LoroDoc() as LoroDocType;
    doc.setPeerId(1n);
    const mapping: LoroNodeMapping = new Map();
    let state = EditorState.create({ schema, doc: page });
    updateLoroToPmState(doc, mapping, state);
    const other = new LoroDoc() as LoroDocType;
    other.setPeerId(2n);
    other.import(doc.export({ mode: "snapshot" }));
    const otherMapping: LoroNodeMapping = new Map();
    createNodeFromLoroObj(
      schema,
      other.getMap("doc") as LoroNode,
      otherMapping,
    );
    const events: LoroEventBatch[] = [];
    other.subscribe((event) => events.push(event));

    const ms = (f: () => void, times: number) => {
      const start = performance.now();
      for (let i = 0; i < times; i++) {
        f();
      }
      return ((performance.now() - start) / times).toFixed(2);
    };
    let at = 0;
    state.doc.forEach((_node, offset, index) => {
      if (index === Math.floor(size / 2)) {
        at = offset + 1;
      }
    });
    const key = ms(() => {
      state = state.apply(
        state.tr
          .setSelection(TextSelection.create(state.doc, at))
          .insertText("x"),
      );
      updateLoroToPmState(doc, mapping, state);
    }, 100);
    const updates: Uint8Array[] = [];
    let version = other.version();
    const received = ms(() => {
      state = state.apply(
        state.tr
          .setSelection(TextSelection.create(state.doc, at))
          .insertText("y"),
      );
      updateLoroToPmState(doc, mapping, state);
      updates.push(doc.export({ mode: "update", from: version }));
      version = doc.version();
    }, 50);
    const read = ms(() => {
      events.length = 0;
      other.import(updates.shift()!);
      other.commit();
      for (const event of events) {
        clearChangedNodes(other, event, otherMapping);
      }
      createNodeFromLoroObj(
        schema,
        other.getMap("doc") as LoroNode,
        otherMapping,
      );
    }, 50);
    console.info(
      `PERF (${getBlockStore()}, ${size} blocks) a key written ${key} ms | written and exported ${received} ms | a key from someone else read ${read} ms`,
    );
  });
});

// A node of the editor can be on the page twice: a block copied by a drag,
// or one new node object used at two places. Each place is then a block of
// its own in Loro, and the one that was there keeps its container.
describe("the same node at two places", () => {
  const start = (...blocks: Node[]): [Replica, Replica] => {
    const [a, b] = pair();
    a.fill(...blocks);
    settle([a, b]);
    return [a, b];
  };

  it("copies a top-level block into a new list item and leaves the first where it was", () => {
    const [a, b] = start(p("alpha"), list("one", "two"));
    const alpha = find(a, "alpha").node;
    const before = a.containers()[0];
    const two = find(a, "two").pos - 2;
    a.dispatch(a.state.tr.insert(two, listItem.create(null, [alpha])));
    agree([a, b], "a copy in a new item");
    expect(outline(a)).toBe("alpha | -one | -alpha | -two");
    expect(a.containers()[0]).toBe(before);
  });

  it("copies a top-level block into an item that is there and leaves the first where it was", () => {
    const [a, b] = start(p("alpha"), list("one", "two"));
    const alpha = find(a, "alpha").node;
    const one = find(a, "one");
    a.dispatch(a.state.tr.insert(one.pos + one.node.content.size + 1, alpha));
    agree([a, b], "a copy in an item");
    expect(outline(a)).toBe("alpha | -one | -alpha | -two");
  });

  it("copies an item's block to the top level and leaves the first in its item", () => {
    const [a, b] = start(p("alpha"), list("one", "two"));
    const one = find(a, "one").node;
    a.dispatch(a.state.tr.insert(0, one));
    agree([a, b], "a copy at the top");
    expect(outline(a)).toBe("one | alpha | -one | -two");
  });

  it("writes one new node used at the top level and in a list as two blocks", () => {
    const [a, b] = start(p("one"), p("two"));
    const shared = p("shared");
    a.dispatch(
      a.state.tr.replaceWith(0, a.state.doc.content.size, [
        shared,
        bulletList.create(null, [listItem.create(null, [shared])]),
      ]),
    );
    agree([a, b], "one node at two levels");
    expect(outline(a)).toBe("shared | -shared");
  });

  it("writes one new node used in two new items as two blocks", () => {
    const [a, b] = start(p("one"), p("two"));
    const shared = p("shared");
    a.dispatch(
      a.state.tr.replaceWith(0, a.state.doc.content.size, [
        bulletList.create(null, [
          listItem.create(null, [shared]),
          listItem.create(null, [shared]),
        ]),
      ]),
    );
    agree([a, b], "one node in two items");
    expect(outline(a)).toBe("-shared | -shared");
  });

  it("writes one new item used twice in a list as two items", () => {
    const [a, b] = start(p("one"), p("two"));
    const shared = item("shared");
    a.dispatch(
      a.state.tr.replaceWith(0, a.state.doc.content.size, [
        bulletList.create(null, [shared, shared]),
      ]),
    );
    agree([a, b], "one item twice");
    expect(outline(a)).toBe("-shared | -shared");
  });

  it("keeps the order of a new block that holds new blocks around one that was there", () => {
    const [a, b] = start(p("one"), p("two"));
    const two = find(a, "two").node;
    const before = containerOf(a, "two");
    a.dispatch(
      a.state.tr.replaceWith(0, a.state.doc.content.size, [
        bulletList.create(null, [listItem.create(null, [p("x"), two, p("y")])]),
      ]),
    );
    agree([a, b], "new, kept, new");
    expect(outline(a)).toBe("-x | -two | -y");
    if (tree) {
      expect(containerOf(a, "two")).toBe(before);
    }
  });

  it("keeps the order with two blocks that were there among new ones", () => {
    const [a, b] = start(p("one"), p("two"), p("three"));
    const one = find(a, "one").node;
    const three = find(a, "three").node;
    a.dispatch(
      a.state.tr.replaceWith(0, a.state.doc.content.size, [
        bulletList.create(null, [
          listItem.create(null, [three, p("x"), one, p("y")]),
        ]),
      ]),
    );
    agree([a, b], "kept, new, kept, new");
    expect(outline(a)).toBe("-three | -x | -one | -y");
  });
});

describe("a node that was at two places", () => {
  const start = (...blocks: Node[]): [Replica, Replica] => {
    const [a, b] = pair();
    a.fill(...blocks);
    settle([a, b]);
    return [a, b];
  };

  for (const which of [0, 1]) {
    it(`loses one block when ${which === 0 ? "the first" : "the second"} of two copies of a block is deleted`, () => {
      const [a, b] = start(p("alpha"), p("bravo"));
      const alpha = a.state.doc.child(0);
      a.dispatch(a.state.tr.insert(alpha.nodeSize, alpha));
      agree([a, b], "copied");
      const from = which * alpha.nodeSize;
      a.dispatch(a.state.tr.delete(from, from + alpha.nodeSize));
      agree([a, b], "one copy deleted");
      expect(outline(a)).toBe("alpha | bravo");
      expect(a.containers()).toHaveLength(2);
    });
  }

  it("loses one item when one of two copies of an item is deleted", () => {
    const [a, b] = start(list("one", "two"));
    const one = a.state.doc.child(0).child(0);
    a.dispatch(a.state.tr.insert(1 + one.nodeSize, one));
    agree([a, b], "copied");
    a.dispatch(a.state.tr.delete(1, 1 + one.nodeSize));
    agree([a, b], "one copy deleted");
    expect(outline(a)).toBe("-one | -two");
  });

  it("puts a copy of a block into a list in place of the copy", () => {
    const [a, b] = start(p("alpha"), p("bravo"));
    const alpha = a.state.doc.child(0);
    const end = a.state.doc.content.size;
    a.dispatch(a.state.tr.insert(end, alpha));
    agree([a, b], "copied to the end");
    a.dispatch(
      a.state.tr.replaceWith(
        end,
        end + alpha.nodeSize,
        bulletList.create(null, [listItem.create(null, [alpha])]),
      ),
    );
    agree([a, b], "the copy in a list");
    expect(outline(a)).toBe("alpha | bravo | -alpha");
  });

  it("keeps the blocks apart once one of two copies was typed in", () => {
    const [a, b] = start(p("alpha"), list("one"));
    const alpha = a.state.doc.child(0);
    a.dispatch(a.state.tr.insert(alpha.nodeSize, alpha));
    agree([a, b], "copied");
    a.caretAt(alpha.nodeSize + 1 + alpha.content.size);
    a.type("!");
    agree([a, b], "typed in the copy");
    const [first, second] = a.containers();
    // The first goes into the list item, by a delete and an insert.
    const item = find(a, "one");
    const tr = a.state.tr.delete(0, alpha.nodeSize);
    tr.insert(tr.mapping.map(item.pos + item.node.content.size + 1), alpha);
    a.dispatchMoving(alpha, tr);
    agree([a, b], "the first moved into the item");
    expect(outline(a)).toBe("alpha! | -one | -alpha");
    expect(a.containers()[0]).toBe(second);
    if (tree) {
      expect(containerOf(a, "alpha")).toBe(first);
    }
  });

  it("copies a list that is on the page twice into its own item", () => {
    const twice = bulletList.create(null, [listItem.create(null, [p("tw")])]);
    const [a, b] = start(p("x"), twice, twice);
    const last = a.state.doc.child(2);
    const inItem = a.state.doc.content.size - 2;
    a.dispatch(a.state.tr.insert(inItem, last));
    agree([a, b], "a list inside its own item");
    expect(outline(a)).toBe("x | -tw | -tw | --tw");
  });
});

describe("a block that one deletes and the other brings back", () => {
  it("shows what the other did to its text meanwhile", () => {
    const [a, b] = pair();
    a.fill(p("alpha"), p("bravo"));
    settle([a, b]);
    const bravo = find(b, "bravo");
    b.dispatch(
      b.state.tr.delete(bravo.pos - 1, bravo.pos - 1 + bravo.node.nodeSize),
    );
    const mine = find(a, "bravo");
    a.dispatch(a.state.tr.delete(mine.pos, mine.pos + mine.node.content.size));
    b.receive(a, 10);
    b.check("the text of a deleted block was deleted");
    a.caretAt(mine.pos);
    expect(wrapInList(bulletList)(a.state, (tr) => a.dispatch(tr))).toBe(true);
    b.receive(a, 10);
    b.check("the block came back in a list");
    agree([a, b], "at the end");
  });
});

describe("an editor in the data of a node of a tree of the app", () => {
  it("writes its blocks under that data and leaves the app's tree alone", () => {
    const doc = new LoroDoc() as LoroDocType;
    const pages = (doc as LoroDoc).getTree("pages");
    const page = pages.createNode();
    pages.createNode(page.id);
    const mapping: LoroNodeMapping = new Map();
    const state = EditorState.create({
      schema,
      doc: schema.node("doc", null, [p("hello"), list("one")]),
    });
    updateLoroToPmState(doc, mapping, state, page.data.id);
    expect(pages.getNodeByID(page.id)?.children()).toHaveLength(1);
    expect(pages.nodes()).toHaveLength(2);
    const read = createNodeFromLoroObj(
      schema,
      doc.getContainerById(page.data.id) as LoroNode,
      new Map(),
    );
    expect(read.toJSON()).toEqual(state.doc.toJSON());
  });
});

describe("an editor in the data of a node of a tree that the app keeps under the key of the binding", () => {
  it("writes its blocks under that data and leaves the app's tree alone", () => {
    const doc = new LoroDoc() as LoroDocType;
    const pages = (doc as LoroDoc)
      .getMap("workspace")
      .setContainer("tree", new LoroTree());
    const page = pages.createNode();
    pages.createNode(page.id);
    const state = EditorState.create({
      schema,
      doc: schema.node("doc", null, [p("hello"), list("one")]),
    });
    updateLoroToPmState(doc, new Map(), state, page.data.id);
    expect(pages.getNodeByID(page.id)?.children()).toHaveLength(1);
    expect(pages.nodes()).toHaveLength(2);
    const read = createNodeFromLoroObj(
      schema,
      doc.getContainerById(page.data.id) as LoroNode,
      new Map(),
    );
    expect(read.toJSON()).toEqual(state.doc.toJSON());
  });
});

describe("a block whose copy was deleted with the list it was in", () => {
  for (const who of ["the other", "the same person"]) {
    it(`keeps what one types in it while the other puts it into a list, when ${who} deleted the list`, () => {
      const [a, b] = pair();
      a.fill(p("alpha"), list("one"), p("end"));
      settle([a, b]);
      const alpha = a.state.doc.child(0);
      const inList = alpha.nodeSize + a.state.doc.child(1).nodeSize - 1;
      a.dispatch(a.state.tr.insert(inList, listItem.create(null, [alpha])));
      agree([a, b], "copied into the list");
      const deleter = who === "the other" ? b : a;
      const from = deleter.state.doc.child(0).nodeSize;
      deleter.dispatch(
        deleter.state.tr.delete(
          from,
          from + deleter.state.doc.child(1).nodeSize,
        ),
      );
      agree([a, b], "the list deleted");
      typeIn(b, "alpha", "-B");
      expect(run(a, "alpha", wrapInList(bulletList))).toBe(true);
      agree([a, b], "typed in and wrapped");
      if (tree) {
        expect(outline(a)).toBe("-alpha-B | end");
      }
    });
  }
});

describe("a block that is moved and typed in at once, next to one that reads the same", () => {
  it("leaves the other one its container", () => {
    const [a, b] = pair();
    a.fill(p("x"), p("same"), p("same"), p("end"));
    settle([a, b]);
    const before = a.containers();
    const first = a.state.doc.child(1);
    const from = a.state.doc.child(0).nodeSize;
    const tr = a.state.tr.delete(from, from + first.nodeSize);
    tr.insert(tr.doc.content.size, first);
    tr.insertText("Z", tr.doc.content.size - first.nodeSize + 1);
    a.dispatchMovingAny(tr);
    agree([a, b], "moved and typed in");
    expect(outline(a)).toBe("x | same | end | Zsame");
    if (tree) {
      expect(a.containers()[1]).toBe(before[2]);
    }
  });
});

describe.each(orders)(
  "a block taken out of a list that someone else adds to (peers %s and %s)",
  (pa, pb) => {
    it("keeps the item that one adds while the other takes the last item out", () => {
      const [a, b] = pair(pa, pb);
      a.fill(p("x"), list("one", "two"));
      settle([a, b]);
      expect(run(b, "one", splitListItem(listItem))).toBe(true);
      b.type("new");
      expect(run(a, "two", liftListItem(listItem))).toBe(true);
      agree([a, b], "an item added, the last taken out");
      if (tree) {
        expect(outline(a)).toBe("x | -one | -new | two");
      }
    });

    it("keeps the block that one adds to an item while the other outdents the sub-item of the next", () => {
      const [a, b] = pair(pa, pb);
      a.fill(list("one", "two", "three"));
      settle([a, b]);
      expect(run(a, "three", sinkListItem(listItem))).toBe(true);
      agree([a, b], "indented");
      const two = find(b, "two");
      b.dispatch(
        b.state.tr.insert(two.pos + two.node.content.size + 1, p("extra")),
      );
      expect(run(a, "three", liftListItem(listItem))).toBe(true);
      agree([a, b], "a block added to an item, the next outdented");
      if (tree) {
        expect(outline(a)).toBe("-one | -two | -extra | -three");
      }
    });
  },
);

describe("a page that keeps its blocks in lists", () => {
  it("stays in lists when the tree is switched on", () => {
    const was = getBlockStore();
    try {
      setBlockStore("list");
      const first = new LoroDoc() as LoroDocType;
      first.setPeerId(1n);
      updateLoroToPmState(first, new Map(), EditorState.create({ schema }));
      const from = first.export({ mode: "snapshot" });
      setBlockStore("tree");
      const [a, b] = pair(11n, 12n, { a: { from }, b: { from } });
      a.fill(p("alpha"), p("bravo"));
      settle([a, b]);
      typeIn(a, "alpha", "!");
      expect(run(b, "bravo", wrapInList(bulletList))).toBe(true);
      agree([a, b], "typed and wrapped");
      expect(outline(a)).toBe("alpha! | -bravo");
      const stored = JSON.stringify(a.doc.getMap("doc").toJSON());
      expect(stored).not.toContain('"tree"');
    } finally {
      setBlockStore(was);
    }
  });
});
