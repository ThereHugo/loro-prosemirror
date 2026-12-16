// Several people editing one document at the same moment, through the real
// plugins. What is asserted is what a person expects: their sentence stays in
// one piece, their caret stays in their text, what they type is kept. That an
// editor equals its Loro document and that everyone ends up with the same
// document is checked too, but says nothing about whose text lands where.
import { Cursor, LoroDoc, LoroList, LoroMap, LoroText } from "loro-crdt";
import type { Node } from "prosemirror-model";
import {
  type EditorState,
  NodeSelection,
  type Selection,
  TextSelection,
  type Transaction,
} from "prosemirror-state";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

import {
  connect,
  item,
  newer,
  p,
  pair,
  random,
  type Random,
  Replica,
  schema,
  settle,
  team,
} from "./replica";
import {
  getInlineStore,
  INLINE_NODE_CHAR as NODE,
  loroSyncPluginKey,
  loroUndoPluginKey,
  readKids,
} from "../src";
import { byInline, byStore, storedShape } from "./utils";
import {
  convertPmSelectionToCursors,
  locateCursor,
} from "../src/cursor/common";

const inText = getInlineStore() === "text";

/** What a test expects when a has the lower peer id, and when b has. */
const byOrder = <T>(aPeer: bigint, bPeer: bigint, aLower: T, bLower: T): T =>
  aPeer < bPeer ? aLower : bLower;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const WORDS = ["a", "b", "aa", "the ", "x", " ", "é", "🙂", "👍🏽", "aaa", "ab"];

type Done = { kind: string; detail?: string };

/** One random thing a person does in an editor. `kind` says what really happened. */
const act = (replica: Replica, rng: Random): Done => {
  const { state } = replica;
  const { $head, $from, $to, empty } = state.selection;
  const across = !empty && !$from.sameParent($to);
  if (!empty && rng.below(3) === 0) {
    // A mark on an inline node is not stored (see the limits at the end of
    // this file): only over text.
    let plain = true;
    state.doc.nodesBetween($from.pos, $to.pos, (node) => {
      plain = plain && (node.isText || !node.isInline);
    });
    if (!plain) {
      return { kind: "nothing" };
    }
    const mark = rng.below(2) ? schema.marks.bold : schema.marks.italic;
    const has = state.doc.rangeHasMark($from.pos, $to.pos, mark);
    replica.dispatch(
      has
        ? state.tr.removeMark($from.pos, $to.pos, mark)
        : state.tr.addMark($from.pos, $to.pos, mark.create()),
    );
    return { kind: has ? "remove a mark" : "add a mark", detail: mark.name };
  }
  const roll = rng.below(100);
  if (roll < 38) {
    const word = WORDS[rng.below(WORDS.length)] ?? "a";
    replica.type(word);
    const kind = empty
      ? "type"
      : across
        ? "type over blocks"
        : "type over a selection";
    return { kind, detail: JSON.stringify(word) };
  }
  if (roll < 53) {
    const all = replica.carets();
    const pos = all[rng.below(all.length)] ?? 1;
    const how = rng.below(6);
    if (how < 4) {
      // A selection inside one block (how 0) or to anywhere on the page.
      const $pos = state.doc.resolve(pos);
      const reach =
        how === 0
          ? all.filter((at) => at >= $pos.start() && at <= $pos.end())
          : all;
      const other = reach[rng.below(reach.length)] ?? pos;
      replica.dispatch(
        state.tr.setSelection(TextSelection.create(state.doc, pos, other)),
      );
      const { $from: a, $to: b } = replica.state.selection;
      const kind =
        pos === other
          ? "caret"
          : a.sameParent(b)
            ? "select"
            : "select over blocks";
      return { kind, detail: `${pos}-${other}` };
    }
    replica.caretAt(pos);
    return { kind: "caret", detail: String(pos) };
  }
  if (roll < 66) {
    if (!empty) {
      replica.dispatch(state.tr.deleteSelection());
      return { kind: across ? "delete over blocks" : "delete selection" };
    }
    if ($head.parentOffset > 0) {
      const before = $head.nodeBefore;
      let size = 1;
      if (before?.isText) {
        const code = (before.text ?? "").charCodeAt(
          (before.text ?? "").length - 1,
        );
        size = code >= 0xdc00 && code <= 0xdfff ? 2 : 1;
      }
      replica.dispatch(state.tr.delete($head.pos - size, $head.pos));
      return { kind: "backspace" };
    }
    const boundary = $head.before();
    const above = state.doc.resolve(boundary).nodeBefore;
    if (boundary > 0 && above?.isTextblock && $head.parent.isTextblock) {
      replica.dispatch(state.tr.join(boundary));
      return { kind: "join" };
    }
    return { kind: "nothing" };
  }
  if (roll < 76) {
    if (empty && $head.parent.isTextblock && $head.depth === 1) {
      replica.dispatch(state.tr.split($head.pos));
      return { kind: "enter" };
    }
    return { kind: "nothing" };
  }
  if (roll < 82) {
    const kinds = [
      { type: schema.nodes.paragraph, attrs: {} },
      { type: schema.nodes.heading, attrs: { level: 1 + rng.below(3) } },
      {
        type: schema.nodes.callout,
        attrs: { tone: rng.below(2) ? "tip" : "note" },
      },
    ];
    const kind = kinds[rng.below(kinds.length)];
    const same = $head.parent.type === kind.type;
    replica.dispatch(
      state.tr.setNodeMarkup($head.before(), kind.type, kind.attrs),
    );
    return {
      kind: same ? "change attributes" : "turn into",
      detail: kind.type.name,
    };
  }
  if (roll < 84) {
    if (state.doc.childCount > 1) {
      replica.dispatch(state.tr.delete($head.before(), $head.after()));
      return { kind: "delete block" };
    }
    return { kind: "nothing" };
  }
  if (roll < 86) {
    const count = state.doc.childCount;
    if (count > 2) {
      const from = rng.below(count);
      const to = (from + 1 + rng.below(count - 1)) % count;
      replica.move(from, to);
      return { kind: "move a block", detail: `${from} to ${to}` };
    }
    return { kind: "nothing" };
  }
  if (roll < 89) {
    // With the marks at the caret only where a mark on an inline node is
    // stored: in the text.
    replica.dispatch(
      state.tr.replaceSelectionWith(
        schema.nodes.mention.create({ name: "m" }),
        byInline(false, true),
      ),
    );
    return {
      kind: empty ? "insert an inline node" : "replace by an inline node",
    };
  }
  // Loro says whether there was anything to undo or redo.
  if (roll < 95) {
    return { kind: replica.undo() ? "undo" : "nothing to undo" };
  }
  return { kind: replica.redo() ? "redo" : "nothing to redo" };
};

type Edit = (state: EditorState) => Transaction;

describe("typing at the same place", () => {
  // Two or three people type a sentence each at one place. Whatever the order
  // in which keystrokes and deliveries interleave, each sentence stays whole.
  const sentences = [
    "ALICE-types-this-sentence.",
    "bob-types-another-one.",
    "Carol:third;sentence!",
  ];
  const places = [
    { name: "at the end of a line", base: "Start. ", at: (len: number) => len },
    { name: "in the middle of a line", base: "Start. End.", at: () => 7 },
    { name: "at the start of a line", base: "End.", at: () => 0 },
    { name: "in an empty block", base: "", at: () => 0 },
  ];
  describe.each(places)("typing $name", (place) => {
    it("keeps each sentence in one piece, over 300 interleavings", () => {
      for (let seed = 1; seed <= 300; seed++) {
        const rng = random(seed);
        const replicas = team(
          sentences.map((_, i) => `r${i}`),
          seed,
        );
        connect(replicas);
        const first = replicas[0];
        if (place.base) {
          first.type(place.base);
        }
        settle(replicas);
        for (const replica of replicas) {
          replica.caretAt(1 + place.at(place.base.length));
        }
        const typed = sentences.map(() => 0);
        while (typed.some((count, i) => count < sentences[i].length)) {
          const i = rng.below(replicas.length);
          const replica = replicas[i];
          const sentence = sentences[i];
          if (rng.below(3) > 0) {
            const from = replicas[rng.below(replicas.length)];
            if (from !== replica) {
              replica.receive(from, 1 + rng.below(4));
            }
          } else if (typed[i] < sentence.length) {
            replica.type(sentence[typed[i]]);
            typed[i] += 1;
          }
          replica.check(`seed ${seed}`);
        }
        settle(replicas);
        const text = first.text;
        for (const replica of replicas) {
          expect(replica.text, `seed ${seed}`).toBe(text);
        }
        for (const sentence of sentences) {
          expect(text, `seed ${seed}: ${JSON.stringify(text)}`).toContain(
            sentence,
          );
        }
        expect(text.length, `seed ${seed}`).toBe(
          place.base.length +
            sentences.reduce((sum, sentence) => sum + sentence.length, 0),
        );
      }
    }, 120_000);
  });

  it("keeps the caret after what its owner typed when someone else types before it", () => {
    const [a, b] = pair();
    a.type("one two");
    settle([a, b]);
    a.caretAt(1 + 7);
    b.caretAt(1 + 0);
    b.type("zero ");
    a.receive(b, 99);
    expect(a.state.selection.head).toBe(1 + 12);
    a.type("!");
    settle([a, b]);
    expect(b.text).toBe("zero one two!");
  });

  it("keeps both texts when two people start typing in the same empty block", () => {
    const [a, b] = pair();
    a.type("aaa");
    b.type("bbb");
    settle([a, b]);
    // Each created a LoroText of their own. Both stay.
    expect(a.texts()).toEqual([2]);
    a.type("A");
    b.type("B");
    settle([a, b]);
    expect(a.texts()).toEqual([2]);
    expect(a.text).toBe(b.text);
    expect(a.text).toContain("aaaA");
    expect(a.text).toContain("bbbB");
    a.check("after both typed");
    b.check("after both typed");
  });

  // loro-crdt gives no cursor for an offset inside a character that is two
  // code units long. A caret after an emoji must still be bound to it.
  it("keeps the caret after an emoji when someone else types at the same place", () => {
    const [a, b] = pair();
    a.type("hi 🙂");
    settle([a, b]);
    a.caretAt(1 + 5);
    b.caretAt(1 + 5);
    b.type("BBB");
    a.receive(b, 99);
    // What b typed is after a's caret, not before it.
    expect(a.state.selection.head).toBe(1 + 5);
    a.type("AAA");
    settle([a, b]);
    expect(a.text).toBe(b.text);
    expect(a.text).toContain("AAA");
    expect(a.text).toContain("BBB");
    expect(a.text.startsWith("hi 🙂")).toBe(true);
  });

  it("keeps the caret after an inline node when someone else types at the same place", () => {
    const [a, b] = pair();
    a.fill(
      schema.node("paragraph", null, [
        schema.text("hi "),
        schema.nodes.mention.create({ name: "m" }),
        schema.text(" there"),
      ]),
    );
    settle([a, b]);
    a.caretAt(1 + 3 + 1);
    b.caretAt(1 + 3 + 1);
    b.type("BBB");
    a.receive(b, 99);
    expect(a.state.selection.head).toBe(1 + 3 + 1);
  });

  it("keeps the caret after an inline node that ends the block when someone else types there", () => {
    const [a, b] = pair();
    a.fill(
      schema.node("paragraph", null, [
        schema.text("hi "),
        schema.nodes.mention.create({ name: "m" }),
      ]),
    );
    settle([a, b]);
    a.caretAt(1 + 3 + 1);
    b.caretAt(1 + 3 + 1);
    b.type("BBB");
    a.receive(b, 99);
    expect(a.state.selection.head).toBe(1 + 3 + 1);
    a.type("AAA");
    settle([a, b]);
    expect(a.text).toBe(b.text);
  });
});

