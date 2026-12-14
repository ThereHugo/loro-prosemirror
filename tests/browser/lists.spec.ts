// Lists, with two people in a real browser: Enter, Backspace, Tab and
// Shift+Tab in an item while the other types nearby.
//
// Every test also checks what `Room.look` checks: screen, Loro document,
// selection, logged errors, the same document for both, and each person's
// cursor drawn where their caret is.
import { bothOrders, byStore, expect, li, p, page, test, ul } from "./people";

/**
 * Puts the lines B typed in into what each of the two sees: with B's caret
 * for B, without it for A.
 */
const typedByB = (
  forA: string[],
  forB: string[],
  changed: { readonly [index: number]: string },
): void => {
  for (const [index, line] of Object.entries(changed)) {
    forA[Number(index)] = line.replace("|", "");
    forB[Number(index)] = line;
  }
};

const LIST = () =>
  page(p("intro"), ul("first item", "second item", "third item"), p("outro"));

const NESTED = () =>
  page(
    p("intro"),
    ul(
      li("first item", ul("nested one", "nested two", "nested three")),
      "last item",
    ),
    p("outro"),
  );

test.describe("two people type in a list", () => {
  bothOrders("in the same item, at two places", async (open) => {
    const room = await open(LIST());
    const [a, b] = room.people;
    await a.caret("second| item");
    await b.caret("second item|");
    await a.type("AA");
    await b.type("BB");
    await room.agree("then", {
      A: [
        "intro",
        "- first item",
        "- secondAA| itemBB",
        "- third item",
        "outro",
      ],
      B: [
        "intro",
        "- first item",
        "- secondAA itemBB|",
        "- third item",
        "outro",
      ],
    });
  });

  bothOrders(
    "in the same item, at the same place: each keeps their run",
    async (open, lower) => {
      const room = await open(LIST());
      const [a, b] = room.people;
      await a.caret("second| item");
      await b.caret("second| item");
      await a.type("AA");
      await b.type("BB");
      const rest = ["- third item", "outro"];
      await room.agree(
        "then",
        lower === "A"
          ? {
              A: ["intro", "- first item", "- secondAA|BB item", ...rest],
              B: ["intro", "- first item", "- secondAABB| item", ...rest],
            }
          : {
              A: ["intro", "- first item", "- secondBBAA| item", ...rest],
              B: ["intro", "- first item", "- secondBB|AA item", ...rest],
            },
      );
      await a.type("1");
      await b.type("2");
      await room.agree(
        "one more character each",
        lower === "A"
          ? {
              A: ["intro", "- first item", "- secondAA1|BB2 item", ...rest],
              B: ["intro", "- first item", "- secondAA1BB2| item", ...rest],
            }
          : {
              A: ["intro", "- first item", "- secondBB2AA1| item", ...rest],
              B: ["intro", "- first item", "- secondBB2|AA1 item", ...rest],
            },
      );
    },
  );

  bothOrders("in neighbouring items", async (open) => {
    const room = await open(LIST());
    const [a, b] = room.people;
    await a.caret("first item|");
    await b.caret("|second item");
    await a.type("AA");
    await b.type("BB");
    await room.agree("then", {
      A: [
        "intro",
        "- first itemAA|",
        "- BBsecond item",
        "- third item",
        "outro",
      ],
      B: [
        "intro",
        "- first itemAA",
        "- BB|second item",
        "- third item",
        "outro",
      ],
    });
  });

  bothOrders("in the same item, each key delivered at once", async (open) => {
    const room = await open(LIST());
    const [a, b] = room.people;
    await a.caret("second| item");
    await b.caret("second| item");
    for (const [x, y] of ["a1", "b2", "c3"]) {
      await a.type(x);
      await room.deliver(a, b);
      await b.type(y);
      await room.deliver(b, a);
    }
    await room.agree("then", {
      A: [
        "intro",
        "- first item",
        "- second123abc| item",
        "- third item",
        "outro",
      ],
      B: [
        "intro",
        "- first item",
        "- second123|abc item",
        "- third item",
        "outro",
      ],
    });
  });
});

