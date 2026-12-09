// Several people editing one document at the same moment, through the real
// plugins. What is asserted is what a person expects: their sentence stays in
// one piece, their caret stays in their text, what they type is kept. That an
// editor equals its Loro document and that everyone ends up with the same
// document is checked too, but says nothing about whose text lands where.
import type { Node } from "prosemirror-model";
import { type EditorState, type Transaction } from "prosemirror-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { p, pair, schema, settle } from "./replica";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

type Edit = (state: EditorState) => Transaction;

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