// Text and inline nodes in one block. In maps an inline node cuts the text of
// a block into several LoroTexts; in the text it is one of its characters.
describe("inline nodes", () => {
  const mention = () => schema.nodes.mention.create({ name: "m" });

  it("leaves the text in its LoroText when an inline node is added before it", () => {
    const [a, b] = pair();
    a.type("aaa");
    b.type("bbb");
    settle([a, b]);
    const texts = a.inside()[0].join("|");
    a.dispatch(a.state.tr.insert(1, mention()));
    b.caretAt(1 + 6);
    b.type("!");
    settle([a, b]);
    expect(a.inside()[0].join("|")).toBe(
      byInline(`@|${texts}!`, `${NODE}${texts}!`),
    );
    expect(a.text).toBe(b.text);
    a.check("after the mention");
  });

  it("leaves the text in its LoroTexts when the inline node between them is removed", () => {
    const [a, b] = pair();
    a.fill(
      schema.node("paragraph", null, [
        schema.text("ab"),
        mention(),
        schema.text("cd"),
      ]),
    );
    settle([a, b]);
    expect(a.inside()).toEqual(
      byInline([["ab", "@", "cd"]], [[`ab${NODE}cd`]]),
    );
    b.caretAt(1 + 5);
    b.type("X");
    a.dispatch(a.state.tr.delete(1 + 2, 1 + 3));
    settle([a, b]);
    // In maps two LoroTexts for one run of text now, each with what it had.
    expect(a.inside()).toEqual(byInline([["ab", "cdX"]], [["abcdX"]]));
    expect(a.text).toBe("abcdX");
    expect(b.text).toBe("abcdX");
    // A caret between the two LoroTexts belongs to the first.
    a.caretAt(1 + 2);
    b.caretAt(1 + 2);
    b.type("?");
    a.receive(b, 99);
    a.type("!");
    settle([a, b]);
    expect(b.text).toBe("ab!?cdX");
    expect(b.inside()).toEqual(byInline([["ab!?", "cdX"]], [["ab!?cdX"]]));
  });

  it("keeps what one types after an inline node that the other changes", () => {
    const [a, b] = pair();
    a.fill(
      schema.node("paragraph", null, [
        schema.text("ab"),
        mention(),
        schema.text("cd"),
      ]),
    );
    settle([a, b]);
    b.caretAt(1 + 5);
    b.type("X");
    a.dispatch(a.state.tr.setNodeMarkup(1 + 2, undefined, { name: "other" }));
    settle([a, b]);
    expect(a.inside()).toEqual(
      byInline([["ab", "@", "cdX"]], [[`ab${NODE}cdX`]]),
    );
    expect(b.state.doc.firstChild?.child(1).attrs.name).toBe("other");
  });

  it("keeps what one types in a block whose first text the other emptied, when blocks before it change with it", () => {
    const [a, b] = pair();
    a.fill(
      p("aaa"),
      p("xxx"),
      schema.node("paragraph", null, [
        schema.text("ab"),
        mention(),
        schema.text("cd"),
      ]),
    );
    settle([a, b]);
    a.dispatch(a.state.tr.delete(11, 13)); // "ab": its LoroText stays, empty
    settle([a, b]);
    b.caretAt(14);
    b.type("Z");
    a.dispatch(a.state.tr.insertText("Q", 14).delete(5, 10).insertText("b", 4));
    settle([a, b]);
    expect(a.text).toBe(b.text);
    // In the text the block is one LoroText, as a block of text alone is,
    // and loses "Z" as one does: one change that edits a block, removes the
    // one before it and edits the one before that is not followed block by
    // block (the same with `p("ab-cd")`).
    expect(a.text.includes("Z")).toBe(byInline(true, false));
  });

  // In the text, the limits of maps that "known limits" states are gone.
  describe.runIf(inText)("in the text", () => {
    /** Both orders of peer id. */
    const orders = [
      ["a has the lower peer id", 11n, 12n],
      ["b has the lower peer id", 12n, 11n],
    ] as const;
    const marked = (replica: Replica) =>
      replica.state.doc.firstChild!.content.content.map((child) =>
        child.isText
          ? `${child.text}${child.marks.map((m) => `+${m.type.name}`).join("")}`
          : `@${child.attrs.name}${child.marks.map((m) => `+${m.type.name}`).join("")}`,
      );

    for (const [order, aPeer, bPeer] of orders) {
      describe(order, () => {
        it("keeps what the other types at the end of a text when an inline node is inserted inside it", () => {
          const [a, b] = pair(aPeer, bPeer);
          a.fill(p("abcdef"));
          settle([a, b]);
          b.caretAt(1 + 6);
          b.type("!");
          a.dispatch(a.state.tr.insert(1 + 3, mention()));
          settle([a, b]);
          expect(a.inside()).toEqual([[`abc${NODE}def!`]]);
          expect(marked(b)).toEqual(["abc", "@m", "def!"]);
          expect(b.state.selection.head).toBe(1 + 8);
          a.check("after the mention");
          b.check("after the mention");
        });

        it("keeps what the other types right after and right before an inline node inserted there", () => {
          const [a, b] = pair(aPeer, bPeer);
          a.fill(p("one two"));
          settle([a, b]);
          b.caretAt(1 + 4);
          a.dispatch(a.state.tr.insert(1 + 4, mention()));
          b.type("X");
          settle([a, b]);
          expect(a.text).toBe(b.text);
          expect(marked(a)).toEqual(
            byOrder(
              aPeer,
              bPeer,
              ["one ", "@m", "Xtwo"],
              ["one X", "@m", "two"],
            ),
          );
          // What is typed beside the node is never part of it.
          a.caretAt(1 + 4 + 1 + 1);
          a.type("Y");
          b.caretAt(1 + 4);
          b.type("Z");
          settle([a, b]);
          expect(a.text).toBe(b.text);
          expect(a.state.doc.firstChild!.childCount).toBe(3);
          a.check("typed beside");
          b.check("typed beside");
        });

        it("keeps the node of another type that replaces one while the other deletes or bolds the old one", () => {
          for (const other of ["delete", "bold"] as const) {
            const [a, b] = pair(aPeer, bPeer);
            a.fill(
              schema.node("paragraph", null, [
                schema.text("ab"),
                schema.nodes.mention.create({ name: "A" }),
                schema.text("cd"),
              ]),
            );
            settle([a, b]);
            a.dispatch(
              a.state.tr.replaceWith(
                1 + 2,
                1 + 3,
                schema.nodes.emoji.create({ name: "C" }),
              ),
            );
            b.dispatch(
              other === "delete"
                ? b.state.tr.delete(1 + 2, 1 + 3)
                : b.state.tr.addMark(1 + 2, 1 + 3, schema.marks.bold.create()),
            );
            settle([a, b]);
            expect(marked(a)).toEqual(marked(b));
            // The bold, put at the node's place, can cover the new node.
            expect(marked(a).map((c) => c.replace("+bold", ""))).toEqual([
              "ab",
              "@C",
              "cd",
            ]);
            a.check(`after ${other}`);
          }
        });

        it("keeps both inline nodes that two people insert at the same place", () => {
          const [a, b] = pair(aPeer, bPeer);
          a.fill(p("ab"));
          settle([a, b]);
          a.dispatch(
            a.state.tr.insert(
              1 + 1,
              schema.nodes.mention.create({ name: "A" }),
            ),
          );
          b.dispatch(
            b.state.tr.insert(
              1 + 1,
              schema.nodes.mention.create({ name: "B" }),
            ),
          );
          settle([a, b]);
          expect(marked(a)).toEqual(marked(b));
          expect(
            marked(a)
              .filter((c) => c.startsWith("@"))
              .sort(),
          ).toEqual(["@A", "@B"]);
        });

        it("stores a mark put on an inline node, and keeps the other's text around it", () => {
          const [a, b] = pair(aPeer, bPeer);
          a.fill(
            schema.node("paragraph", null, [
              schema.text("ab"),
              mention(),
              schema.text("cd"),
            ]),
          );
          settle([a, b]);
          b.caretAt(1 + 5);
          b.type("X");
          a.dispatch(a.state.tr.addMark(1, 1 + 3, schema.marks.bold.create()));
          settle([a, b]);
          expect(marked(b)).toEqual(["ab+bold", "@m+bold", "cdX"]);
          expect(marked(a)).toEqual(marked(b));
          a.dispatch(a.state.tr.removeMark(1 + 2, 1 + 3, schema.marks.bold));
          settle([a, b]);
          expect(marked(b)).toEqual(["ab+bold", "@m", "cdX"]);
        });

        it("keeps the other's text when an inline node is changed, removed, and its removal undone", () => {
          const [a, b] = pair(aPeer, bPeer);
          a.fill(
            schema.node("paragraph", null, [
              schema.text("ab"),
              mention(),
              schema.text("cd"),
            ]),
          );
          settle([a, b]);
          a.dispatch(
            a.state.tr.setNodeMarkup(1 + 2, undefined, { name: "other" }),
          );
          b.caretAt(1 + 3);
          b.type("X");
          b.caretAt(1 + 2);
          b.type("Y");
          settle([a, b]);
          expect(marked(a)).toEqual(["abY", "@other", "Xcd"]);
          vi.advanceTimersByTime(2000);
          a.dispatch(a.state.tr.delete(1 + 3, 1 + 4));
          settle([a, b]);
          expect(marked(b)).toEqual(["abYXcd"]);
          expect(a.undo()).toBe(true);
          settle([a, b]);
          expect(marked(b)).toEqual(["abY", "@other", "Xcd"]);
          // Typed right after the node brought back: not a part of it.
          b.caretAt(1 + 4);
          b.type("Z");
          settle([a, b]);
          expect(marked(a)).toEqual(["abY", "@other", "ZXcd"]);
          a.check("after the undo");
          b.check("after the undo");
        });

        it("drops an inline node that one removes while the other changes it", () => {
          const [a, b] = pair(aPeer, bPeer);
          a.fill(
            schema.node("paragraph", null, [
              schema.text("ab"),
              mention(),
              schema.text("cd"),
            ]),
          );
          settle([a, b]);
          a.dispatch(a.state.tr.delete(1 + 2, 1 + 3));
          b.dispatch(
            b.state.tr.setNodeMarkup(1 + 2, undefined, { name: "other" }),
          );
          settle([a, b]);
          expect(marked(a)).toEqual(["abcd"]);
          expect(marked(b)).toEqual(["abcd"]);
          a.check("after both");
          b.check("after both");
        });
      });
    }

    it("keeps one LoroText in a block when inline nodes are added inside its text and removed", () => {
      const [a] = pair();
      a.fill(p("hello world"));
      for (let i = 0; i < 5; i++) {
        a.caretAt(1 + 2 + i);
        a.dispatch(a.state.tr.replaceSelectionWith(mention(), false));
        const at = a.state.selection.head;
        a.dispatch(a.state.tr.delete(at - 1, at));
      }
      expect(a.text).toBe("hello world");
      expect(a.texts()).toEqual([1]);
    });

    const firstText = (replica: Replica): LoroText =>
      (
        (
          readKids(replica.doc.getMap("doc"), true)!.toArray()[0] as LoroMap
        ).get("children") as LoroList
      ).get(0) as LoroText;

    it("keeps both of two marks that exclude one another, put on an inline node by two people", () => {
      const [a, b] = pair();
      a.fill(
        schema.node("paragraph", null, [
          schema.text("ab"),
          mention(),
          schema.text("cd"),
        ]),
      );
      settle([a, b]);
      a.dispatch(a.state.tr.addMark(1 + 2, 1 + 3, schema.marks.small.create()));
      b.dispatch(b.state.tr.addMark(1 + 2, 1 + 3, schema.marks.bold.create()));
      settle([a, b]);
      expect(marked(a)).toEqual(marked(b));
      a.caretAt(1 + 1);
      a.type("X");
      b.caretAt(1 + 6);
      b.type("Y");
      settle([a, b]);
      const node = firstText(a)
        .toDelta()
        .find((d) => d.insert === NODE);
      expect(Object.keys(node?.attributes ?? {}).sort()).toEqual([
        "bold",
        "inlineNode",
        "small",
      ]);
    });

    it("takes away a mark from a character of a node the schema does not have", () => {
      const [a] = pair();
      a.fill(
        schema.node("paragraph", null, [
          schema.text("abcd", [schema.marks.bold.create()]),
        ]),
      );
      firstText(a).insert(2, NODE);
      firstText(a).mark({ start: 2, end: 3 }, "inlineNode", {
        type: "nothing",
        attrs: {},
      });
      firstText(a).mark({ start: 0, end: 5 }, "bold", {});
      a.doc.commit();
      const fresh = new Replica("c", 99n, {
        from: a.doc.export({ mode: "snapshot" }),
      });
      fresh.dispatch(fresh.state.tr.removeMark(1, 1 + 5, schema.marks.bold));
      fresh.check("without bold");
      expect(
        firstText(fresh)
          .toDelta()
          .some((d) => d.attributes?.bold != null),
      ).toBe(false);
    });

    it("gives a node that stays none of the attributes of the node deleted beside it", () => {
      const [a] = pair();
      a.fill(
        schema.node("paragraph", null, [
          schema.nodes.mention.create({ name: "A" }),
          schema.nodes.mention.create({ name: "B" }),
        ]),
      );
      // An attribute of another version of the app, on A.
      firstText(a).mark({ start: 0, end: 1 }, "inlineNode", {
        type: "mention",
        attrs: { name: "A", id: "1" },
      });
      a.doc.commit();
      const fresh = new Replica("c", 99n, {
        from: a.doc.export({ mode: "snapshot" }),
      });
      fresh.dispatch(fresh.state.tr.delete(1, 2));
      fresh.check("after A went");
      expect(
        firstText(fresh)
          .toDelta()
          .map((d) => d.attributes?.inlineNode),
      ).toEqual([{ type: "mention", attrs: { name: "B" } }]);
    });

    it("shows an inline node in a block that cannot hold it as its character, and keeps its style and marks", () => {
      const [a] = pair();
      a.fill(schema.node("codeBlock", null, [schema.text("abcd")]));
      const loroText = (
        (readKids(a.doc.getMap("doc"), true)!.toArray()[0] as LoroMap).get(
          "children",
        ) as LoroList
      ).get(0) as LoroText;
      // Another version of the app, whose code blocks take mentions.
      loroText.insert(2, NODE);
      loroText.mark({ start: 2, end: 3 }, "inlineNode", {
        type: "mention",
        attrs: { name: "m" },
      });
      loroText.mark({ start: 2, end: 3 }, "bold", {});
      a.doc.commit();
      const fresh = new Replica("c", 99n, {
        from: a.doc.export({ mode: "snapshot" }),
      });
      expect(fresh.state.doc.firstChild!.type.name).toBe("codeBlock");
      expect(fresh.state.doc.firstChild!.textContent).toBe(`ab${NODE}cd`);
      fresh.caretAt(1);
      fresh.type("X");
      fresh.check("after typing");
      const stored = (
        (readKids(fresh.doc.getMap("doc"), true)!.toArray()[0] as LoroMap).get(
          "children",
        ) as LoroList
      ).get(0) as LoroText;
      expect(stored.toDelta()).toEqual([
        { insert: "Xab" },
        {
          insert: NODE,
          attributes: {
            bold: {},
            inlineNode: { type: "mention", attrs: { name: "m" } },
          },
        },
        { insert: "cd" },
      ]);
    });

    it("shows as text a character that names no inline node of the schema, or one it refuses", () => {
      const [a] = pair();
      a.fill(p("abcd"));
      const loroText = (() => {
        for (const block of readKids(
          a.doc.getMap("doc"),
          true,
        )!.toArray() as unknown[]) {
          const children = (block as LoroMap).get("children") as LoroList;
          return children.get(0) as LoroText;
        }
        throw new Error("no block");
      })();
      loroText.insert(1, NODE);
      loroText.mark({ start: 1, end: 2 }, "inlineNode", {
        type: "nothing",
        attrs: {},
      });
      loroText.insert(3, NODE);
      loroText.mark({ start: 3, end: 4 }, "inlineNode", {
        type: "paragraph",
        attrs: {},
      });
      loroText.insert(5, NODE);
      loroText.mark({ start: 5, end: 6 }, "inlineNode", {
        type: "mention",
        // An attribute of another version of the app.
        attrs: { name: "ok", id: "42" },
      });
      // A character other than the node's, under its style.
      loroText.mark({ start: 0, end: 1 }, "inlineNode", {
        type: "mention",
        attrs: { name: "no" },
      });
      a.doc.commit();
      const fresh = new Replica("c", 99n, {
        from: a.doc.export({ mode: "snapshot" }),
      });
      expect(marked(fresh)).toEqual([`a${NODE}b${NODE}c`, "@ok", "d"]);
      fresh.caretAt(1 + 7);
      fresh.type("!");
      fresh.check("after typing");
      // Its styles are kept: nobody who cannot show them takes them away.
      const delta = (
        (readKids(fresh.doc.getMap("doc"), true)!.toArray()[0] as LoroMap).get(
          "children",
        ) as LoroList
      ).get(0) as LoroText;
      expect(
        delta.toDelta().filter((d) => d.attributes?.inlineNode != null).length,
      ).toBe(4);
      // The attribute it does not have is kept too, whatever it writes.
      fresh.dispatch(
        fresh.state.tr.addMark(
          1,
          fresh.state.doc.firstChild!.content.size + 1,
          schema.marks.bold.create(),
        ),
      );
      fresh.check("after bold");
      expect(
        delta
          .toDelta()
          .filter(
            (d) =>
              (d.attributes?.inlineNode as { attrs?: { name?: string } })?.attrs
                ?.name === "ok",
          )
          .map((d) => d.attributes?.inlineNode),
      ).toEqual([{ type: "mention", attrs: { name: "ok", id: "42" } }]);
    });
  });
});