test.describe("Enter at the end of an item while the other types", () => {
  for (const [where, spot, changed] of [
    ["in the item before", "first| item", { 1: "- firstBB| item" }],
    ["in the item after", "third| item", { 4: "- thirdBB| item" }],
    ["in the paragraph after the list", "out|ro", { 5: "outBB|ro" }],
    ["earlier in the same item", "sec|ond item", { 2: "- secBB|ond item" }],
    ["at the end of the same item", "second item|", { 2: "- second itemBB|" }],
  ] as const) {
    bothOrders(where, async (open) => {
      const room = await open(LIST());
      const [a, b] = room.people;
      await a.caret("second item|");
      await b.caret(spot);
      await a.press("Enter");
      await a.type("new");
      await b.type("BB");
      expect(await room.look("before anything is delivered", false)).toEqual(
        [],
      );
      const lines = [
        "intro",
        "- first item",
        "- second item",
        "- new",
        "- third item",
        "outro",
      ];
      const forA = [...lines];
      const forB = [...lines];
      typedByB(forA, forB, changed);
      forA[3] = "- new|";
      await room.agree("then", { A: forA, B: forB });
    });
  }
});

test.describe("Enter in the middle of an item while the other types", () => {
  bothOrders("before the cut", async (open) => {
    const room = await open(LIST());
    const [a, b] = room.people;
    await a.caret("second| item");
    await b.caret("sec|ond item");
    await a.press("Enter");
    await b.type("BB");
    await room.agree("then", {
      A: [
        "intro",
        "- first item",
        "- secBBond",
        "- | item",
        "- third item",
        "outro",
      ],
      B: [
        "intro",
        "- first item",
        "- secBB|ond",
        "-  item",
        "- third item",
        "outro",
      ],
    });
  });
});

test.describe("Enter on an empty item while the other types", () => {
  const WITH_EMPTY = () =>
    page(p("intro"), ul("first item", li(p()), "third item"), p("outro"));

  for (const [where, spot, changed] of [
    ["in the item before", "first| item", { 1: "- firstBB| item" }],
    ["in the paragraph after the list", "out|ro", { 4: "outBB|ro" }],
  ] as const) {
    bothOrders(`in the middle of the list, ${where}`, async (open) => {
      const room = await open(WITH_EMPTY());
      const [a, b] = room.people;
      await a.caretInBlock(2, "start");
      await b.caret(spot);
      await a.press("Enter");
      await b.type("BB");
      expect(await room.look("before anything is delivered", false)).toEqual(
        [],
      );
      // The empty item has become a paragraph between two lists.
      const lines = ["intro", "- first item", "", "- third item", "outro"];
      const forA = [...lines];
      const forB = [...lines];
      typedByB(forA, forB, changed);
      forA[2] = "|";
      await room.agree("then", { A: forA, B: forB });
      await a.type("A");
      forA[2] = "A|";
      forB[2] = "A";
      await room.agree("A types", { A: forA, B: forB });
    });
  }

  bothOrders("at the end of the list, in the item before", async (open) => {
    const room = await open(LIST());
    const [a, b] = room.people;
    await a.caret("third item|");
    await b.caret("third| item");
    await a.press("Enter");
    await room.sync();
    await a.press("Enter");
    await b.type("BB");
    await room.agree("then", {
      A: [
        "intro",
        "- first item",
        "- second item",
        "- thirdBB item",
        "|",
        "outro",
      ],
      B: [
        "intro",
        "- first item",
        "- second item",
        "- thirdBB| item",
        "",
        "outro",
      ],
    });
  });
});

test.describe("Backspace at the start of an item while the other types", () => {
  // The item becomes a second paragraph of the item before.
  for (const [where, spot, changed] of [
    ["in the item before", "first| item", { 1: "- firstBB| item" }],
    ["in the item after", "third| item", { 3: "- thirdBB| item" }],
  ] as const) {
    bothOrders(where, async (open) => {
      const room = await open(LIST());
      const [a, b] = room.people;
      await a.caret("|second item");
      await b.caret(spot);
      await a.press("Backspace");
      await b.type("BB");
      expect(await room.look("before anything is delivered", false)).toEqual(
        [],
      );
      const lines = [
        "intro",
        "- first item",
        "  second item",
        "- third item",
        "outro",
      ];
      const forA = [...lines];
      const forB = [...lines];
      typedByB(forA, forB, changed);
      forA[2] = "  |second item";
      await room.agree("then", { A: forA, B: forB });
    });
  }
});

