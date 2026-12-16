// A block moved one place up or down with Alt and an arrow, as the move key of
// an editor does, while the other types in it.
//
// In a tree the block is moved, and what the other types in it goes with it.
// In a plain list it is deleted and written again at its new place, and what
// the other typed in it at that moment is lost.
//
// Every test also checks what `Room.look` checks: screen, Loro document,
// selection, logged errors, the same document for both, and each person's
// cursor drawn where their caret is.
import { bothOrders, byStore, li, p, page, ul } from "./people";

bothOrders(
  "a paragraph moved down while the other types in it",
  async (open) => {
    const room = await open(page(p("alpha"), p("bravo"), p("charlie")));
    const [a, b] = room.people;
    await a.caret("al|pha");
    await b.caret("alpha|");
    await a.press("Alt+ArrowDown");
    await b.type("BB");
    await room.agree("then", {
      A: byStore(
        ["bravo", "al|pha", "charlie"],
        ["bravo", "al|phaBB", "charlie"],
      ),
      B: byStore(
        ["bravo", "alpha", "|charlie"],
        ["bravo", "alphaBB|", "charlie"],
      ),
    });
  },
);

bothOrders(
  "an item moved up with its sub-list while the other types in a sub-item",
  async (open) => {
    const room = await open(
      page(ul("first", li("second", ul("inner one", "inner two")))),
    );
    const [a, b] = room.people;
    await a.caret("sec|ond");
    await b.caret("inner two|");
    await a.press("Alt+ArrowUp");
    await b.type("BB");
    await room.agree("then", {
      A: [
        "- sec|ond",
        "  - inner one",
        byStore("  - inner two", "  - inner twoBB"),
        "- first",
      ],
      B: [
        "- second",
        "  - inner one",
        byStore("  - inner two", "  - inner twoBB|"),
        byStore("- first|", "- first"),
      ],
    });
  },
);

bothOrders("a move undone after the other typed in the block", async (open) => {
  const room = await open(page(p("alpha"), p("bravo"), p("charlie")));
  const [a, b] = room.people;
  await a.caret("al|pha");
  await a.press("Alt+ArrowDown");
  await room.sync();
  await b.caret("alpha|");
  await b.type("BB");
  await room.sync();
  await a.press("Mod+z");
  await room.agree("then", {
    A: [byStore("al|pha", "al|phaBB"), "bravo", "charlie"],
    B: byStore(
      ["alpha", "bravo|", "charlie"],
      ["alphaBB|", "bravo", "charlie"],
    ),
  });
});

for (const [where, cursorsFirst] of [
  ["", false],
  [", the cursor plugin before the sync plugin", true],
] as const) {
  bothOrders(`the other's caret in a block I move${where}`, async (open) => {
    const room = await open(page(p("alpha"), p("bravo"), p("charlie")), {
      cursorsFirst,
    });
    const [a, b] = room.people;
    await a.caret("alpha|");
    await room.sync();
    await b.caret("al|pha");
    await b.press("Alt+ArrowDown");
    // In a tree, A's caret moves with the block, and B draws it there. In a
    // plain list the block A's caret was in is deleted.
    await room.agree("then", {
      A: byStore(
        ["bravo", "alpha", "|charlie"],
        ["bravo", "alpha|", "charlie"],
      ),
      B: ["bravo", "al|pha", "charlie"],
    });
    await a.press("ArrowLeft");
    await room.agree("A moves the caret", {
      A: byStore(
        ["bravo", "alpha|", "charlie"],
        ["bravo", "alph|a", "charlie"],
      ),
      B: ["bravo", "al|pha", "charlie"],
    });
  });
}

// A block dragged with the mouse, as an editor's handle drags it (the test
// page drags with Alt held): one move of the block, past several others or
// into another list, while the other types in it.

bothOrders(
  "a paragraph dragged past two blocks while the other types in it",
  async (open) => {
    const room = await open(
      page(p("alpha"), p("bravo"), p("charlie"), p("delta")),
    );
    const [a, b] = room.people;
    await b.caret("alpha|");
    await a.caret("delta|");
    await a.drag("alpha", "charlie", "after");
    await b.type("BB");
    await room.agree("then", {
      A: byStore(
        ["bravo", "charlie", "|alpha", "delta"],
        ["bravo", "charlie", "|alphaBB", "delta"],
      ),
      B: byStore(
        ["bravo", "charlie", "alpha", "|delta"],
        ["bravo", "charlie", "alphaBB|", "delta"],
      ),
    });
  },
);

bothOrders(
  "an item dragged into another list while the other types in it",
  async (open) => {
    const room = await open(
      page(ul("one", "two"), p("between"), ul("three", "four")),
    );
    const [a, b] = room.people;
    await b.caret("two|");
    await a.caret("between|");
    await a.drag("two", "four", "before");
    await b.type("BB");
    await room.agree("then", {
      A: byStore(
        ["- one", "between", "- three", "- |two", "- four"],
        ["- one", "between", "- three", "- |twoBB", "- four"],
      ),
      B: byStore(
        ["- one", "between", "- three", "- two", "- four|"],
        ["- one", "between", "- three", "- twoBB|", "- four"],
      ),
    });
  },
);

bothOrders("a drag undone after the other typed in the block", async (open) => {
  const room = await open(page(p("alpha"), p("bravo"), p("charlie")));
  const [a, b] = room.people;
  await a.caret("charlie|");
  await a.drag("alpha", "charlie", "after");
  await room.sync();
  await b.caret("alpha|");
  await b.type("BB");
  await room.sync();
  await a.press("Mod+z");
  // The caret goes back where it was before the drag.
  await room.agree("then", {
    A: byStore(
      ["alpha", "bravo", "charlie|"],
      ["alphaBB", "bravo", "charlie|"],
    ),
    B: byStore(
      ["alpha", "bravo", "charlie|"],
      ["alphaBB|", "bravo", "charlie"],
    ),
  });
});