// Everything else a person does, by three people at once, with deliveries in
// between. After every step each editor must show exactly what its Loro
// document describes; at the end all three must show the same.
describe("random sessions", () => {
  it("stays equal to the Loro document and converges, over 300 sessions", () => {
    const tally = new Map<string, number>();
    let kept = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const rng = random(seed * 7919);
      const replicas = team(["a", "b", "c"], seed);
      connect(replicas);
      const log: string[] = [];
      for (let step = 0; step < 120; step++) {
        const replica = replicas[rng.below(replicas.length)];
        let done: Done;
        try {
          if (rng.below(4) === 0) {
            const from = replicas[rng.below(replicas.length)];
            if (from === replica) {
              continue;
            }
            const count = 1 + rng.below(6);
            replica.receive(from, count);
            done = { kind: "receive", detail: `${count} from ${from.name}` };
          } else {
            done = act(replica, rng);
          }
          log.push(`${replica.name}: ${done.kind} ${done.detail ?? ""}`);
          tally.set(done.kind, (tally.get(done.kind) ?? 0) + 1);
          replica.check(`seed ${seed} step ${step}`);
        } catch (cause) {
          throw new Error(
            `seed ${seed} step ${step}, after:\n${log.slice(-12).join("\n")}\n${String(cause)}`,
            { cause },
          );
        }
      }
      settle(replicas);
      const first = replicas[0];
      const shown: Node = first.state.doc;
      for (const replica of replicas) {
        replica.check(`seed ${seed} at the end`);
        expect(
          replica.state.doc.toJSON(),
          `seed ${seed}: ${replica.name} differs`,
        ).toEqual(shown.toJSON());
        expect(
          replica.doc.toJSON(),
          `seed ${seed}: Loro documents differ`,
        ).toEqual(first.doc.toJSON());
        kept += replica.kept;
      }
    }
    // Every kind of action really happened, counted by what it did.
    console.info(
      `TALLY ${JSON.stringify(Object.fromEntries([...tally].sort(([x], [y]) => x.localeCompare(y))))}`,
    );
    console.info(
      `KEPT ${kept} untouched blocks checked to keep their container`,
    );
    for (const kind of [
      "type",
      "type over a selection",
      "type over blocks",
      "caret",
      "select",
      "select over blocks",
      "delete selection",
      "delete over blocks",
      "backspace",
      "join",
      "enter",
      "turn into",
      "change attributes",
      "delete block",
      "insert an inline node",
      "replace by an inline node",
      "add a mark",
      "remove a mark",
      "undo",
      "redo",
    ]) {
      expect(
        tally.get(kind) ?? 0,
        `too few "${kind}" in the sessions`,
      ).toBeGreaterThan(30);
    }
  }, 240_000);
});