test.describe("indent an item while the other types", () => {
  for (const [where, spot, changed] of [
    ["in the item before", "first| item", { 1: "- firstBB| item" }],
    ["in the item after", "third| item", { 3: "- thirdBB| item" }],
  ] as const) {
    bothOrders(where, async (open) => {
      const room = await open(LIST());
      const [a, b] = room.people;
      await a.caret("second item|");
      await b.caret(spot);
      await a.press("Tab");
      await b.type("BB");
      expect(await room.look("before anything is delivered", false)).toEqual(
        [],
      );
      const lines = [
        "intro",
        "- first item",
        "  - second item",
        "- third item",
        "outro",
      ];
      const forA = [...lines];
      const forB = [...lines];
      typedByB(forA, forB, changed);
      forA[2] = "  - second item|";
      await room.agree("then", { A: forA, B: forB });
      await a.type("A");
      forA[2] = "  - second itemA|";
      forB[2] = "  - second itemA";
      await room.agree("A types", { A: forA, B: forB });
    });
  }
});

test.describe("outdent an item while the other types", () => {
  for (const [where, spot, changed] of [
    ["in its parent item", "first| item", { 1: "- firstBB| item" }],
    ["in the nested item before", "nested| one", { 2: "  - nestedBB| one" }],
    ["in the item after the parent", "last| item", { 5: "- lastBB| item" }],
  ] as const) {
    bothOrders(where, async (open) => {
      const room = await open(NESTED());
      const [a, b] = room.people;
      await a.caret("nested two|");
      await b.caret(spot);
      await a.press("Shift+Tab");
      await b.type("BB");
      expect(await room.look("before anything is delivered", false)).toEqual(
        [],
      );
      // The nested item after it has become its child.
      const lines = [
        "intro",
        "- first item",
        "  - nested one",
        "- nested two",
        "  - nested three",
        "- last item",
        "outro",
      ];
      const forA = [...lines];
      const forB = [...lines];
      typedByB(forA, forB, changed);
      forA[3] = "- nested two|";
      await room.agree("then", { A: forA, B: forB });
    });
  }
});

test.describe("turn a paragraph into a list item while the other types", () => {
  for (const [where, spot, changed] of [
    ["in the paragraph before", "in|tro", { 0: "inBB|tro" }],
    ["in the paragraph after", "out|ro", { 2: "outBB|ro" }],
  ] as const) {
    bothOrders(where, async (open) => {
      const room = await open(page(p("intro"), p("middle"), p("outro")));
      const [a, b] = room.people;
      await a.caret("middle|");
      await b.caret(spot);
      await a.press("Mod+Shift+8");
      await b.type("BB");
      const forA = ["intro", "- middle|", "outro"];
      const forB = ["intro", "- middle", "outro"];
      typedByB(forA, forB, changed);
      await room.agree("then", { A: forA, B: forB });
    });
  }
});

test.describe("updates that arrive in another order, or twice", () => {
  bothOrders("list changes, last first and each twice", async (open) => {
    const room = await open(LIST());
    const [a, b] = room.people;
    await a.caret("second item|");
    await a.press("Enter");
    await a.type("new");
    await a.press("Tab");
    await a.press("Enter");
    await a.type("newer");
    await b.caret("out|ro");
    await room.deliver(a, b, { order: "reversed", twice: true, how: "each" });
    await room.agree("then", {
      A: [
        "intro",
        "- first item",
        "- second item",
        "  - new",
        "  - newer|",
        "- third item",
        "outro",
      ],
    });
  });
});

