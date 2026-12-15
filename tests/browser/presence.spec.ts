// The cursor of the other person: is it drawn where their caret is?
//
// Every test of the other files checks this too, each time everyone has
// received everything (`Room.look`). Here are the places the question names,
// marked text and list items, and what is on screen while the document and
// the cursor travel apart.
import {
  bold,
  bothOrders,
  expect,
  italic,
  li,
  link,
  p,
  page,
  type Room,
  type RoomOptions,
  styled,
  test,
  ul,
} from "./people";
import type { DocJson } from "./page/harness";

const TWO = () => page(p("one quick brown fox"), p("second paragraph"));
const MARKED = () =>
  page(
    p("one ", bold("quick"), " brown ", link("fox"), " jumps"),
    p("over ", bold("the "), styled("bi", "lazy"), italic(" dog")),
  );
const LIST = () =>
  page(
    p("intro"),
    ul("first item", li("second item", ul("nested one", "nested two")), ""),
    p("outro"),
  );

test.describe("the cursor of the other in marked text", () => {
  for (const [where, spot, shown] of [
    ["inside bold text", "qu|ick", "one <b:qu>{A}<b:ick> brown <a:fox> jumps"],
    [
      "at the start of bold text",
      "one |quick",
      "one {A}<b:quick> brown <a:fox> jumps",
    ],
    [
      "at the end of bold text",
      "quick| brown",
      "one <b:quick>{A} brown <a:fox> jumps",
    ],
    ["inside a link", "f|ox", "one <b:quick> brown <a:f>{A}<a:ox> jumps"],
    [
      "at the end of a link",
      "fox| jumps",
      "one <b:quick> brown <a:fox>{A} jumps",
    ],
  ] as const) {
    bothOrders(where, async (open) => {
      const room = await open(MARKED());
      const [a] = room.people;
      await a.caret(spot);
      await room.shows("then", {
        B: [shown, "over <b:the ><bi:lazy><i: dog>"],
      });
    });
  }

  bothOrders("where one mark ends and another starts", async (open) => {
    const room = await open(MARKED());
    const [a] = room.people;
    await a.caret("the |lazy");
    await room.shows("then", {
      B: [
        "one <b:quick> brown <a:fox> jumps",
        "over <b:the >{A}<bi:lazy><i: dog>",
      ],
    });
  });

  bothOrders("a selection over text with several marks", async (open) => {
    const room = await open(MARKED());
    const [a] = room.people;
    await a.select("over t[he lazy d]og");
    await room.shows("then", {
      B: [
        "one <b:quick> brown <a:fox> jumps",
        "over <b:t>{A[<b:he ><bi:lazy><i: d>]}{A}<i:og>",
      ],
    });
  });

  bothOrders("a selection made from its end", async (open) => {
    const room = await open(MARKED());
    const [a] = room.people;
    await a.select("one qu[ick bro]wn", true);
    await room.shows("then", {
      B: [
        "one <b:qu>{A}{A[<b:ick> bro]}wn <a:fox> jumps",
        "over <b:the ><bi:lazy><i: dog>",
      ],
    });
  });

  bothOrders(
    "it follows the other while they type in bold text",
    async (open) => {
      const room = await open(MARKED());
      const [a, b] = room.people;
      await a.caret("qu|ick");
      await b.caret("lazy| dog");
      for (const [letter, shown] of [
        ["x", "one <b:qux>{A}<b:ick> brown <a:fox> jumps"],
        ["y", "one <b:quxy>{A}<b:ick> brown <a:fox> jumps"],
        ["z", "one <b:quxyz>{A}<b:ick> brown <a:fox> jumps"],
      ]) {
        await a.type(letter);
        await room.shows(`A has typed ${letter}`, {
          B: [shown, "over <b:the ><bi:lazy><i: dog>"],
        });
      }
    },
  );

  bothOrders("it stays on its text when I type before it", async (open) => {
    const room = await open(MARKED());
    const [a, b] = room.people;
    await a.caret("qu|ick");
    await room.sync();
    await b.caret("on|e");
    await b.type("BBB");
    await room.shows("B has typed", {
      B: [
        "onBBBe <b:qu>{A}<b:ick> brown <a:fox> jumps",
        "over <b:the ><bi:lazy><i: dog>",
      ],
    });
  });

  for (const [where, spot, typed] of [
    ["inside a text", "second para|graph", "second paraBBB{A}graph"],
    ["at the end of a text", "second paragraph|", "second paragraphBBB{A}"],
  ] as const) {
    bothOrders(
      `it is not drawn again when I type at it, ${where}`,
      async (open) => {
        // After each key, the cursor is found again in Loro, where the editor
        // put it: the editor keeps the element it drew. Bound to the
        // character after it, or to the end of the text, it goes after what
        // B types until A's caret comes back to B.
        const room = await open(TWO());
        const [a, b] = room.people;
        await a.caret(spot);
        await room.sync();
        await b.caret(spot);
        await b.page.evaluate(() => {
          const drawn = document.querySelector<HTMLElement>(
            ".ProseMirror-loro-cursor",
          );
          drawn!.dataset.kept = "yes";
        });
        await b.type("BBB");
        expect(await b.others(), "what B sees as B types").toEqual([
          "one quick brown fox",
          typed,
        ]);
        expect(
          await b.page.evaluate(
            () =>
              document.querySelector<HTMLElement>(".ProseMirror-loro-cursor")
                ?.dataset.kept,
          ),
          "the element B drew for A's cursor",
        ).toBe("yes");
      },
    );
  }

  bothOrders(
    "it stays on its text when I mark the text around it",
    async (open) => {
      const room = await open(MARKED());
      const [a, b] = room.people;
      await a.caret("bro|wn");
      await room.sync();
      await b.select("quick [brown] fox");
      await b.press("Mod+i");
      await room.shows("B has made the word italic", {
        B: [
          "one <b:quick> <i:bro>{A}<i:wn> <a:fox> jumps",
          "over <b:the ><bi:lazy><i: dog>",
        ],
      });
    },
  );
});