// Someone else changes the blocks around a caret. What should happen is what
// a person expects: their caret stays in their text, their typing is kept.
describe("while someone else changes the block", () => {
  it("keeps what one types in a block that the other turns into a heading", () => {
    const [a, b] = pair();
    a.fill(p("hello world"));
    settle([a, b]);
    b.caretAt(1 + 5);
    b.type(" there");
    a.caretAt(1 + 3);
    a.dispatch(a.state.tr.setNodeMarkup(0, schema.nodes.heading, { level: 2 }));
    settle([a, b]);
    for (const replica of [a, b]) {
      expect(replica.state.doc.toJSON()).toEqual({
        type: "doc",
        content: [
          {
            type: "heading",
            attrs: { level: 2 },
            content: [{ type: "text", text: "hello there world" }],
          },
        ],
      });
    }
  });

  it("keeps one block when both change its type at the same moment", () => {
    const [a, b] = pair();
    a.fill(p("hello world"));
    settle([a, b]);
    a.dispatch(a.state.tr.setNodeMarkup(0, schema.nodes.heading, { level: 2 }));
    b.dispatch(
      b.state.tr.setNodeMarkup(0, schema.nodes.callout, { tone: "tip" }),
    );
    settle([a, b]);
    expect(a.state.doc.childCount).toBe(1);
    expect(a.text).toBe("hello world");
    expect(b.state.doc.toJSON()).toEqual(a.state.doc.toJSON());
    // One of the two types won, with attributes that fit it.
    a.check("after both changed the type");
  });

  it("keeps the caret in place when the other turns the block into a heading", () => {
    const [a, b] = pair();
    a.fill(p("hello world"));
    settle([a, b]);
    a.caretAt(1 + 5);
    b.caretAt(1 + 3);
    b.dispatch(b.state.tr.setNodeMarkup(0, schema.nodes.heading, { level: 2 }));
    a.receive(b, 99);
    expect(a.state.doc.firstChild?.type.name).toBe("heading");
    expect(a.state.selection.head).toBe(1 + 5);
    a.type(",");
    settle([a, b]);
    expect(b.text).toBe("hello, world");
  });

  it("moves the caret with its text when the other presses Enter before it", () => {
    const [a, b] = pair();
    a.fill(p("one two three"));
    settle([a, b]);
    a.caretAt(1 + 9); // one two t|hree
    b.caretAt(1 + 4);
    b.dispatch(b.state.tr.split(1 + 4));
    a.receive(b, 99);
    expect(a.text).toBe("one \ntwo three");
    a.type("!");
    settle([a, b]);
    expect(b.text).toBe("one \ntwo t!hree");
  });

  it("leaves the caret alone when the other presses Enter after it", () => {
    const [a, b] = pair();
    a.fill(p("one two three"));
    settle([a, b]);
    a.caretAt(1 + 2);
    b.dispatch(b.state.tr.split(1 + 4));
    a.receive(b, 99);
    a.type("!");
    settle([a, b]);
    expect(b.text).toBe("on!e \ntwo three");
  });

  it.each([
    { name: "inside the second block", at: 7 + 1 + 3, after: "firstsec!ond" },
    {
      name: "at the start of the second block",
      at: 7 + 1,
      after: "first!second",
    },
    { name: "at the end of the first block", at: 1 + 5, after: "first!second" },
  ])(
    "keeps the caret in its text when the other joins two blocks: $name",
    ({ at, after }) => {
      const [a, b] = pair();
      a.fill(p("first"), p("second"));
      settle([a, b]);
      a.caretAt(at);
      b.dispatch(b.state.tr.join(7));
      a.receive(b, 99);
      expect(a.text).toBe("firstsecond");
      a.type("!");
      settle([a, b]);
      expect(b.text).toBe(after);
    },
  );

  // After a remote change the editor's copy of the changed block is not the
  // object that was built from Loro. If the block is then taken for a changed
  // one, the next Enter above it writes the neighbour's text into its
  // container.
  it("keeps a block in its container when its owner presses Enter above it after receiving typing in it", () => {
    const [a, b] = pair();
    a.fill(p("Before."), p("Mine: "));
    settle([a, b]);
    b.caretAt(9 + 1 + 6);
    b.type("abc");
    a.receive(b, 99);
    a.caretAt(1);
    a.dispatch(a.state.tr.split(1));
    b.type("def");
    settle([a, b]);
    expect(a.text).toBe("\nBefore.\nMine: abcdef");
    expect(b.text).toBe("\nBefore.\nMine: abcdef");
  });

  it("keeps what one types in a block while the other presses Enter at its start", () => {
    const [a, b] = pair();
    a.fill(p("hello"));
    settle([a, b]);
    b.caretAt(1 + 5);
    b.type(" world");
    a.caretAt(1);
    a.dispatch(a.state.tr.split(1));
    settle([a, b]);
    expect(a.text).toBe("\nhello world");
    expect(b.text).toBe("\nhello world");
  });

  // Two blocks with the same content (two empty lines) must not be taken for
  // one another.
  it.each([
    { name: "deletes", act: (a: Replica) => a.state.tr.delete(3, 5) },
    {
      name: "joins to the line above",
      act: (a: Replica) => a.state.tr.join(3),
    },
  ])(
    "keeps what one types on the second of two empty lines when the other $name the first",
    ({ act }) => {
      const [a, b] = pair();
      a.fill(p("x"), p(""), p(""));
      settle([a, b]);
      b.caretAt(6);
      b.type("typed-by-b");
      a.dispatch(act(a));
      settle([a, b]);
      expect(a.text).toBe("x\ntyped-by-b");
      expect(b.text).toBe("x\ntyped-by-b");
    },
  );

  it("keeps two lines apart when one presses Enter above an empty line and types, and the other types on the empty line", () => {
    const [a, b] = pair();
    a.fill(p("abc"), p(""), p("end"));
    settle([a, b]);
    b.caretAt(6);
    a.caretAt(4);
    a.dispatch(a.state.tr.split(4));
    a.type("typed-by-a");
    b.type("typed-by-b");
    settle([a, b]);
    expect(a.text).toBe("abc\ntyped-by-a\ntyped-by-b\nend");
    expect(b.text).toBe("abc\ntyped-by-a\ntyped-by-b\nend");
  });

  it.each([
    {
      name: "after it, in another block",
      first: false,
      after: "firstsec!ond\nB:other\nlast",
    },
    {
      name: "before it, in the same block",
      first: true,
      after: "B:firstsec!ond\nother\nlast",
    },
  ])(
    "keeps the caret in its text when a join and typing $name arrive together",
    ({ first, after }) => {
      const [a, b] = pair();
      a.fill(p("first"), p("second"), p("other"), p("last"));
      settle([a, b]);
      a.caretAt(7 + 1 + 3); // sec|ond
      if (first) {
        b.caretAt(1);
        b.type("B:");
        b.dispatch(b.state.tr.join(9));
      } else {
        b.dispatch(b.state.tr.join(7));
        b.caretAt(13 + 1);
        b.type("B:");
      }
      a.receive(b, 99);
      a.type("!");
      settle([a, b]);
      expect(a.text).toBe(after);
      expect(b.text).toBe(after);
    },
  );

  it("keeps a selection on its text when the other presses Enter inside it", () => {
    const [a, b] = pair();
    a.fill(p("one two three"));
    settle([a, b]);
    a.dispatch(
      a.state.tr.setSelection(TextSelection.create(a.state.doc, 1 + 2, 1 + 9)),
    );
    b.dispatch(b.state.tr.split(1 + 4));
    a.receive(b, 99);
    const { from, to } = a.state.selection;
    expect(a.state.doc.textBetween(from, to, "\n")).toBe("e \ntwo t");
  });

  it("keeps the caret in its text when someone types before it inside a list", () => {
    const [a, b] = pair();
    a.fill(
      p("intro"),
      schema.node("bulletList", null, [item("one"), item("two")]),
    );
    settle([a, b]);
    // intro(7) + list open(1) + item one (1 + 5 + 1) + item open + p open
    const start = 7 + 1 + 7 + 2;
    a.caretAt(start + 3); // two|
    b.caretAt(start);
    b.type("number ");
    a.receive(b, 99);
    a.type("!");
    settle([a, b]);
    expect(b.text).toBe("intro\none\nnumber two!");
    // Only the text changed in the editor: the list was not replaced.
    a.check("after typing in a list");
  });

  it("keeps the caret after an inline node when someone types before the node", () => {
    const [a, b] = pair();
    a.fill(
      schema.node("paragraph", null, [
        schema.text("hi "),
        schema.nodes.mention.create({ name: "m" }),
        schema.text(" there"),
      ]),
    );
    settle([a, b]);
    a.caretAt(1 + 3 + 1 + 3); // hi @m th|ere
    b.caretAt(1);
    b.type(">> ");
    a.receive(b, 99);
    a.type("!");
    settle([a, b]);
    expect(b.state.doc.firstChild?.textBetween(0, 14, "", "@")).toBe(
      ">> hi @ th!ere",
    );
  });

  // Nothing is written to Loro while an undo is applied, and the nodes the
  // editor then holds were once unknown to the binding: it lost the caret,
  // and said so on the console at every undo.
  it("still follows the caret after an undo, and reports no error", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const [a, b] = pair();
    a.type("one two");
    settle([a, b]);
    a.caretAt(1 + 7);
    a.type(" three");
    expect(a.undo()).toBe(true);
    settle([a, b]);
    expect(a.text).toBe("one two");
    const remembered = loroSyncPluginKey.getState(a.state)?.localSelection;
    expect(remembered?.anchor.cursor).toBeDefined();
    b.caretAt(1);
    b.type("zero ");
    a.receive(b, 99);
    expect(a.state.selection.head).toBe(1 + 12);
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });
});

// One person types a sentence while two others type, change block types
// anywhere, and press Enter in other blocks. The sentence stays whole.
describe("a sentence among other changes", () => {
  it("stays whole while others type, retype blocks and add blocks, over 300 interleavings", () => {
    const sentence = "ALICE-types-this-sentence.";
    let retyped = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const rng = random(seed * 104729);
      const replicas = team(["a", "b", "c"], seed);
      connect(replicas);
      const [a, ...others] = replicas;
      a.fill(p("Before."), p("§ Mine: "), p("After."));
      settle(replicas);
      a.caretAt(a.state.doc.child(0).nodeSize + 1 + 8);
      for (const other of others) {
        other.caretAt(1);
      }
      let typed = 0;
      while (typed < sentence.length) {
        const roll = rng.below(10);
        const other = others[rng.below(others.length)];
        if (roll < 3) {
          a.type(sentence[typed++]);
        } else if (roll < 6) {
          const to = replicas[rng.below(replicas.length)];
          const from = replicas[rng.below(replicas.length)];
          if (to !== from) {
            to.receive(from, 1 + rng.below(4));
          }
        } else if (roll < 8) {
          // Anywhere, and in a's block between its mark and its colon: before
          // the sentence, not inside it.
          const all = other.carets().filter((at) => {
            const $at = other.state.doc.resolve(at);
            const line = $at.parent.textContent;
            if (!line.startsWith("§")) {
              return true;
            }
            return (
              $at.parentOffset > 0 && $at.parentOffset <= line.indexOf(":")
            );
          });
          other.caretAt(all[rng.below(all.length)] ?? 1);
          other.type(WORDS[rng.below(WORDS.length)] ?? "a");
        } else if (roll < 9) {
          const { $head } = other.state.selection;
          const kind = rng.below(2)
            ? schema.nodes.heading
            : schema.nodes.callout;
          if (
            $head.parent.textContent.startsWith("§") &&
            $head.parent.type !== kind
          ) {
            retyped++;
          }
          other.dispatch(other.state.tr.setNodeMarkup($head.before(), kind));
        } else {
          const { $head } = other.state.selection;
          if (!$head.parent.textContent.startsWith("§")) {
            other.dispatch(other.state.tr.split($head.pos));
          }
        }
        for (const replica of replicas) {
          replica.check(`seed ${seed}`);
        }
      }
      settle(replicas);
      for (const replica of replicas) {
        expect(replica.text, `seed ${seed}`).toBe(a.text);
        const mine = replica.text
          .split("\n")
          .filter((line) => line.startsWith("§"));
        expect(
          mine.length,
          `seed ${seed}: ${JSON.stringify(replica.text)}`,
        ).toBe(1);
        expect(
          mine[0],
          `seed ${seed}: ${JSON.stringify(replica.text)}`,
        ).toContain(sentence);
      }
    }
    // The others really did change the type of the block being typed in, as
    // each of them saw the page at that moment.
    console.info(
      `RETYPED ${retyped} changes of the typist's block to another type, over 300 runs`,
    );
    expect(retyped).toBeGreaterThan(100);
  }, 240_000);
});

// Limits. A block is one Loro container and Loro has no way to move text from
// one container to another, so a join or an Enter is written as "delete here,
// insert there". What someone else typed at the same moment into the text
// that was deleted stays where it was typed, or goes with its block.
// Reading the list of blocks from Loro costs more than everything else done
// for a change on a long page. The ids of the blocks are kept instead, and
// followed through the changes that the editor writes itself.
/**
 * `a` receives what `b` sent, counting each read of a list of 50 children or
 * more meanwhile. Only while receiving: the harness reads the list itself
 * around each local change.
 */
const countLongReads = (a: Replica, b: Replica) => {
  const toArray = LoroList.prototype.toArray;
  let receiving = false;
  let longReads = 0;
  const spy = vi
    .spyOn(LoroList.prototype, "toArray")
    .mockImplementation(function (this: LoroList) {
      if (receiving && this.length >= 50) {
        longReads++;
      }
      return toArray.call(this);
    });
  // Also when the test fails before it restores the spy itself.
  onTestFinished(() => spy.mockRestore());
  return {
    receive() {
      receiving = true;
      a.receive(b, 99);
      receiving = false;
    },
    count: () => longReads,
    restore: () => spy.mockRestore(),
  };
};