// A block is one Loro container, and Loro cannot move a container or move
// text from one container to another. A block that goes to another place is
// deleted and created again, and so are the blocks that go with it. What
// someone else types in one of them at that moment is typed into the deleted
// one: both people end with the same document, without that text.
//
// Each test states the outcome that is not wanted, and names the wanted one.
test.describe("known limits: typing lost when a block is created again", () => {
  bothOrders(
    "Enter in the middle of an item: typing after the cut stays in the first item",
    async (open) => {
      const room = await open(LIST());
      const [a, b] = room.people;
      await a.caret("second| item");
      await b.caret("second it|em");
      await a.press("Enter");
      await b.type("BB");
      await room.agree("then", {
        // Wanted: "- second" and "-  itBBem".
        A: [
          "intro",
          "- first item",
          "- secondBB",
          "- | item",
          "- third item",
          "outro",
        ],
        B: [
          "intro",
          "- first item",
          "- secondBB|",
          "-  item",
          "- third item",
          "outro",
        ],
      });
    },
  );

  bothOrders(
    "Enter on an empty item in the middle of a list: typing in the item after it is lost",
    async (open) => {
      const room = await open(
        page(p("intro"), ul("first item", li(p()), "third item"), p("outro")),
      );
      const [a, b] = room.people;
      await a.caretInBlock(2, "start");
      await b.caret("third| item");
      await a.press("Enter");
      await b.type("BB");
      expect(await room.look("before anything is delivered", false)).toEqual(
        [],
      );
      // The items after the empty one go to a new list.
      await room.agree("then", {
        // Wanted: "- thirdBB item".
        A: byStore(
          ["intro", "- first item", "|", "- third item", "outro"],
          ["intro", "- first item", "|", "- thirdBB item", "outro"],
        ),
        B: byStore(
          ["intro", "- first item", "", "- third| item", "outro"],
          ["intro", "- first item", "", "- thirdBB| item", "outro"],
        ),
      });
    },
  );

  bothOrders(
    "Backspace at the start of an item: typing in that item is lost",
    async (open) => {
      const room = await open(LIST());
      const [a, b] = room.people;
      await a.caret("|second item");
      await b.caret("second| item");
      await a.press("Backspace");
      await b.type("BB");
      expect(await room.look("before anything is delivered", false)).toEqual(
        [],
      );
      await room.agree("then", {
        // Wanted: "  secondBB item".
        A: byStore(
          ["intro", "- first item", "  |second item", "- third item", "outro"],
          [
            "intro",
            "- first item",
            "  |secondBB item",
            "- third item",
            "outro",
          ],
        ),
        B: byStore(
          ["intro", "- first item", "  second| item", "- third item", "outro"],
          [
            "intro",
            "- first item",
            "  secondBB| item",
            "- third item",
            "outro",
          ],
        ),
      });
    },
  );

  bothOrders("indent: typing in that item is lost", async (open) => {
    const room = await open(LIST());
    const [a, b] = room.people;
    await a.caret("second item|");
    await b.caret("second| item");
    await a.press("Tab");
    await b.type("BB");
    expect(await room.look("before anything is delivered", false)).toEqual([]);
    await room.agree("then", {
      // Wanted: "  - secondBB item".
      A: byStore(
        ["intro", "- first item", "  - second item|", "- third item", "outro"],
        [
          "intro",
          "- first item",
          "  - secondBB item|",
          "- third item",
          "outro",
        ],
      ),
      B: byStore(
        ["intro", "- first item", "  - second| item", "- third item", "outro"],
        [
          "intro",
          "- first item",
          "  - secondBB| item",
          "- third item",
          "outro",
        ],
      ),
    });
  });

  for (const [where, spot, forB] of [
    [
      "in that item",
      "nested| two",
      byStore({ 3: "- nested| two" }, { 3: "- nestedBB| two" }),
    ],
    // It becomes a child of the outdented item.
    [
      "in the nested item after it",
      "nested| three",
      byStore({ 4: "  - nested| three" }, { 4: "  - nestedBB| three" }),
    ],
  ] as const) {
    bothOrders(`outdent: typing ${where} is lost`, async (open) => {
      const room = await open(NESTED());
      const [a, b] = room.people;
      await a.caret("nested two|");
      await b.caret(spot);
      await a.press("Shift+Tab");
      await b.type("BB");
      expect(await room.look("before anything is delivered", false)).toEqual(
        [],
      );
      const lines = [
        "intro",
        "- first item",
        "  - nested one",
        "- nested two",
        "  - nested three",
        "- last item",
        "outro",
      ];
      const seenByB = [...lines];
      for (const [index, line] of Object.entries(forB)) {
        seenByB[Number(index)] = line;
      }
      // Wanted: "nestedBB two", "nestedBB three".
      await room.agree("then", { B: seenByB });
    });
  }

  bothOrders(
    "a paragraph turned into a list item: typing in it is lost",
    async (open) => {
      const room = await open(page(p("intro"), p("middle"), p("outro")));
      const [a, b] = room.people;
      await a.caret("middle|");
      await b.caret("mid|dle");
      await a.press("Mod+Shift+8");
      await b.type("BB");
      expect(await room.look("before anything is delivered", false)).toEqual(
        [],
      );
      await room.agree("then", {
        // Wanted: "- midBBdle".
        A: byStore(
          ["intro", "- middle|", "outro"],
          ["intro", "- midBBdle|", "outro"],
        ),
        B: byStore(
          ["intro", "- mid|dle", "outro"],
          ["intro", "- midBB|dle", "outro"],
        ),
      });
      // From then on both type in the same item.
      await a.type("A");
      await b.type("C");
      await room.agree("both type one more character", {
        A: byStore(
          ["intro", "- midCdleA|", "outro"],
          ["intro", "- midBBCdleA|", "outro"],
        ),
        B: byStore(
          ["intro", "- midC|dleA", "outro"],
          ["intro", "- midBBC|dleA", "outro"],
        ),
      });
    },
  );
});
