// Several people editing one document at the same moment, through the real
// plugins. What is asserted is what a person expects: their sentence stays in
// one piece, their caret stays in their text, what they type is kept. That an
// editor equals its Loro document and that everyone ends up with the same
// document is checked too, but says nothing about whose text lands where.
import { LoroDoc } from "loro-crdt";
import type { Node } from "prosemirror-model";
import {
  type EditorState,
  TextSelection,
  type Transaction,
} from "prosemirror-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { p, pair, schema, settle } from "./replica";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

type Edit = (state: EditorState) => Transaction;

describe("typing at the same place", () => {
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

// Someone else changes the blocks around a caret. What should happen is what
// a person expects: their caret stays in their text, their typing is kept.
describe("while someone else changes the block", () => {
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

  it("does not store a mark put on an inline node", () => {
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

  // The same for a block put into a list, or taken out of one: it becomes a
  // child of another container.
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
    expect(b.text).toBe("alpha\nbravo\ncharlie");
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

  it("doubles the end of a block when both press Enter in its middle at the same moment", () => {
    expect(
      both(
        [p("one two three")],
        (s) => s.tr.split(1 + 4),
        (s) => s.tr.split(1 + 8),
      ),
    ).toBe("one \ntwo three\nthree");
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