describe("a long page", () => {
  it("does not read the list of blocks again when someone else types, also after local Enter and deletion", () => {
    const [a, b] = pair();
    a.fill(...Array.from({ length: 60 }, (_, i) => p(`line ${i}`)));
    settle([a, b]);
    const reads = countLongReads(a, b);

    b.caretAt(b.carets().at(-1)!);
    b.type("!");
    reads.receive();
    expect(a.text.endsWith("line 59!")).toBe(true);

    // The editor adds a block and removes another: the ids follow.
    a.caretAt(1 + 4);
    a.dispatch(a.state.tr.split(a.state.selection.head));
    const third = a.state.doc.child(0).nodeSize + a.state.doc.child(1).nodeSize;
    a.dispatch(a.state.tr.delete(third, third + a.state.doc.child(2).nodeSize));
    b.type("?");
    reads.receive();
    expect(reads.count()).toBe(0);
    reads.restore();

    expect(a.text.startsWith("line\n 0\nline 2\n")).toBe(true);
    expect(a.text.endsWith("line 59!?")).toBe(true);
    a.check("after changes on both sides");
    settle([a, b]);
    expect(b.text).toBe(a.text);
    b.check("at the end");
  });
});

describe("a long page with a block this schema does not have", () => {
  it("does not read the list of blocks again when someone else types, also after local Enter and deletion next to that block", () => {
    const [a, b] = pair(11n, 12n, { b: { schema: newer } });
    a.fill(...Array.from({ length: 60 }, (_, i) => p(`line ${i}`)));
    settle([a, b]);
    b.dispatch(
      b.state.tr.insert(
        b.state.doc.child(0).nodeSize,
        newer.node("quote", null, [newer.text("quoted")]),
      ),
    );
    settle([a, b]);
    const reads = countLongReads(a, b);

    // Enter at the end of the block before the quote, and deletion of the
    // block after it.
    a.caretAt(1 + 6);
    a.dispatch(a.state.tr.split(a.state.selection.head));
    const third = a.state.doc.child(0).nodeSize + a.state.doc.child(1).nodeSize;
    a.dispatch(a.state.tr.delete(third, third + a.state.doc.child(2).nodeSize));
    b.caretAt(b.carets().at(-1)!);
    b.type("!");
    reads.receive();
    expect(reads.count()).toBe(0);
    reads.restore();

    settle([a, b]);
    expect(a.text.startsWith("line 0\n\nline 2\n")).toBe(true);
    expect(b.text.startsWith("line 0\nquoted\n\nline 2\n")).toBe(true);
    expect(b.text.endsWith("line 59!")).toBe(true);
    a.check("at the end");
    b.check("at the end");
  });
});