test.describe("the cursor of the other in list items", () => {
  for (const [where, block, edge, shown] of [
    [
      "at the start of an item",
      1,
      "start",
      [
        "intro",
        "- {A}first item",
        "- second item",
        "  - nested one",
        "  - nested two",
        "- ",
        "outro",
      ],
    ],
    [
      "at the end of an item",
      1,
      "end",
      [
        "intro",
        "- first item{A}",
        "- second item",
        "  - nested one",
        "  - nested two",
        "- ",
        "outro",
      ],
    ],
    [
      "at the end of an item that holds a list",
      2,
      "end",
      [
        "intro",
        "- first item",
        "- second item{A}",
        "  - nested one",
        "  - nested two",
        "- ",
        "outro",
      ],
    ],
    [
      "at the start of a nested item",
      3,
      "start",
      [
        "intro",
        "- first item",
        "- second item",
        "  - {A}nested one",
        "  - nested two",
        "- ",
        "outro",
      ],
    ],
    [
      "at the end of the last nested item",
      4,
      "end",
      [
        "intro",
        "- first item",
        "- second item",
        "  - nested one",
        "  - nested two{A}",
        "- ",
        "outro",
      ],
    ],
    [
      "in an empty item",
      5,
      "start",
      [
        "intro",
        "- first item",
        "- second item",
        "  - nested one",
        "  - nested two",
        "- {A}",
        "outro",
      ],
    ],
  ] as const) {
    bothOrders(where, async (open) => {
      const room = await open(LIST());
      const [a] = room.people;
      await a.caretInBlock(block, edge);
      await room.shows("then", { B: [...shown] });
    });
  }

  bothOrders("a selection over two items", async (open) => {
    const room = await open(LIST());
    const [a] = room.people;
    await a.caret("second |item");
    // To the end of the item, into the next one, and three letters on.
    await a.press("Shift+ArrowRight", 8);
    await room.shows("then", {
      B: [
        "intro",
        "- first item",
        "- second {A[item]}",
        "  - {A[nes]}{A}ted one",
        "  - nested two",
        "- ",
        "outro",
      ],
    });
  });

  bothOrders(
    "it follows the other through Enter, Tab and Shift+Tab",
    async (open) => {
      const room = await open(LIST());
      const [a] = room.people;
      await a.caretInBlock(1, "end");
      await a.press("Enter");
      await a.type("new");
      await room.shows("Enter, and typing", {
        B: [
          "intro",
          "- first item",
          "- new{A}",
          "- second item",
          "  - nested one",
          "  - nested two",
          "- ",
          "outro",
        ],
      });
      await a.press("Tab");
      await room.shows("Tab", {
        B: [
          "intro",
          "- first item",
          "  - new{A}",
          "- second item",
          "  - nested one",
          "  - nested two",
          "- ",
          "outro",
        ],
      });
      await a.press("Shift+Tab");
      await room.shows("Shift+Tab", {
        B: [
          "intro",
          "- first item",
          "- new{A}",
          "- second item",
          "  - nested one",
          "  - nested two",
          "- ",
          "outro",
        ],
      });
    },
  );

  bothOrders(
    "it stays on its text when I indent the item it is in",
    async (open) => {
      const room = await open(LIST());
      const [a, b] = room.people;
      await a.caret("nested t|wo");
      await room.sync();
      await b.caret("nested two|");
      await b.press("Shift+Tab");
      await room.shows("B has pressed Shift+Tab", {
        B: [
          "intro",
          "- first item",
          "- second item",
          "  - nested one",
          "- nested t{A}wo",
          "- ",
          "outro",
        ],
      });
      await b.press("Tab");
      await room.shows("B has pressed Tab", {
        B: [
          "intro",
          "- first item",
          "- second item",
          "  - nested one",
          "  - nested t{A}wo",
          "- ",
          "outro",
        ],
      });
    },
  );
});