// Two changes that are each fine can leave Loro with content the schema
// refuses. Every editor then shows the same completed content, and none
// writes it: each of them would write its own.
describe("content that the schema refuses", () => {
  const three = (): Replica[] => {
    const all = [
      new Replica("a", 11n),
      new Replica("b", 12n),
      new Replica("c", 13n),
    ];
    connect(all);
    return all;
  };
  const blocksInLoro = (replica: Replica) =>
    storedShape(replica.doc.getMap("doc")).children as unknown[];

  it("shows one empty paragraph to everyone when two people delete one of the last two blocks each, and writes it when someone types", () => {
    const [a, b, c] = three();
    a.fill(p("one"), p("two"));
    settle([a, b, c]);
    a.dispatch(a.state.tr.delete(0, 5));
    b.dispatch(b.state.tr.delete(5, 10));
    c.receive(a, 99);
    c.receive(b, 99);
    settle([a, b, c]);
    for (const replica of [a, b, c]) {
      expect(replica.state.doc.toJSON()).toEqual({
        type: "doc",
        content: [{ type: "paragraph" }],
      });
      // Nobody wrote the paragraph: three people would have written three.
      expect(blocksInLoro(replica)).toEqual([]);
    }
    c.caretAt(1);
    c.type("hi");
    settle([a, b, c]);
    for (const replica of [a, b, c]) {
      expect(replica.text).toBe("hi");
      expect(replica.inside()).toEqual([["hi"]]);
      replica.check("after typing in the paragraph");
    }
  });

  it("shows one empty item to everyone when two people delete one of the two items of a list each, and writes it when someone types", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const [a, b, c] = three();
    a.fill(
      p("x"),
      schema.node("bulletList", null, [item("one"), item("two")]),
      p("y"),
    );
    settle([a, b, c]);
    a.dispatch(a.state.tr.delete(4, 11));
    b.dispatch(b.state.tr.delete(11, 18));
    c.receive(a, 99);
    c.receive(b, 99);
    settle([a, b, c]);
    const itemsInLoro = (replica: Replica) =>
      (blocksInLoro(replica)[1] as { children: unknown[] }).children.length;
    for (const replica of [a, b, c]) {
      expect(replica.state.doc.child(1).toJSON()).toEqual({
        type: "bulletList",
        content: [{ type: "listItem", content: [{ type: "paragraph" }] }],
      });
      expect(itemsInLoro(replica)).toBe(0);
    }
    // Typing elsewhere does not write the item either.
    a.caretAt(1 + 1);
    a.type("!");
    settle([a, b, c]);
    expect(itemsInLoro(b)).toBe(0);
    c.caretAt(7); // in the paragraph of the item
    c.type("hi");
    settle([a, b, c]);
    for (const replica of [a, b, c]) {
      expect(replica.text).toBe("x!\nhi\ny");
      expect(itemsInLoro(replica)).toBe(1);
      replica.check("after typing in the item");
    }
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  // What the schema requires is not written when the page is opened either:
  // two people who open it at the same moment would each write their own,
  // and the step would be in the undo history of someone who did nothing.
  it("writes nothing to Loro, and adds no undo step, when someone opens a page that has no block left", () => {
    const [a, b] = pair();
    a.fill(p("one"), p("two"));
    settle([a, b]);
    a.dispatch(a.state.tr.delete(0, 5));
    b.dispatch(b.state.tr.delete(5, 10));
    settle([a, b]);
    expect(blocksInLoro(a)).toEqual([]);
    const page = a.doc.export({ mode: "snapshot" });
    const c = new Replica("c", 21n, { from: page });
    const d = new Replica("d", 22n, { from: page });
    connect([a, c, d]);
    for (const replica of [c, d]) {
      expect(replica.state.doc.toJSON()).toEqual({
        type: "doc",
        content: [{ type: "paragraph" }],
      });
      expect(blocksInLoro(replica)).toEqual([]);
    }
    expect(c.undo()).toBe(false);
    settle([a, c, d]);
    expect(blocksInLoro(a)).toEqual([]);
    d.caretAt(1);
    d.type("hi");
    settle([a, c, d]);
    for (const replica of [a, c, d]) {
      expect(replica.inside()).toEqual([["hi"]]);
      replica.check("after typing in the paragraph");
    }
  });

  it("writes nothing to Loro when someone opens a page whose list has no item left", () => {
    const [a, b] = pair();
    a.fill(p("x"), schema.node("bulletList", null, [item("one"), item("two")]));
    settle([a, b]);
    a.dispatch(a.state.tr.delete(4, 11));
    b.dispatch(b.state.tr.delete(11, 18));
    settle([a, b]);
    const itemsInLoro = (replica: Replica) =>
      (blocksInLoro(replica)[1] as { children: unknown[] }).children.length;
    expect(itemsInLoro(a)).toBe(0);
    const c = new Replica("c", 21n, {
      from: a.doc.export({ mode: "snapshot" }),
    });
    expect(c.state.doc.child(1).toJSON()).toEqual({
      type: "bulletList",
      content: [{ type: "listItem", content: [{ type: "paragraph" }] }],
    });
    expect(itemsInLoro(c)).toBe(0);
    expect(c.undo()).toBe(false);
  });
});

// Devices on different versions of the app edit the same document: one has a
// block type, an inline node or a mark that the schema of another lacks.
// Whoever cannot show some content leaves it in Loro for everyone, and edits
// around it as if it were not there.
describe("content this schema cannot show", () => {
  const orders: [string, bigint, bigint][] = [
    ["the older version has the lower peer id", 11n, 12n],
    ["the newer version has the lower peer id", 12n, 11n],
  ];
  /** a runs the schema of these tests, b a newer one. */
  const versions = (ia: bigint, ib: bigint) =>
    pair(ia, ib, { b: { schema: newer } });
  const agree = (a: Replica, b: Replica, where: string) => {
    settle([a, b]);
    a.check(where);
    b.check(where);
    expect(storedShape(a.doc.getMap("doc")), where).toEqual(
      storedShape(b.doc.getMap("doc")),
    );
  };
  const quiet = () => vi.spyOn(console, "error").mockImplementation(() => {});
  /** Select all the text one sees, and delete it. */
  const deleteAll = (replica: Replica) =>
    replica.dispatch(
      replica.state.tr
        .setSelection(
          TextSelection.create(
            replica.state.doc,
            1,
            replica.state.doc.content.size - 1,
          ),
        )
        .deleteSelection(),
    );

  for (const [order, ia, ib] of orders) {
    describe(`a mark (${order})`, () => {
      const underlined = (): [Replica, Replica] => {
        const [a, b] = versions(ia, ib);
        a.fill(p("one two"));
        settle([a, b]);
        b.dispatch(
          b.state.tr.addMark(1 + 4, 1 + 7, newer.marks.underline.create()),
        );
        settle([a, b]);
        return [a, b];
      };
      /** The first block, without its attributes. */
      const runs = (replica: Replica) => {
        const { attrs: _, ...block } = replica.state.doc.child(0).toJSON();
        return block;
      };

      it("shows the text under a mark it does not have, and keeps both when it types in the block", () => {
        const errors = quiet();
        const [a, b] = underlined();
        expect(a.text).toBe("one two");
        a.caretAt(1);
        a.type("X");
        agree(a, b, "after a typed");
        expect(a.text).toBe("Xone two");
        expect(runs(b)).toEqual({
          type: "paragraph",
          content: [
            { type: "text", text: "Xone " },
            { type: "text", text: "two", marks: [{ type: "underline" }] },
          ],
        });
        expect(errors).not.toHaveBeenCalled();
        errors.mockRestore();
      });

      it("leaves a mark it does not have when it makes the text bold, then plain again", () => {
        const [a, b] = underlined();
        a.dispatch(a.state.tr.addMark(1, 1 + 7, schema.marks.bold.create()));
        agree(a, b, "after bold");
        expect(runs(b)).toEqual({
          type: "paragraph",
          content: [
            { type: "text", text: "one ", marks: [{ type: "bold" }] },
            {
              type: "text",
              text: "two",
              marks: [{ type: "bold" }, { type: "underline" }],
            },
          ],
        });
        a.dispatch(a.state.tr.removeMark(1, 1 + 7, schema.marks.bold));
        agree(a, b, "after plain");
        expect(runs(b)).toEqual({
          type: "paragraph",
          content: [
            { type: "text", text: "one " },
            { type: "text", text: "two", marks: [{ type: "underline" }] },
          ],
        });
      });

      it("brings back text under a mark it does not have, with the mark, when it undoes deleting it", () => {
        const errors = quiet();
        const [a, b] = underlined();
        a.dispatch(a.state.tr.delete(1 + 3, 1 + 7));
        agree(a, b, "after a deleted");
        expect(b.text).toBe("one");
        expect(a.undo()).toBe(true);
        agree(a, b, "after a undid");
        expect(a.text).toBe("one two");
        expect(runs(b)).toEqual({
          type: "paragraph",
          content: [
            { type: "text", text: "one " },
            { type: "text", text: "two", marks: [{ type: "underline" }] },
          ],
        });
        expect(errors).not.toHaveBeenCalled();
        errors.mockRestore();
      });

      it("gives what it types inside text under a mark it does not have that mark, for the others", () => {
        const [a, b] = underlined();
        a.caretAt(1 + 6); // tw|o
        a.type("X");
        agree(a, b, "after a typed");
        expect(a.text).toBe("one twXo");
        expect(runs(b)).toEqual({
          type: "paragraph",
          content: [
            { type: "text", text: "one " },
            { type: "text", text: "twXo", marks: [{ type: "underline" }] },
          ],
        });
        // The caret of a stays after what it typed.
        expect(a.state.selection.head).toBe(1 + 7);
      });
    });

    describe(`a block (${order})`, () => {
      /** "one", a quote b adds, "two". */
      const quoted = (): [Replica, Replica] => {
        const [a, b] = versions(ia, ib);
        a.fill(p("one"), p("two"));
        settle([a, b]);
        b.dispatch(
          b.state.tr.insert(
            5,
            newer.node("quote", null, [newer.text("quoted")]),
          ),
        );
        settle([a, b]);
        return [a, b];
      };
      const blocks = (replica: Replica) =>
        readKids(replica.doc.getMap("doc"), true)!.toArray().length;

      it("keeps a block of a type it does not have when it types in the block before it", () => {
        const errors = quiet();
        const [a, b] = quoted();
        expect(a.text).toBe("one\ntwo");
        expect(b.text).toBe("one\nquoted\ntwo");
        a.caretAt(1 + 3);
        a.type("!");
        agree(a, b, "after a typed");
        expect(a.text).toBe("one!\ntwo");
        expect(b.text).toBe("one!\nquoted\ntwo");
        expect(blocks(a)).toBe(3);
        expect(errors).not.toHaveBeenCalled();
        errors.mockRestore();
      });

      it("keeps it when it types in the block after it, and when it deletes everything it sees", () => {
        const [a, b] = quoted();
        a.caretAt(6 + 3);
        a.type("!");
        agree(a, b, "after a typed");
        expect(b.text).toBe("one\nquoted\ntwo!");
        deleteAll(a);
        agree(a, b, "after a deleted all it sees");
        expect(a.text).toBe("");
        expect(b.text).toBe("\nquoted");
      });

      it("puts a block it adds between the block before the quote and the one after, after the quote", () => {
        const [a, b] = quoted();
        a.caretAt(1 + 3);
        a.dispatch(a.state.tr.split(a.state.selection.from));
        a.type("new");
        agree(a, b, "after a pressed Enter and typed");
        expect(a.text).toBe("one\nnew\ntwo");
        expect(b.text).toBe("one\nquoted\nnew\ntwo");
        expect(a.state.selection.head).toBe(5 + 1 + 3);
      });

      it("leaves the quote after the block before it when that block is created again", () => {
        const [a, b] = quoted();
        // To a code block: another content, so the paragraph is not kept.
        a.dispatch(a.state.tr.setNodeMarkup(0, schema.nodes.codeBlock));
        agree(a, b, "after a changed the type");
        expect(b.text).toBe("one\nquoted\ntwo");
      });

      it("keeps its caret in its text while the other types in the quote and adds another before it", () => {
        const [a, b] = quoted();
        a.caretAt(6 + 2); // tw|o
        b.caretAt(6 + 6); // quoted|
        b.type(" more");
        agree(a, b, "after b typed in the quote");
        expect(a.state.selection.head).toBe(6 + 2);
        b.dispatch(
          b.state.tr.insert(
            5,
            newer.node("quote", null, [newer.text("again")]),
          ),
        );
        agree(a, b, "after b added a quote");
        expect(b.text).toBe("one\nagain\nquoted more\ntwo");
        expect(a.state.selection.head).toBe(6 + 2);
      });

      it("keeps the caret of the other in its text when it types before it", () => {
        const [a, b] = quoted();
        b.caretAt(14 + 2); // tw|o, after the quote
        a.caretAt(1);
        a.type("X");
        agree(a, b, "after a typed");
        expect(b.state.selection.head).toBe(15 + 2);
      });

      it("sends a cursor that the other finds where it is, and finds the cursor of the other", () => {
        const [a, b] = quoted();
        const cursorOf = (replica: Replica, pos: number) =>
          convertPmSelectionToCursors(
            replica.state.doc,
            { anchor: pos, head: pos } as Selection,
            loroSyncPluginKey.getState(replica.state)!,
          ).anchor!;
        const find = (replica: Replica, cursor: Cursor) =>
          locateCursor(
            cursor,
            replica.doc,
            loroSyncPluginKey.getState(replica.state)!.mapping,
          )?.pos;
        // tw|o: after the quote for b, right after "one" for a.
        expect(find(b, cursorOf(a, 6 + 2))).toBe(14 + 2);
        expect(find(a, cursorOf(b, 14 + 2))).toBe(6 + 2);
        // |two
        expect(find(b, cursorOf(a, 6))).toBe(14);
        expect(find(a, cursorOf(b, 14))).toBe(6);
        // Between two blocks: the quote stays after "one".
        expect(find(b, cursorOf(a, 5))).toBe(13);
        expect(find(a, cursorOf(b, 5))).toBe(5);
        expect(find(a, cursorOf(b, 13))).toBe(5);
        // In the quote: nowhere a can show.
        expect(find(a, cursorOf(b, 6 + 3))).toBeUndefined();
      });

      it("shows an empty paragraph when the only block is one it cannot show, and writes what it types after that block", () => {
        const [a, b] = versions(ia, ib);
        b.fill(newer.node("quote", null, [newer.text("quoted")]));
        settle([a, b]);
        expect(a.state.doc.toJSON()).toEqual({
          type: "doc",
          content: [{ type: "paragraph" }],
        });
        expect(blocks(a)).toBe(1);
        a.caretAt(1);
        a.type("hi");
        agree(a, b, "after a typed");
        expect(a.text).toBe("hi");
        expect(b.text).toBe("quoted\nhi");
      });

      it("keeps the quote when it undoes what it did around it", () => {
        const [a, b] = quoted();
        a.caretAt(6 + 3);
        a.type("!");
        settle([a, b]);
        deleteAll(a);
        settle([a, b]);
        expect(a.undo()).toBe(true);
        agree(a, b, "after the first undo");
        expect(a.text).toBe("one\ntwo!");
        expect(b.text).toBe("one\nquoted\ntwo!");
        expect(a.undo()).toBe(true);
        agree(a, b, "after the second undo");
        expect(b.text).toBe("one\nquoted\ntwo");
      });
    });

    describe(`an inline node (${order})`, () => {
      it("keeps an inline node of a type it does not have when it types around it", () => {
        const errors = quiet();
        const [a, b] = versions(ia, ib);
        a.fill(p("one two"));
        settle([a, b]);
        b.dispatch(b.state.tr.insert(1 + 4, newer.nodes.tag.create()));
        settle([a, b]);
        // In maps it is not shown; in the text it is its character.
        const shown = byInline("", NODE);
        expect(a.text).toBe(`one ${shown}two`);
        a.caretAt(1 + 7 + shown.length);
        a.type("!");
        a.caretAt(1);
        a.type("X");
        agree(a, b, "after a typed");
        expect(a.text).toBe(`Xone ${shown}two!`);
        expect(b.inside()).toEqual(
          byInline([["Xone ", "@", "two!"]], [[`Xone ${NODE}two!`]]),
        );
        expect(a.state.selection.head).toBe(2);
        expect(errors).not.toHaveBeenCalled();
        errors.mockRestore();
      });
    });

    describe(`an attribute (${order})`, () => {
      /** "one" and the heading "two", each given an id by b. */
      const named = (): [Replica, Replica] => {
        const [a, b] = versions(ia, ib);
        a.fill(
          p("one"),
          schema.node("heading", { level: 1 }, [schema.text("two")]),
        );
        settle([a, b]);
        b.dispatch(
          b.state.tr
            .setNodeAttribute(0, "id", "first")
            .setNodeAttribute(5, "id", "second"),
        );
        settle([a, b]);
        return [a, b];
      };
      const blocks = (replica: Replica) =>
        replica.state.doc
          .toJSON()
          .content.map((block: { type: string; attrs?: object }) => ({
            type: block.type,
            attrs: block.attrs,
          }));

      it("keeps an attribute it does not have when it types in the block", () => {
        const [a, b] = named();
        a.caretAt(1 + 3);
        a.type("!");
        a.caretAt(6 + 3 + 1);
        a.type("?");
        agree(a, b, "after a typed");
        expect(b.text).toBe("one!\ntwo?");
        expect(blocks(b)).toEqual([
          { type: "paragraph", attrs: { id: "first" } },
          { type: "heading", attrs: { level: 1, id: "second" } },
        ]);
      });

      it("changes an attribute it has, and keeps the one it does not", () => {
        const [a, b] = named();
        a.dispatch(a.state.tr.setNodeAttribute(5, "level", 2));
        agree(a, b, "after a changed the level");
        expect(blocks(a)[1]).toEqual({ type: "heading", attrs: { level: 2 } });
        expect(blocks(b)[1]).toEqual({
          type: "heading",
          attrs: { level: 2, id: "second" },
        });
      });

      it("keeps it when it turns the heading into a paragraph, and when it undoes that", () => {
        const [a, b] = named();
        a.dispatch(a.state.tr.setBlockType(6, 6, schema.nodes.paragraph));
        agree(a, b, "after a made it a paragraph");
        expect(blocks(b)).toEqual([
          { type: "paragraph", attrs: { id: "first" } },
          { type: "paragraph", attrs: { id: "second" } },
        ]);
        expect(a.undo()).toBe(true);
        agree(a, b, "after a undid");
        expect(blocks(b)).toEqual([
          { type: "paragraph", attrs: { id: "first" } },
          { type: "heading", attrs: { level: 1, id: "second" } },
        ]);
      });
    });
  }
});

// A caret between two blocks, as a node selection has at both ends. In a
// tree it is said by the block next to it, and travels as a Loro cursor that
// no document holds; in a list it is a cursor in the list.
describe("a place between two blocks", () => {
  const cursorAt = (replica: Replica, pos: number): Cursor =>
    convertPmSelectionToCursors(
      replica.state.doc,
      { anchor: pos, head: pos } as Selection,
      loroSyncPluginKey.getState(replica.state)!,
    ).anchor!;
  const find = (replica: Replica, cursor: Cursor) =>
    locateCursor(
      cursor,
      replica.doc,
      loroSyncPluginKey.getState(replica.state)!.mapping,
    )?.pos;

  it("is found after the last block, through the bytes a cursor is sent as, when the other adds a block after it", () => {
    const [a, b] = pair();
    a.fill(p("alpha"), p("bravo"));
    settle([a, b]);
    const sent = Cursor.decode(cursorAt(a, 14).encode());
    b.dispatch(b.state.tr.insert(14, p("charlie")));
    settle([a, b]);
    // A list ties the cursor to its end.
    expect(find(a, sent)).toBe(byStore(23, 14));
    expect(find(b, sent)).toBe(byStore(23, 14));
  });

  it("is found inside a list and an item, and at the start of the page", () => {
    const [a, b] = pair();
    a.fill(p("alpha"), schema.node("bulletList", null, [item("one")]));
    settle([a, b]);
    // Before the item's paragraph, before the item, before the list.
    for (const pos of [9, 8, 7, 0]) {
      expect(find(b, cursorAt(a, pos)), `at ${pos}`).toBe(pos);
    }
  });

  it("follows the block after it when the other moves that block", () => {
    const [a, b] = pair();
    a.fill(p("alpha"), p("bravo"), p("charlie"));
    settle([a, b]);
    const before = cursorAt(a, 14); // |charlie
    b.move(2, 0);
    settle([a, b]);
    expect(a.text).toBe("charlie\nalpha\nbravo");
    // A list cannot move a block: the cursor's block is gone, and it falls
    // to the end.
    expect(find(a, before)).toBe(byStore(23, 0));
  });

  it("is gone with the block that said it", () => {
    const [a, b] = pair();
    a.fill(p("alpha"), p("bravo"));
    settle([a, b]);
    const before = cursorAt(a, 7); // |bravo
    b.dispatch(b.state.tr.delete(7, 14));
    settle([a, b]);
    // A list keeps the cursor at the place the block was in.
    expect(find(a, before)).toBe(byStore(7, undefined));
  });

  it("puts a block's selection back over its text on undo when the other added a block before it", () => {
    const [a, b] = pair();
    a.fill(p("alpha"), p("bravo"), p("charlie"));
    settle([a, b]);
    a.dispatch(a.state.tr.setSelection(NodeSelection.create(a.state.doc, 7)));
    // A change elsewhere that leaves the selection on "bravo".
    a.dispatch(a.state.tr.insertText("X", 15));
    b.dispatch(b.state.tr.insert(0, p("new")));
    a.receive(b, 99);
    expect(a.undo()).toBe(true);
    expect(a.text).toBe("new\nalpha\nbravo\ncharlie");
    const { from, to } = a.state.selection;
    expect([from, to]).toEqual([5 + 7 + 1, 5 + 7 + 6]);
  });

  it("puts the caret in the last of the empty blocks a redo brings back, when it was put elsewhere after the undo", () => {
    const a = new Replica("a", 11n);
    a.fill(p("alpha"), p("bravo"));
    a.dispatch(a.state.tr.insert(7, [p(""), p("")]));
    expect(a.text).toBe("alpha\n\n\nbravo");
    expect(a.undo()).toBe(true);
    a.caretAt(1);
    expect(a.redo()).toBe(true);
    expect(a.text).toBe("alpha\n\n\nbravo");
    expect(a.state.selection.head).toBe(7 + 2 + 1);
  });
});

describe("undo", () => {
  // Loro's UndoManager moves the cursors it keeps by the index of their
  // character. A cursor bound to the character before the caret was carried
  // into what someone else had inserted right before that character.
  it("puts the caret back where it was, after what someone else typed before it", () => {
    const [a, b] = pair();
    a.fill(p("abcdef"));
    settle([a, b]);
    a.caretAt(1 + 3);
    a.type("X");
    b.caretAt(1 + 2);
    b.type("ZZ");
    a.receive(b, 99);
    expect(a.undo()).toBe(true);
    expect(a.text).toBe("abZZcdef");
    a.type("!");
    expect(a.text).toBe("abZZc!def");
  });

  it("puts the caret back after its character when someone else typed at the start of the block", () => {
    const [a, b] = pair();
    a.fill(p("abc"));
    settle([a, b]);
    a.caretAt(1 + 1);
    a.type("X");
    b.caretAt(1);
    b.type("bbb");
    a.receive(b, 99);
    expect(a.undo()).toBe(true);
    expect(a.text).toBe("bbbabc");
    expect(a.state.selection.head).toBe(1 + 4);
  });
});

// The `undo` and `redo` commands finish their work before they return. An
// application that calls the undo manager itself gets less: when the change
// arrives the plugin cannot tell a redo from an undo, and the selection is
// put back from a timer.
describe("known limits: the undo manager called without the commands", () => {
  const manager = (replica: Replica) =>
    loroUndoPluginKey.getState(replica.state)!.undoManager;
  const typed = (): Replica => {
    const a = new Replica("a", 11n);
    a.fill(p("one quick brown fox"), p("second paragraph"));
    vi.advanceTimersByTime(2000);
    a.caretAt(1 + 9);
    vi.advanceTimersByTime(2000);
    a.type("AAA");
    vi.advanceTimersByTime(2000);
    return a;
  };

  it("with the commands, a redo puts the caret after what it brings back", () => {
    const a = typed();
    expect(a.undo()).toBe(true);
    expect(a.state.selection.head).toBe(1 + 9);
    expect(a.redo()).toBe(true);
    expect(a.text).toBe("one quickAAA brown fox\nsecond paragraph");
    expect(a.state.selection.head).toBe(1 + 12);
  });

  it("leaves the caret before what a redo brings back", () => {
    const a = typed();
    expect(manager(a).undo()).toBe(true);
    vi.runAllTimers();
    expect(a.state.selection.head).toBe(1 + 9);
    expect(manager(a).redo()).toBe(true);
    vi.runAllTimers();
    expect(a.text).toBe("one quickAAA brown fox\nsecond paragraph");
    // Wanted: 1 + 12, after "AAA".
    expect(a.state.selection.head).toBe(1 + 9);
    a.check("after the redo");
  });

  it("types a key that follows an undo at once where the caret was before the undo", () => {
    const a = typed();
    a.caretAt(1 + 1);
    vi.advanceTimersByTime(2000);
    expect(manager(a).undo()).toBe(true);
    a.type("x");
    vi.runAllTimers();
    // Wanted: "one quickx brown fox", the key typed where the undone text was.
    expect(a.text).toBe("oxne quick brown fox\nsecond paragraph");
    a.check("after the key");
  });
});

describe("moving a block", () => {
  it("keeps what one types in a block that stays when the other moves another block past it", () => {
    for (const [from, to, moved] of [
      [0, 3, "bravo-B\ncharlie\ndelta\nalpha"],
      [3, 0, "delta\nalpha\nbravo-B\ncharlie"],
      [2, 1, "alpha\ncharlie\nbravo-B\ndelta"],
    ] as const) {
      const [a, b] = pair();
      a.fill(p("alpha"), p("bravo"), p("charlie"), p("delta"));
      settle([a, b]);
      a.move(from, to);
      b.caretAt(7 + 1 + 5); // the end of "bravo"
      b.type("-B");
      settle([a, b]);
      expect(a.text).toBe(moved);
      expect(b.text).toBe(moved);
    }
  });

  // In a list the moved block is created again. Its container is not given
  // to another block of the same change, which would get what someone typed
  // in it. In a tree the block is moved, with what was typed in it.
  it("does not put what one types in a block that the other moves into a block added with the move", () => {
    const [a, b] = pair();
    a.fill(p("alpha"), p("bravo"), p("charlie"));
    settle([a, b]);
    b.caretAt(14 + 1 + 7); // the end of "charlie"
    b.type("-B");
    const charlie = a.state.doc.child(2);
    const tr = a.state.tr.delete(14, 23).insert(0, charlie);
    a.dispatchMoving(charlie, tr.insert(tr.doc.content.size, p("new")));
    settle([a, b]);
    expect(a.text).toBe(
      byStore("charlie\nalpha\nbravo\nnew", "charlie-B\nalpha\nbravo\nnew"),
    );
    expect(b.text).toBe(a.text);
  });

  it("does not put what one types in a block that the other moves into a block of another type added with the move", () => {
    const [a, b] = pair();
    a.fill(p("alpha"), p("bravo"), p("charlie"));
    settle([a, b]);
    b.caretAt(14 + 1 + 7); // the end of "charlie"
    b.type("-B");
    const charlie = a.state.doc.child(2);
    const tr = a.state.tr.delete(14, 23).insert(0, charlie);
    const heading = schema.node("heading", null, [schema.text("new")]);
    a.dispatchMoving(charlie, tr.insert(tr.doc.content.size, heading));
    settle([a, b]);
    expect(a.text).toBe(
      byStore("charlie\nalpha\nbravo\nnew", "charlie-B\nalpha\nbravo\nnew"),
    );
    expect(b.text).toBe(a.text);
  });

  // The end of the block at `index` of the page.
  const endOf = (replica: Replica, index: number): number => {
    let pos = 0;
    for (let i = 0; i <= index; i++) {
      pos += replica.state.doc.child(i).nodeSize;
    }
    return pos - 1;
  };

  // A move that swaps two neighbours is the same change as a move of the
  // other one the other way. The change says which block moved: that one is
  // written again, and the one it passes keeps its container.
  it("keeps what one types in the neighbour a block changes places with, up or down, whichever of the two moves", () => {
    for (const mover of [0, 1]) {
      // The neighbour is at index `to` before the move, where the other
      // types: the move has not reached them yet.
      for (const [from, to, expected] of [
        [1, 2, "alpha\ncharlie-T\nbravo\ndelta"],
        [2, 1, "alpha\ncharlie\nbravo-T\ndelta"],
        [0, 1, "bravo-T\nalpha\ncharlie\ndelta"],
        [3, 2, "alpha\nbravo\ndelta\ncharlie-T"],
      ] as const) {
        const people = pair();
        const moving = people[mover];
        const typing = people[1 - mover];
        moving.fill(p("alpha"), p("bravo"), p("charlie"), p("delta"));
        settle(people);
        moving.move(from, to);
        typing.caretAt(endOf(typing, to));
        typing.type("-T");
        settle(people);
        for (const person of people) {
          expect(person.text, `${from} to ${to}, by ${moving.name}`).toBe(
            expected,
          );
        }
      }
    }
  });

  it("keeps what one types in a block that another passes, however the transaction says the move", () => {
    const base = ["alpha", "bravo", "charlie", "delta", "echo"];
    for (const how of ["delete first", "insert first", "one step"] as const) {
      for (const [from, to, expected] of [
        [1, 3, "alpha\ncharlie-T\ndelta\nbravo\necho"],
        [3, 1, "alpha\ndelta\nbravo\ncharlie-T\necho"],
        [1, 2, "alpha\ncharlie-T\nbravo\ndelta\necho"],
      ] as const) {
        const [a, b] = pair();
        a.fill(...base.map((text) => p(text)));
        settle([a, b]);
        a.move(from, to, how);
        // The end of "charlie", before the move reaches b.
        b.caretAt(7 + 7 + 1 + 7);
        b.type("-T");
        settle([a, b]);
        const label = `${from} to ${to}, ${how}`;
        expect(b.text, label).toBe(a.text);
        if (how === "one step" && Math.abs(from - to) === 1) {
          // One step that writes two neighbours again in the other order
          // does not say which of them moved: what was typed in either is
          // kept in it, or lost, never put in the other.
          expect([expected, expected.replace("-T", "")], label).toContain(
            a.text,
          );
        } else {
          expect(a.text, label).toBe(expected);
        }
      }
    }
  });

  it("keeps what one types in an empty paragraph that an empty paragraph moves past", () => {
    for (const mover of [0, 1]) {
      for (const [from, to, typeAt, expected] of [
        // The second empty paragraph moves up: the first is now third.
        [2, 1, 1, "x\n\nT\ny"],
        // The first moves down: the second is now second.
        [1, 2, 2, "x\nT\n\ny"],
      ] as const) {
        const people = pair();
        const moving = people[mover];
        const typing = people[1 - mover];
        moving.fill(p("x"), p(""), p(""), p("y"));
        settle(people);
        moving.move(from, to);
        // Before the move reaches it: in the block that does not move.
        typing.caretAt(endOf(typing, typeAt));
        typing.type("T");
        settle(people);
        for (const person of people) {
          expect(person.text, `${from} to ${to}, by ${moving.name}`).toBe(
            expected,
          );
        }
      }
    }
  });
});

// ProseMirror's copy-drag (Alt-drag) keeps whole blocks as the same node
// objects, and so can a command that duplicates a block: one node is then at
// two places of the page, each with its own container.
describe("a block that is in the page twice as the same node", () => {
  const orders = [
    ["a first", 11n, 12n],
    ["b first", 12n, 11n],
  ] as const;
  const twice = (aPeer: bigint, bPeer: bigint): [Replica, Replica] => {
    const [a, b] = pair(aPeer, bPeer);
    a.fill(p("hello"));
    settle([a, b]);
    const block = a.state.doc.child(0);
    a.dispatch(a.state.tr.insert(a.state.doc.content.size, block));
    settle([a, b]);
    expect(a.state.doc.child(1)).toBe(a.state.doc.child(0));
    expect(b.text).toBe("hello\nhello");
    return [a, b];
  };

  for (const [order, aPeer, bPeer] of orders) {
    it(`keeps the caret in the copy it is in when the other types in that copy (${order})`, () => {
      const [a, b] = twice(aPeer, bPeer);
      a.caretAt(1 + 2); // he|llo, in the first copy
      b.caretAt(1);
      b.type("X");
      a.receive(b, 99);
      expect(a.text).toBe("Xhello\nhello");
      expect(a.state.selection.head).toBe(1 + 3);
      a.type("!");
      settle([a, b]);
      expect(b.text).toBe("Xhe!llo\nhello");
    });

    it(`shows the caret to the other in the copy it is in (${order})`, () => {
      const [a, b] = twice(aPeer, bPeer);
      a.caretAt(1 + 2);
      const sent = convertPmSelectionToCursors(
        a.state.doc,
        a.state.selection,
        loroSyncPluginKey.getState(a.state)!,
      ).anchor!;
      const shown = locateCursor(
        sent,
        b.doc,
        loroSyncPluginKey.getState(b.state)!.mapping,
      );
      expect(shown?.pos).toBe(1 + 2);
    });

    it(`keeps the caret in the copy of a list it is in when the other types in that copy (${order})`, () => {
      const [a, b] = pair(aPeer, bPeer);
      a.fill(schema.node("bulletList", null, [item("one"), item("two")]));
      settle([a, b]);
      const list = a.state.doc.child(0);
      a.dispatch(a.state.tr.insert(a.state.doc.content.size, list));
      settle([a, b]);
      expect(b.text).toBe("one\ntwo\none\ntwo");
      const two = 1 + 7 + 2; // the start of "two", in the first list
      a.caretAt(two + 2); // tw|o
      b.caretAt(two);
      b.type("X");
      a.receive(b, 99);
      expect(a.text).toBe("one\nXtwo\none\ntwo");
      expect(a.state.selection.head).toBe(two + 3);
    });

    it(`puts the caret back in the copy it was in on undo (${order})`, () => {
      const [a, b] = twice(aPeer, bPeer);
      a.caretAt(1 + 2);
      a.type("Y");
      b.caretAt(1);
      b.type("X");
      a.receive(b, 99);
      expect(a.undo()).toBe(true);
      expect(a.text).toBe("Xhello\nhello");
      expect(a.state.selection.head).toBe(1 + 3);
    });
  }
});

describe("known limits", () => {
  const both = (base: Node[], aEdit: Edit, bEdit: Edit): string => {
    const [a, b] = pair();
    a.fill(...base);
    settle([a, b]);
    b.dispatch(bEdit(b.state));
    a.dispatch(aEdit(a.state));
    settle([a, b]);
    expect(b.state.doc.toJSON()).toEqual(a.state.doc.toJSON());
    return a.text;
  };

  it("loses what one types into a block that the other joins to the one before, at the same moment", () => {
    expect(
      both(
        [p("first"), p("second")],
        (s) => s.tr.join(7),
        (s) => s.tr.insertText(" typed-by-b", 7 + 1 + 6),
      ),
    ).toBe("firstsecond");
  });

  it("leaves in the first block what one types after the place where the other presses Enter, at the same moment", () => {
    expect(
      both(
        [p("one two three")],
        (s) => s.tr.split(1 + 4),
        (s) => s.tr.insertText("!", 1 + 13),
      ),
    ).toBe("one !\ntwo three");
  });

  // The second of them is a limit of this binding, not of Loro: a block
  // keeps its container through a change of type only between textblocks
  // that take the same content and marks.
  it("loses what one types in a block that the other turns into a type with other content rules, at the same moment", () => {
    expect(
      both(
        [p("hello world")],
        (s) => s.tr.setNodeMarkup(0, schema.nodes.codeBlock),
        (s) => s.tr.insertText(" there", 1 + 5),
      ),
    ).toBe("hello world");
  });

  it.skipIf(inText)(
    "leaves the text after an inline node that one inserts in the LoroText before it, away from what the other types at its end",
    () => {
      // Like Enter: the text after the new node moves to a new LoroText.
      const [a, b] = pair();
      a.fill(p("abcdef"));
      settle([a, b]);
      b.caretAt(1 + 6);
      b.type("!");
      a.dispatch(
        a.state.tr.insert(1 + 3, schema.nodes.mention.create({ name: "m" })),
      );
      settle([a, b]);
      expect(a.inside()).toEqual([["abc!", "@", "def"]]);
      expect(b.inside()).toEqual([["abc!", "@", "def"]]);
    },
  );

  it.skipIf(inText)("does not store a mark put on an inline node", () => {
    const [a, b] = pair();
    a.fill(
      schema.node("paragraph", null, [
        schema.text("ab"),
        schema.nodes.mention.create({ name: "m" }),
      ]),
    );
    a.dispatch(a.state.tr.addMark(1, 1 + 3, schema.marks.bold.create()));
    settle([a, b]);
    expect(a.state.doc.firstChild?.child(1).marks.length).toBe(1);
    expect(b.state.doc.firstChild?.child(0).marks.length).toBe(1);
    expect(b.state.doc.firstChild?.child(1).marks.length).toBe(0);
  });

  // Loro cannot move a container in a list: the moved block is deleted and
  // created again. Not with the blocks in a tree.
  it("loses what one types in a block that the other moves, at the same moment", () => {
    const [a, b] = pair();
    a.fill(p("alpha"), p("bravo"), p("charlie"));
    settle([a, b]);
    a.move(0, 2);
    b.caretAt(1 + 5);
    b.type("-B");
    settle([a, b]);
    expect(b.text).toBe(
      byStore("bravo\ncharlie\nalpha", "bravo\ncharlie\nalpha-B"),
    );
  });

  // The same for a block put into a list, or taken out of one: it becomes a
  // child of another container. Not with the blocks in a tree.
  it("loses what one types in a block that the other puts into a list, at the same moment", () => {
    const [a, b] = pair();
    a.fill(p("alpha"), p("bravo"), p("charlie"));
    settle([a, b]);
    const bravo = a.state.doc.child(1);
    a.dispatch(
      a.state.tr.replaceWith(
        7,
        7 + bravo.nodeSize,
        schema.node("bulletList", null, [
          schema.node("listItem", null, [bravo]),
        ]),
      ),
    );
    b.caretAt(7 + 1 + 5);
    b.type("-B");
    settle([a, b]);
    expect(b.text).toBe(
      byStore("alpha\nbravo\ncharlie", "alpha\nbravo-B\ncharlie"),
    );
  });

  // When what the caret was bound to is gone, its place is found from the
  // text around the change. One delivery that also changes text before and
  // after leaves no such text to compare.
  it("leaves the caret in the first half when Enter before it arrives together with changes on both sides", () => {
    const [a, b] = pair();
    a.fill(p("Before."), p("Mine §tail"), p("After."));
    settle([a, b]);
    a.caretAt(9 + 1 + 6); // after §
    b.caretAt(1);
    b.type("w");
    b.caretAt(b.state.doc.content.size - 1);
    b.type("w");
    b.dispatch(b.state.tr.split(9 + 1 + 1 + 2)); // Mi|ne §tail
    a.receive(b, 99);
    a.type("!");
    expect(a.text).toBe("wBefore.\nMi!\nne §tail\nAfter.w");
  });

  // In maps the text after an inline node is in a LoroText of its own, which
  // stays when the node is removed.
  it.skipIf(inText)(
    "keeps one more LoroText in a block each time an inline node is added inside its text and removed",
    () => {
      const [a] = pair();
      a.fill(p("hello world"));
      for (let i = 0; i < 5; i++) {
        a.caretAt(1 + 2 + i);
        a.dispatch(
          a.state.tr.replaceSelectionWith(
            schema.nodes.mention.create({ name: "m" }),
            false,
          ),
        );
        const at = a.state.selection.head;
        a.dispatch(a.state.tr.delete(at - 1, at));
      }
      expect(a.text).toBe("hello world");
      expect(a.texts()).toEqual([6]);
    },
  );

  // Each type writes its own attributes; the other's stay in the container,
  // also when the block is next changed by someone.
  it("leaves the attributes of both types in Loro when two people change the type of a block at the same moment", () => {
    const [a, b] = pair();
    a.fill(p("hello"));
    settle([a, b]);
    a.dispatch(a.state.tr.setNodeMarkup(0, schema.nodes.heading, { level: 2 }));
    b.dispatch(
      b.state.tr.setNodeMarkup(0, schema.nodes.callout, { tone: "tip" }),
    );
    settle([a, b]);
    const stored = () =>
      (
        storedShape(a.doc.getMap("doc")) as {
          children: { nodeName: string; attributes: object }[];
        }
      ).children[0];
    expect(stored()).toEqual({
      nodeName: "callout",
      attributes: { tone: "tip", level: 2 },
      children: ["hello"],
    });
    // Nor does an edit in the block remove `level`: a newer version of the
    // app may give callouts a level, and this one cannot tell.
    a.caretAt(1);
    a.type("!");
    expect(stored().attributes).toEqual({ tone: "tip", level: 2 });
  });

  // Each writes the second half as a new block. In a tree two blocks added
  // at the same place by two people come in another order.
  it("doubles the end of a block when both press Enter in its middle at the same moment", () => {
    expect(
      both(
        [p("one two three")],
        (s) => s.tr.split(1 + 4),
        (s) => s.tr.split(1 + 8),
      ),
    ).toBe(byStore("one \ntwo three\nthree", "one \nthree\ntwo three"));
  });
});

// What the binding relies on in loro-crdt, kept as tests so that a new version
// that behaves differently is noticed.
describe("loro-crdt, as the binding uses it", () => {
  const docs = () => {
    const a = new LoroDoc();
    const b = new LoroDoc();
    a.setPeerId(1n);
    b.setPeerId(2n);
    a.getText("t").insert(0, "hello ");
    a.commit();
    b.import(a.export({ mode: "update" }));
    // Both type at the end before seeing the other.
    a.getText("t").insert(6, "aaa");
    a.commit();
    b.getText("t").insert(6, "bbb");
    b.commit();
    return { a, b };
  };

  it("a cursor made at the end of a text is not bound to a character, and ends up after what someone else typed there", () => {
    const { a, b } = docs();
    const atEnd = a.getText("t").getCursor(9);
    expect(atEnd?.pos()).toBeUndefined();
    a.import(b.export({ mode: "update" }));
    expect(a.getText("t").toString()).toBe("hello aaabbb");
    expect(atEnd && a.getCursorPos(atEnd)?.offset).toBe(12);
  });

  it("a cursor bound to the right side of the character before the caret stays after that character", () => {
    const { a, b } = docs();
    const afterLast = a.getText("t").getCursor(8, 1);
    expect(afterLast?.pos()).toEqual({ peer: "1", counter: 8 });
    a.import(b.export({ mode: "update" }));
    const found = afterLast && a.getCursorPos(afterLast);
    // The offset is that of the character; the caret is one further.
    expect(found?.offset).toBe(8);
    expect(found?.side).toBe(1);
  });

  it("subscribers are called during import and commit, not later", () => {
    const { a, b } = docs();
    let calls = 0;
    a.subscribe(() => calls++);
    a.import(b.export({ mode: "update" }));
    expect(calls).toBe(1);
    a.getText("t").insert(0, "x");
    a.commit();
    expect(calls).toBe(2);
  });
});