// The document and the cursors do not travel together: each can arrive
// before the other.
test.describe("while the document and the cursor travel apart", () => {
  bothOrders(
    "the typing arrives before the cursor: the cursor is already after it",
    async (open) => {
      const room = await open(MARKED());
      const [a, b] = room.people;
      await a.caret("qu|ick");
      await room.sync();
      await a.type("AAA");
      await room.deliver(a, b, { what: "doc" });
      expect(await room.look("B has the typing", false)).toEqual([]);
      // The cursor B has is bound to the letter after the caret.
      expect(await b.others()).toEqual([
        "one <b:quAAA>{A}<b:ick> brown <a:fox> jumps",
        "over <b:the ><bi:lazy><i: dog>",
      ]);
      await room.shows("B has the cursor too", {
        B: [
          "one <b:quAAA>{A}<b:ick> brown <a:fox> jumps",
          "over <b:the ><bi:lazy><i: dog>",
        ],
      });
    },
  );

  bothOrders(
    "the cursor arrives before the typing it stands on",
    async (open) => {
      const room = await open(MARKED());
      const [a, b] = room.people;
      await a.caret("qu|ick");
      await room.sync();
      await a.type("AAA");
      await room.deliver(a, b, { what: "presence" });
      expect(await room.look("B has the cursor", false)).toEqual([]);
      expect(await b.others()).toEqual([
        "one <b:qu>{A}<b:ick> brown <a:fox> jumps",
        "over <b:the ><bi:lazy><i: dog>",
      ]);
      await room.shows("B has the typing too", {
        B: [
          "one <b:quAAA>{A}<b:ick> brown <a:fox> jumps",
          "over <b:the ><bi:lazy><i: dog>",
        ],
      });
    },
  );

  bothOrders(
    "the cursor arrives before the new item it stands in: it is not drawn until the item is there",
    async (open) => {
      const room = await open(LIST());
      const [a, b] = room.people;
      await a.caretInBlock(1, "end");
      await room.sync();
      await a.press("Enter");
      await a.type("new");
      await room.deliver(a, b, { what: "presence" });
      expect(await room.look("B has the cursor", false)).toEqual([]);
      // Not at the start of the document, where A is not.
      expect(await b.others()).toEqual([
        "intro",
        "- first item",
        "- second item",
        "  - nested one",
        "  - nested two",
        "- ",
        "outro",
      ]);
      await room.shows("B has the item too", {
        B: [
          "intro",
          "- first item",
          "- new{A}",
          "- second item",
          "  - nested one",
          "  - nested two",
          "- ",
          "outro",
        ],
      });
    },
  );
});

// A person whose caret has not moved has nothing to say about it. What they
// send when the character under someone else's cursor is deleted must not
// put their own cursor somewhere else, not even for a moment.
test.describe("a cursor is only ever drawn where its owner's caret is", () => {
  bothOrders(
    "after the character under the other's cursor was deleted",
    async (open) => {
      const room = await open(TWO());
      const [a, b] = room.people;
      await a.caret("one| quick");
      await b.caret("second paragraph|");
      await room.sync();
      await b.press("Backspace");
      // A has the deletion, and still the cursor B had before it.
      await room.deliver(b, a, { what: "doc" });
      // A's caret has not moved: A has nothing to send.
      expect(await room.cursorSteps(a, b)).toEqual([]);
      await room.shows("then", {
        A: ["one quick brown fox", "second paragrap{B}"],
        B: ["one{A} quick brown fox", "second paragrap"],
      });
    },
  );

  bothOrders(
    "after an Enter in the block the other's cursor is in",
    async (open) => {
      const room = await open(TWO());
      const [a, b] = room.people;
      await a.caret("quick| brown");
      await b.caret("brown| fox");
      await room.sync();
      await a.press("Enter");
      await room.deliver(a, b);
      await b.type("B");
      await room.deliver(b, a, { what: "doc" });
      // A's caret has not moved: A has nothing to send. Sent one at a time,
      // what A did send before would each show A's cursor where A is not.
      expect(await room.cursorSteps(a, b)).toEqual([]);
      await room.shows("then", {
        A: ["one quick", " brownB{B} fox", "second paragraph"],
        B: ["one quick", "{A} brownB fox", "second paragraph"],
      });
    },
  );

  bothOrders(
    "after the other deleted the blocks my caret was in",
    async (open) => {
      const room = await open(
        page(p("one quick brown fox"), p("second paragraph"), p("third")),
      );
      const [a, b] = room.people;
      await a.caret("thi|rd");
      await room.sync();
      await b.select("[second paragraph]");
      await b.press("Shift+ArrowRight", 6);
      expect(await b.mine()).toEqual([
        "one quick brown fox",
        "[second paragraph",
        "third]",
      ]);
      // A has seen this selection.
      await room.sync();
      await b.press("Backspace");
      await room.shows("B has deleted two paragraphs", {
        A: ["one quick brown fox", "{B}"],
        B: ["one quick brown fox", "{A}"],
      });
    },
  );

  // Typing sends no cursor state: a cursor is bound to the character after
  // the caret, which is the same one before and after. So this does not show
  // what happens to two states set in one millisecond. It shows that the
  // cursor is still at the caret after keys handled with no timer in between.
  bothOrders("after letters typed in one burst", async (open) => {
    const room = await open(TWO());
    const [a] = room.people;
    await a.caret("quick| brown");
    await room.sync();
    await a.burst("x", "y", "z");
    await room.shows("A has typed xyz", {
      B: ["one quickxyz{A} brown fox", "second paragraph"],
    });
  });

  // loro-crdt's store for cursors keeps, of two states set in the same
  // millisecond, the first. This undo sets the selection twice with no pause,
  // which is not always within one millisecond: without the rule of one
  // state per millisecond this test fails in about half of its runs.
  // `tests/cursor-store.test.ts` chooses the millisecond.
  bothOrders("after an undo that moves the caret twice", async (open) => {
    const room = await open(TWO());
    const [a] = room.people;
    await a.select("quick [brown ]fox");
    await a.press("Backspace");
    await room.sync();
    await a.press("Mod+z");
    await room.shows("A has deleted a word and pressed Mod+z", {
      B: ["one quick {A[brown ]}{A}fox", "second paragraph"],
    });
  });
});

test.describe("the colour of the other's cursor", () => {
  /** What B sees of A's cursor, once A has put the caret after "quick". */
  const cursorOfA = async (
    open: (doc: DocJson, options?: RoomOptions) => Promise<Room>,
    options: RoomOptions,
  ) => {
    const room = await open(TWO(), options);
    const [a, b] = room.people;
    await a.caret("quick| brown");
    await room.shows("A has put the caret after quick", {
      B: ["one quick{A} brown fox", "second paragraph"],
    });
    return b.page.locator(".ProseMirror-loro-cursor").evaluate((cursor) => {
      const label = cursor.querySelector("div")!;
      return {
        border: getComputedStyle(cursor).borderTopColor,
        label: getComputedStyle(label).backgroundColor,
        image: [cursor, label].map(
          (el) => getComputedStyle(el).backgroundImage,
        ),
      };
    });
  };

  const cases: [string, RoomOptions, string][] = [
    ["the one the other chose", { colors: ["#1d4ed8"] }, "rgb(29, 78, 216)"],
    [
      "made of the peer id 11 when the other sends none",
      { peers: [11, 12], colors: [null] },
      "rgb(17, 0, 0)",
    ],
    [
      "made of the peer id 1234567 when the other sends none",
      { peers: [1234567, 12], colors: [null] },
      "rgb(18, 52, 86)",
    ],
  ];
  for (const [when, options, color] of cases) {
    test(`is ${when}`, async ({ open }) => {
      const seen = await cursorOfA(open, options);
      expect(seen.border).toBe(color);
      expect(seen.label).toBe(color);
    });
  }

  test("styles nothing else when it is not a colour", async ({ open }) => {
    const seen = await cursorOfA(open, {
      colors: ["red; background-image: linear-gradient(blue, blue)"],
    });
    expect(seen.image).toEqual(["none", "none"]);
  });
});
