// Undo and redo from the keyboard (Mod+z, Mod+Shift+z, Mod+y), with two
// people in a real browser and the library's default merge interval.
//
// Every test also checks what `Room.look` checks: screen, Loro document,
// selection, logged errors, the same document for both, and each person's
// cursor drawn where their caret is.
import {
  bold,
  bothOrders,
  byStore,
  expect,
  li,
  p,
  page,
  test,
  ul,
} from "./people";

const TWO = () => page(p("one quick brown fox"), p("second paragraph"));
const LIST = () =>
  page(p("intro"), ul("first item", "second item", "third item"), p("outro"));

test.describe("undo takes back only my own typing", () => {
  bothOrders(
    "when the other typed in another block in between",
    async (open) => {
      const room = await open(TWO());
      const [a, b] = room.people;
      await a.caret("quick| brown");
      await b.caret("second| paragraph");
      await a.type("AAA");
      await room.sync();
      await b.type("BBB");
      await room.agree("both have typed", {
        A: ["one quickAAA| brown fox", "secondBBB paragraph"],
      });
      await a.press("Mod+z");
      await room.agree("A has pressed Mod+z", {
        A: ["one quick| brown fox", "secondBBB paragraph"],
        B: ["one quick brown fox", "secondBBB| paragraph"],
      });
      await a.press("Mod+Shift+z");
      await room.agree("A has pressed Mod+Shift+z", {
        A: ["one quickAAA| brown fox", "secondBBB paragraph"],
        B: ["one quickAAA brown fox", "secondBBB| paragraph"],
      });
    },
  );

  bothOrders(
    "from the browser's own undo and redo, as its Edit menu sends them",
    async (open) => {
      const room = await open(TWO());
      const [a, b] = room.people;
      await a.caret("quick| brown");
      await b.caret("second| paragraph");
      await a.type("AAA");
      await room.sync();
      await b.type("BBB");
      await room.agree("both have typed", {
        A: ["one quickAAA| brown fox", "secondBBB paragraph"],
      });
      expect(await a.browserHistory("undo"), "the editor takes the undo").toBe(
        true,
      );
      await room.agree("A has chosen undo", {
        A: ["one quick| brown fox", "secondBBB paragraph"],
        B: ["one quick brown fox", "secondBBB| paragraph"],
      });
      // With nothing left for Loro to undo, the browser's undo still does
      // nothing to the page.
      expect(await a.browserHistory("undo"), "and when there is nothing").toBe(
        true,
      );
      await room.agree("A has chosen undo with nothing left to undo", {
        A: ["one quick| brown fox", "secondBBB paragraph"],
      });
      expect(await a.browserHistory("redo"), "the editor takes the redo").toBe(
        true,
      );
      await room.agree("A has chosen undo again, then redo", {
        A: ["one quickAAA| brown fox", "secondBBB paragraph"],
        B: ["one quickAAA brown fox", "secondBBB| paragraph"],
      });
    },
  );

  for (const [where, spot, typed, undone, more] of [
    [
      "before my text",
      "one| quick",
      "oneBBB quickAAA| brown fox",
      "oneBBB quick| brown fox",
      "oneBBB quickx| brown fox",
    ],
    [
      "right before my text",
      "quick|AAA",
      "one quickBBBAAA| brown fox",
      "one quick|BBB brown fox",
      "one quickx|BBB brown fox",
    ],
    [
      "right after my text",
      "AAA| brown",
      "one quickAAA|BBB brown fox",
      "one quick|BBB brown fox",
      "one quickx|BBB brown fox",
    ],
    [
      "after my text",
      "brown| fox",
      "one quickAAA| brownBBB fox",
      "one quick| brownBBB fox",
      "one quickx| brownBBB fox",
    ],
  ] as const) {
    bothOrders(
      `when the other typed in the same block, ${where}`,
      async (open) => {
        const room = await open(TWO());
        const [a, b] = room.people;
        await a.caret("quick| brown");
        await a.type("AAA");
        await room.sync();
        await b.caret(spot);
        await b.type("BBB");
        await room.agree("both have typed", { A: [typed, "second paragraph"] });
        await a.press("Mod+z");
        await room.agree("A has pressed Mod+z", {
          A: [undone, "second paragraph"],
        });
        // My caret is where my text was: I go on typing there.
        await a.type("x");
        await room.agree("A types", { A: [more, "second paragraph"] });
      },
    );
  }

  bothOrders("when the other typed inside my text", async (open) => {
    const room = await open(TWO());
    const [a, b] = room.people;
    await a.caret("quick| brown");
    await a.type("AAAA");
    await room.sync();
    await b.caret("AA|AA");
    await b.type("BBB");
    await room.agree("both have typed", {
      A: ["one quickAABBBAA| brown fox", "second paragraph"],
    });
    await a.press("Mod+z");
    await room.agree("A has pressed Mod+z", {
      A: ["one quick|BBB brown fox", "second paragraph"],
      B: ["one quickBBB| brown fox", "second paragraph"],
    });
    // My text comes back around what the other typed inside it.
    await a.press("Mod+y");
    await room.agree("A has pressed Mod+y", {
      A: ["one quickAABBBAA| brown fox", "second paragraph"],
      B: ["one quickAABBB|AA brown fox", "second paragraph"],
    });
  });

  bothOrders(
    "with nothing of mine to undo: the other's typing stays",
    async (open) => {
      const room = await open(TWO());
      const [a, b] = room.people;
      await a.caret("quick| brown");
      await b.caret("second| paragraph");
      await b.type("BBB");
      await room.sync();
      await a.press("Mod+z");
      await room.agree("A has pressed Mod+z", {
        A: ["one quick| brown fox", "secondBBB paragraph"],
        B: ["one quick brown fox", "secondBBB| paragraph"],
      });
    },
  );
});

// The library's default: Loro's UndoManager with a merge interval of 1000 ms.
test.describe("what one undo takes back, with the default merge interval", () => {
  test("typing without a pause: all of it", async ({ open }) => {
    const room = await open(TWO());
    const [a] = room.people;
    await a.caret("quick| brown");
    await a.type(" some words typed in one go");
    await room.agree("typed", {
      A: [
        "one quick some words typed in one go| brown fox",
        "second paragraph",
      ],
    });
    await a.press("Mod+z");
    await room.agree("one Mod+z", {
      A: ["one quick| brown fox", "second paragraph"],
    });
  });

  test("typing, a pause of 1.3 s, typing: what came after the pause", async ({
    open,
  }) => {
    const room = await open(TWO());
    const [a] = room.people;
    await a.caret("quick| brown");
    await a.type("AAA");
    await a.wait(1300);
    await a.type("BBB");
    await a.press("Mod+z");
    await room.agree("one Mod+z", {
      A: ["one quickAAA| brown fox", "second paragraph"],
    });
    await a.press("Mod+z");
    await room.agree("a second one", {
      A: ["one quick| brown fox", "second paragraph"],
    });
  });

  // The interval is counted from the first change of a step, not from the
  // last one: typing that goes on for more than a second is cut into steps
  // even when no pause in it is that long.
  test("typing for 1.2 s with pauses under 1 s: only the end of it", async ({
    open,
  }) => {
    const room = await open(TWO());
    const [a] = room.people;
    await a.caret("quick| brown");
    await a.type("aa");
    await a.wait(450);
    await a.type("bb");
    await a.wait(700);
    await a.type("cc");
    await a.press("Mod+z");
    await room.agree("one Mod+z", {
      A: ["one quickaabb| brown fox", "second paragraph"],
    });
  });

  test("typing in one block, then at once in another: both", async ({
    open,
  }) => {
    const room = await open(TWO());
    const [a] = room.people;
    await a.caret("quick| brown");
    await a.type("AAA");
    await a.caret("second| paragraph");
    await a.type("BBB");
    await a.press("Mod+z");
    await room.agree("one Mod+z", {
      A: ["one quick| brown fox", "second paragraph"],
    });
  });

  test("typing, Enter and typing without a pause: all of it", async ({
    open,
  }) => {
    const room = await open(TWO());
    const [a] = room.people;
    await a.caret("quick| brown");
    await a.type("AAA");
    await a.press("Enter");
    await a.type("BBB");
    await room.agree("typed", {
      A: ["one quickAAA", "BBB| brown fox", "second paragraph"],
    });
    await a.press("Mod+z");
    await room.agree("one Mod+z", {
      A: ["one quick| brown fox", "second paragraph"],
    });
  });

  bothOrders(
    "my typing with a change by the other arriving in the middle of it: all of mine",
    async (open) => {
      const room = await open(TWO());
      const [a, b] = room.people;
      await a.caret("quick| brown");
      await b.caret("second| paragraph");
      await a.type("AAA");
      await b.type("BBB");
      await room.deliver(b, a);
      await a.type("CCC");
      await room.agree("typed", {
        A: ["one quickAAACCC| brown fox", "secondBBB paragraph"],
      });
      await a.press("Mod+z");
      await room.agree("one Mod+z", {
        A: ["one quick| brown fox", "secondBBB paragraph"],
      });
    },
  );

  test("with a merge interval of 0: one character", async ({ open }) => {
    const room = await open(TWO(), { mergeInterval: 0 });
    const [a] = room.people;
    await a.caret("quick| brown");
    await a.type("AAA");
    await a.press("Mod+z");
    await room.agree("one Mod+z", {
      A: ["one quickAA| brown fox", "second paragraph"],
    });
  });
});

test.describe("undo of a mark", () => {
  bothOrders("alone", async (open) => {
    const room = await open(TWO());
    const [a] = room.people;
    await a.select("quick [brown] fox");
    await a.press("Mod+b");
    await room.agree("bold", {
      A: ["one quick [<b:brown>] fox", "second paragraph"],
    });
    await a.press("Mod+z");
    await room.agree("Mod+z", {
      A: ["one quick [brown] fox", "second paragraph"],
    });
    await a.press("Mod+Shift+z");
    await room.agree("Mod+Shift+z", {
      A: ["one quick [<b:brown>] fox", "second paragraph"],
    });
  });

  bothOrders(
    "after the other typed inside the marked text: their typing loses the mark with it",
    async (open) => {
      const room = await open(TWO());
      const [a, b] = room.people;
      await a.select("quick [brown] fox");
      await a.press("Mod+b");
      await room.sync();
      await b.caret("bro|wn");
      await b.type("BBB");
      await room.agree("bold, and B typed in it", {
        A: ["one quick [<b:broBBBwn>] fox", "second paragraph"],
      });
      await a.press("Mod+z");
      await room.agree("A has pressed Mod+z", {
        A: ["one quick [broBBBwn] fox", "second paragraph"],
        B: ["one quick broBBB|wn fox", "second paragraph"],
      });
      await a.press("Mod+Shift+z");
      await room.agree("A has pressed Mod+Shift+z", {
        A: ["one quick [<b:broBBBwn>] fox", "second paragraph"],
        B: ["one quick <b:broBBB>|<b:wn> fox", "second paragraph"],
      });
    },
  );

  bothOrders(
    "a mark removed, after the other typed inside the text: their typing gets the mark with it",
    async (open) => {
      const room = await open(page(p("one quick ", bold("brown"), " fox")));
      const [a, b] = room.people;
      await a.select("quick [brown] fox");
      await a.press("Mod+b");
      await room.sync();
      await b.caret("bro|wn");
      await b.type("BBB");
      await room.agree("not bold any more, and B typed in it", {
        A: "one quick [broBBBwn] fox",
      });
      await a.press("Mod+z");
      await room.agree("A has pressed Mod+z", {
        A: "one quick [<b:broBBBwn>] fox",
        B: "one quick <b:broBBB>|<b:wn> fox",
      });
    },
  );
});

test.describe("undo of an Enter", () => {
  bothOrders("alone", async (open) => {
    const room = await open(TWO());
    const [a] = room.people;
    await a.caret("quick| brown");
    await a.press("Enter");
    await room.agree("Enter", {
      A: ["one quick", "| brown fox", "second paragraph"],
    });
    await a.press("Mod+z");
    await room.agree("Mod+z", {
      A: ["one quick| brown fox", "second paragraph"],
    });
    await a.press("Mod+Shift+z");
    await room.agree("Mod+Shift+z", {
      A: ["one quick", "| brown fox", "second paragraph"],
    });
  });

  bothOrders("after the other typed in the first half", async (open) => {
    const room = await open(TWO());
    const [a, b] = room.people;
    await a.caret("quick| brown");
    await a.press("Enter");
    await room.sync();
    await b.caret("one| quick");
    await b.type("BBB");
    await room.agree("Enter, and B typed", {
      A: ["oneBBB quick", "| brown fox", "second paragraph"],
    });
    await a.press("Mod+z");
    await room.agree("A has pressed Mod+z", {
      A: ["oneBBB quick| brown fox", "second paragraph"],
      B: ["oneBBB| quick brown fox", "second paragraph"],
    });
    await a.press("Mod+Shift+z");
    await room.agree("A has pressed Mod+Shift+z", {
      A: ["oneBBB quick", "| brown fox", "second paragraph"],
      B: ["oneBBB| quick", " brown fox", "second paragraph"],
    });
  });

  bothOrders("after the other typed in another block", async (open) => {
    const room = await open(TWO());
    const [a, b] = room.people;
    await a.caret("quick| brown");
    await a.press("Enter");
    await room.sync();
    await b.caret("second| paragraph");
    await b.type("BBB");
    await a.press("Mod+z");
    await room.agree("A has pressed Mod+z", {
      A: ["one quick| brown fox", "secondBBB paragraph"],
      B: ["one quick brown fox", "secondBBB| paragraph"],
    });
    await a.press("Mod+Shift+z");
    await room.agree("A has pressed Mod+Shift+z", {
      A: ["one quick", "| brown fox", "secondBBB paragraph"],
      B: ["one quick", " brown fox", "secondBBB| paragraph"],
    });
  });
});

test.describe("undo of a list change", () => {
  bothOrders(
    "an Enter at the end of an item, after the other typed in that item",
    async (open) => {
      const room = await open(LIST());
      const [a, b] = room.people;
      await a.caret("second item|");
      await a.press("Enter");
      await room.sync();
      await b.caret("sec|ond");
      await b.type("BBB");
      await room.agree("Enter, and B typed", {
        A: [
          "intro",
          "- first item",
          "- secBBBond item",
          "- |",
          "- third item",
          "outro",
        ],
      });
      await a.press("Mod+z");
      await room.agree("A has pressed Mod+z", {
        A: [
          "intro",
          "- first item",
          "- secBBBond item|",
          "- third item",
          "outro",
        ],
        B: [
          "intro",
          "- first item",
          "- secBBB|ond item",
          "- third item",
          "outro",
        ],
      });
      await a.press("Mod+Shift+z");
      await room.agree("A has pressed Mod+Shift+z", {
        A: [
          "intro",
          "- first item",
          "- secBBBond item",
          "- |",
          "- third item",
          "outro",
        ],
        B: [
          "intro",
          "- first item",
          "- secBBB|ond item",
          "- ",
          "- third item",
          "outro",
        ],
      });
    },
  );

  bothOrders("an indent, alone", async (open) => {
    const room = await open(LIST());
    const [a] = room.people;
    await a.caret("second| item");
    await a.press("Tab");
    await room.agree("Tab", {
      A: ["intro", "- first item", "  - second| item", "- third item", "outro"],
    });
    await a.press("Mod+z");
    await room.agree("Mod+z", {
      A: ["intro", "- first item", "- second| item", "- third item", "outro"],
    });
    await a.press("Mod+Shift+z");
    await room.agree("Mod+Shift+z", {
      A: ["intro", "- first item", "  - second| item", "- third item", "outro"],
    });
  });
});

test.describe("redo after someone else's change", () => {
  for (const key of ["Mod+Shift+z", "Mod+y"]) {
    bothOrders(
      `${key}, the other typed right where my text was`,
      async (open) => {
        const room = await open(TWO());
        const [a, b] = room.people;
        await a.caret("quick| brown");
        await a.type("AAA");
        await a.press("Mod+z");
        await room.sync();
        await b.caret("quick| brown");
        await b.type("BBB");
        await room.agree("A typed and undid, B typed", {
          A: ["one quick|BBB brown fox", "second paragraph"],
        });
        await a.press(key);
        await room.agree(`A has pressed ${key}`, {
          A: ["one quickAAA|BBB brown fox", "second paragraph"],
          B: ["one quickAAABBB| brown fox", "second paragraph"],
        });
        // My caret is after my text: I go on typing there.
        await a.type("x");
        await room.agree("A types", {
          A: ["one quickAAAx|BBB brown fox", "second paragraph"],
        });
      },
    );
  }

  bothOrders(
    "after my own typing there is nothing left to redo",
    async (open) => {
      const room = await open(TWO());
      const [a] = room.people;
      await a.caret("quick| brown");
      await a.type("AAA");
      await a.press("Mod+z");
      await a.type("C");
      await a.press("Mod+Shift+z");
      await room.agree("typed, undone, typed, Mod+Shift+z", {
        A: ["one quickC| brown fox", "second paragraph"],
      });
    },
  );
});

// After a redo the caret is at the end of what the redo brought back.
test.describe("the caret after a redo", () => {
  test("of an Enter at the end of a paragraph: in the new paragraph", async ({
    open,
  }) => {
    const room = await open(TWO());
    const [a] = room.people;
    await a.caret("brown fox|");
    await a.press("Enter");
    await a.press("Mod+z");
    await room.agree("Enter, Mod+z", {
      A: ["one quick brown fox|", "second paragraph"],
    });
    await a.press("Mod+Shift+z");
    await room.agree("Mod+Shift+z", {
      A: ["one quick brown fox", "|", "second paragraph"],
    });
  });

  test("of an Enter at the start of a paragraph: at the start of its text", async ({
    open,
  }) => {
    const room = await open(TWO());
    const [a] = room.people;
    await a.caret("|second paragraph");
    await a.press("Enter");
    await a.press("Mod+z");
    await room.agree("Enter, Mod+z", {
      A: ["one quick brown fox", "|second paragraph"],
    });
    await a.press("Mod+Shift+z");
    await room.agree("Mod+Shift+z", {
      A: ["one quick brown fox", "", "|second paragraph"],
    });
  });

  test("of letters typed among the same letters", async ({ open }) => {
    const room = await open(page(p("xaaaay")));
    const [a] = room.people;
    await a.caret("xa|aaay");
    await a.type("aa");
    await a.press("Mod+z");
    await room.agree("typed, Mod+z", { A: "xa|aaay" });
    await a.press("Mod+Shift+z");
    await room.agree("Mod+Shift+z", { A: "xaaa|aaay" });
  });

  test("of a Backspace over a word: where the word was", async ({ open }) => {
    const room = await open(TWO());
    const [a] = room.people;
    await a.select("quick [brown ]fox");
    await a.press("Backspace");
    await a.press("Mod+z");
    await room.agree("deleted, Mod+z", {
      A: ["one quick [brown ]fox", "second paragraph"],
    });
    await a.press("Mod+Shift+z");
    await room.agree("Mod+Shift+z", {
      A: ["one quick |fox", "second paragraph"],
    });
  });

  test("of typing over a selection: after what was typed", async ({ open }) => {
    const room = await open(TWO());
    const [a] = room.people;
    await a.select("quick [brown] fox");
    await a.type("red");
    await a.press("Mod+z");
    await room.agree("typed over, Mod+z", {
      A: ["one quick [brown] fox", "second paragraph"],
    });
    await a.press("Mod+Shift+z");
    await room.agree("Mod+Shift+z", {
      A: ["one quick red| fox", "second paragraph"],
    });
  });

  test("of a Backspace that joins two paragraphs: where they were joined", async ({
    open,
  }) => {
    const room = await open(TWO());
    const [a] = room.people;
    await a.caret("|second paragraph");
    await a.press("Backspace");
    await a.press("Mod+z");
    await room.agree("joined, Mod+z", {
      A: ["one quick brown fox", "|second paragraph"],
    });
    await a.press("Mod+Shift+z");
    await room.agree("Mod+Shift+z", {
      A: ["one quick brown fox|second paragraph"],
    });
  });

  test("when the caret was put elsewhere after the undo: it comes to the redone text", async ({
    open,
  }) => {
    const room = await open(TWO());
    const [a] = room.people;
    await a.caret("quick| brown");
    await a.type("AAA");
    await a.press("Mod+z");
    await a.caret("second| paragraph");
    await a.press("Mod+Shift+z");
    await room.agree("typed, Mod+z, a click elsewhere, Mod+Shift+z", {
      A: ["one quickAAA| brown fox", "second paragraph"],
    });
  });

  test("of a mark, when the caret was put elsewhere after the undo: it stays there", async ({
    open,
  }) => {
    const room = await open(TWO());
    const [a] = room.people;
    await a.select("quick [brown] fox");
    await a.press("Mod+b");
    await a.press("Mod+z");
    await a.caret("second| paragraph");
    await a.press("Mod+Shift+z");
    await room.agree("bold, Mod+z, a click elsewhere, Mod+Shift+z", {
      A: ["one quick <b:brown> fox", "second| paragraph"],
    });
  });

  test("of an outdent: on its text", async ({ open }) => {
    const room = await open(
      page(p("intro"), ul("first item", li("second item", ul("nested one")))),
    );
    const [a] = room.people;
    await a.caret("nested| one");
    await a.press("Shift+Tab");
    await room.agree("Shift+Tab", {
      A: ["intro", "- first item", "- second item", "- nested| one"],
    });
    await a.press("Mod+z");
    await room.agree("Mod+z", {
      A: ["intro", "- first item", "- second item", "  - nested| one"],
    });
    await a.press("Mod+Shift+z");
    await room.agree("Mod+Shift+z", {
      A: ["intro", "- first item", "- second item", "- nested| one"],
    });
  });

  test("of an Enter at the end of the last paragraph: in the new paragraph", async ({
    open,
  }) => {
    const room = await open(TWO());
    const [a] = room.people;
    await a.caret("second paragraph|");
    await a.press("Enter");
    await a.press("Mod+z");
    await room.agree("Enter, Mod+z", {
      A: ["one quick brown fox", "second paragraph|"],
    });
    await a.press("Mod+Shift+z");
    await room.agree("Mod+Shift+z", {
      A: ["one quick brown fox", "second paragraph", "|"],
    });
  });

  test("of an Enter at the end of the last item of a list: in the new item", async ({
    open,
  }) => {
    const room = await open(page(p("intro"), ul("first item", "second item")));
    const [a] = room.people;
    await a.caret("second item|");
    await a.press("Enter");
    await a.press("Mod+z");
    await room.agree("Enter, Mod+z", {
      A: ["intro", "- first item", "- second item|"],
    });
    await a.press("Mod+Shift+z");
    await room.agree("Mod+Shift+z", {
      A: ["intro", "- first item", "- second item", "- |"],
    });
  });

  test("of an Enter before an empty paragraph: in an empty paragraph", async ({
    open,
  }) => {
    const room = await open(page(p("one quick brown fox"), p(""), p("third")));
    const [a] = room.people;
    await a.caret("brown fox|");
    await a.press("Enter");
    await a.press("Mod+z");
    await room.agree("Enter, Mod+z", {
      A: ["one quick brown fox|", "", "third"],
    });
    await a.press("Mod+Shift+z");
    await room.agree("Mod+Shift+z", {
      A: ["one quick brown fox", "|", "", "third"],
    });
  });

  // The document after the redo is the same whichever of the two empty
  // paragraphs is the new one. The caret is no longer there to tell: the Loro
  // event of the redo says which block it added.
  test("of an Enter before an empty paragraph, when the caret was put elsewhere after the undo: in the new paragraph", async ({
    open,
  }) => {
    const room = await open(page(p("one quick brown fox"), p(""), p("third")));
    const [a] = room.people;
    await a.caret("brown fox|");
    await a.press("Enter");
    await a.press("Mod+z");
    await a.caret("one| quick");
    await a.press("Mod+Shift+z");
    await room.agree("Enter, Mod+z, a click elsewhere, Mod+Shift+z", {
      A: ["one quick brown fox", "|", "", "third"],
    });
  });

  // An Enter at the start of "second" writes the same to Loro as an Enter at
  // the end of the paragraph before it: one empty paragraph between the two.
  // Where the caret was before the Enter tells them apart, and the undo knew
  // it: it put the caret back there. The redo goes by that place, wherever
  // the caret has been put since.
  test("of an Enter at the start of a paragraph, when the caret was put elsewhere after the undo: at the start of its text", async ({
    open,
  }) => {
    const room = await open(page(p("one quick brown fox"), p("second"), p("")));
    const [a] = room.people;
    await a.caret("|second");
    await a.press("Enter");
    await a.press("Mod+z");
    await a.caret("one| quick");
    await a.press("Mod+Shift+z");
    await room.agree("Enter, Mod+z, a click elsewhere, Mod+Shift+z", {
      A: ["one quick brown fox", "", "|second", ""],
    });
  });

  test("of an Enter at the end of a paragraph, when the caret was put at the start of the next one after the undo: in the new paragraph", async ({
    open,
  }) => {
    const room = await open(TWO());
    const [a] = room.people;
    await a.caret("brown fox|");
    await a.press("Enter");
    await a.press("Mod+z");
    await a.caret("|second paragraph");
    await a.press("Mod+Shift+z");
    await room.agree("Enter, Mod+z, a click at the next start, Mod+Shift+z", {
      A: ["one quick brown fox", "|", "second paragraph"],
    });
  });

  test("of an Enter at the start of a paragraph, when the caret was put at the end of the one before after the undo: at the start of its text", async ({
    open,
  }) => {
    const room = await open(TWO());
    const [a] = room.people;
    await a.caret("|second paragraph");
    await a.press("Enter");
    await a.press("Mod+z");
    await a.caret("brown fox|");
    await a.press("Mod+Shift+z");
    await room.agree("Enter, Mod+z, a click at the end before, Mod+Shift+z", {
      A: ["one quick brown fox", "", "|second paragraph"],
    });
  });

  for (const [where, click] of [
    ["with the caret left where the undo put it", null],
    ["when the caret was put elsewhere after the undo", "intro|"],
  ] as const) {
    test(`of an Enter at the start of a list item, ${where}: at the start of its text`, async ({
      open,
    }) => {
      const room = await open(LIST());
      const [a] = room.people;
      await a.caret("|second item");
      await a.press("Enter");
      await a.press("Mod+z");
      if (click) {
        await a.caret(click);
      }
      await a.press("Mod+Shift+z");
      await room.agree("Enter, Mod+z, Mod+Shift+z", {
        A: [
          "intro",
          "- first item",
          "- ",
          "- |second item",
          "- third item",
          "outro",
        ],
      });
    });
  }

  // The place the undo put the caret back to is followed the way the caret
  // itself is: at the start of a block it stays there whatever is typed there.
  bothOrders(
    "of an Enter at the start of a paragraph, after the other typed at that start between the undo and the redo: at the start of its text",
    async (open) => {
      const room = await open(TWO());
      const [a, b] = room.people;
      await a.caret("|second paragraph");
      await a.press("Enter");
      await a.press("Mod+z");
      await room.sync();
      await b.caret("|second paragraph");
      await b.type("Z");
      await room.agree("Enter, Mod+z, the other types at the start", {
        A: ["one quick brown fox", "|Zsecond paragraph"],
      });
      await a.press("Mod+Shift+z");
      await room.agree("Mod+Shift+z", {
        A: ["one quick brown fox", "", "|Zsecond paragraph"],
      });
    },
  );

  bothOrders(
    "of an Enter at the start of a list item, after the other typed at that start between the undo and the redo: at the start of its text",
    async (open) => {
      const room = await open(LIST());
      const [a, b] = room.people;
      await a.caret("|second item");
      await a.press("Enter");
      await a.press("Mod+z");
      await room.sync();
      await b.caret("|second item");
      await b.type("Z");
      await room.sync();
      await a.press("Mod+Shift+z");
      await room.agree("Enter, Mod+z, the other types at the start, redo", {
        A: [
          "intro",
          "- first item",
          "- ",
          "- |Zsecond item",
          "- third item",
          "outro",
        ],
      });
    },
  );

  // loro-crdt 1.20.0 passes over a redo step that would change nothing and
  // does the next one. The place kept with the step that was passed over is
  // not that of the step that is done: the caret then goes by where it is.
  bothOrders(
    "that passes over a step the other made void: by the caret as it is, not by the place of that step",
    async (open) => {
      const room = await open(TWO());
      const [a, b] = room.people;
      // Selected backward, so that the place kept with the deletion is
      // before the "x" and is still there when the other has deleted it.
      await a.select("brown fo[x]", true);
      await a.press("Backspace");
      await a.wait(1300);
      await a.caret("|second paragraph");
      await a.press("Enter");
      await a.press("Mod+z", 2);
      await room.sync();
      await b.select("brown fo[x]");
      await b.press("Backspace");
      await room.sync();
      await a.caret("|second paragraph");
      await a.press("Mod+Shift+z");
      await room.agree("Mod+Shift+z, which passes over the deletion", {
        A: ["one quick brown fo", "", "|second paragraph"],
      });
    },
  );

  bothOrders(
    "that passes over a step the other made void, a letter typed at once after it: the letter is at the caret",
    async (open) => {
      const room = await open(TWO());
      const [a, b] = room.people;
      await a.select("brown fo[x]", true);
      await a.press("Backspace");
      await a.wait(1300);
      await a.caret("|second paragraph");
      await a.press("Enter");
      await a.press("Mod+z", 2);
      await room.sync();
      await b.select("brown fo[x]");
      await b.press("Backspace");
      await room.sync();
      await a.caret("|second paragraph");
      await a.burst("Mod+Shift+z", "q");
      await room.agree("Mod+Shift+z and q at once", {
        A: ["one quick brown fo", "", "q|second paragraph"],
      });
    },
  );

  // Here the place kept with the step that is passed over is gone with what
  // the other deleted, so nothing is read from it.
  bothOrders(
    "that passes over a step the other made void, the place kept with it gone too: by the caret as it is",
    async (open) => {
      const room = await open(TWO());
      const [a, b] = room.people;
      await a.select("quick [brown ]fox");
      await a.press("Backspace");
      await a.wait(1300);
      await a.caret("|second paragraph");
      await a.press("Enter");
      await a.press("Mod+z", 2);
      await room.sync();
      await b.select("quick [brown ]fox");
      await b.press("Backspace");
      await room.sync();
      await a.caret("|second paragraph");
      await a.press("Mod+Shift+z");
      await room.agree("Mod+Shift+z, which passes over the deletion", {
        A: ["one quick fox", "", "|second paragraph"],
      });
    },
  );

  test("of letters typed among the same letters, when the caret was put elsewhere after the undo", async ({
    open,
  }) => {
    const room = await open(page(p("xaaaay"), p("other")));
    const [a] = room.people;
    await a.caret("xa|aaay");
    await a.type("aa");
    await a.press("Mod+z");
    await a.caret("oth|er");
    await a.press("Mod+Shift+z");
    await room.agree("typed, Mod+z, a click elsewhere, Mod+Shift+z", {
      A: ["xaaa|aaay", "other"],
    });
  });

  test("of typing at two places in one step: after the later place in the document", async ({
    open,
  }) => {
    const room = await open(TWO());
    const [a] = room.people;
    await a.caret("second| paragraph");
    await a.type("BBB");
    await a.caret("quick| brown");
    await a.type("AAA");
    await a.press("Mod+z");
    // The caret goes back to where it was before the first of the two.
    await room.agree("typed at two places, Mod+z", {
      A: ["one quick brown fox", "second| paragraph"],
    });
    await a.press("Mod+Shift+z");
    await room.agree("Mod+Shift+z", {
      A: ["one quickAAA brown fox", "secondBBB| paragraph"],
    });
  });

  test("twice in a row", async ({ open }) => {
    const room = await open(TWO());
    const [a] = room.people;
    await a.caret("quick| brown");
    await a.type("AAA");
    await a.wait(1300);
    await a.caret("second| paragraph");
    await a.type("BBB");
    await a.press("Mod+z", 2);
    await room.agree("typed at two places, Mod+z twice", {
      A: ["one quick| brown fox", "second paragraph"],
    });
    await a.press("Mod+Shift+z");
    await room.agree("Mod+Shift+z", {
      A: ["one quickAAA| brown fox", "second paragraph"],
    });
    await a.press("Mod+Shift+z");
    await room.agree("Mod+Shift+z again", {
      A: ["one quickAAA brown fox", "secondBBB| paragraph"],
    });
  });
});

// A key pressed while the page is busy waits, and is handled right after the
// key before it, before any timer. Nothing of an undo or a redo may be left
// to a timer: what is typed next would be typed into the middle of it.
test.describe("a letter typed at once after an undo or a redo", () => {
  bothOrders("after Mod+z: it is written, where my text was", async (open) => {
    const room = await open(TWO());
    const [a, b] = room.people;
    await b.caret("second| paragraph");
    await a.caret("quick| brown");
    await a.type("AAA");
    await room.sync();
    await a.burst("Mod+z", "x");
    await room.agree("Mod+z and x", {
      A: ["one quickx| brown fox", "second paragraph"],
      B: ["one quickx brown fox", "second| paragraph"],
    });
    await a.type("y");
    await room.agree("y", {
      A: ["one quickxy| brown fox", "second paragraph"],
    });
  });

  bothOrders(
    "after Mod+Shift+z: it is written, after the redone text",
    async (open) => {
      const room = await open(TWO());
      const [a, b] = room.people;
      await b.caret("second| paragraph");
      await a.caret("quick| brown");
      await a.type("AAA");
      await a.press("Mod+z");
      await room.sync();
      await a.burst("Mod+Shift+z", "x");
      await room.agree("Mod+Shift+z and x", {
        A: ["one quickAAAx| brown fox", "second paragraph"],
        B: ["one quickAAAx brown fox", "second| paragraph"],
      });
      await a.type("y");
      await room.agree("y", {
        A: ["one quickAAAxy| brown fox", "second paragraph"],
      });
    },
  );

  bothOrders("after Mod+z of an Enter", async (open) => {
    const room = await open(TWO());
    const [a, b] = room.people;
    await b.caret("second| paragraph");
    await a.caret("quick| brown");
    await a.press("Enter");
    await room.sync();
    await a.burst("Mod+z", "x");
    await room.agree("Mod+z and x", {
      A: ["one quickx| brown fox", "second paragraph"],
      B: ["one quickx brown fox", "second| paragraph"],
    });
  });

  bothOrders("two undos at once", async (open) => {
    const room = await open(TWO());
    const [a, b] = room.people;
    await b.caret("second| paragraph");
    await a.caret("quick| brown");
    await a.type("AAA");
    await a.wait(1300);
    await a.type("BBB");
    await room.sync();
    await a.burst("Mod+z", "Mod+z", "x");
    await room.agree("Mod+z, Mod+z and x", {
      A: ["one quickx| brown fox", "second paragraph"],
      B: ["one quickx brown fox", "second| paragraph"],
    });
  });
});

test.describe("both undo at the same moment", () => {
  bothOrders("each their own typing at the same place", async (open, lower) => {
    const room = await open(TWO());
    const [a, b] = room.people;
    await a.caret("quick| brown");
    await b.caret("quick| brown");
    await a.type("AAA");
    await b.type("BBB");
    await room.sync();
    await a.press("Mod+z");
    await b.press("Mod+z");
    await room.agree("both have pressed Mod+z", {
      A: ["one quick| brown fox", "second paragraph"],
      B: ["one quick| brown fox", "second paragraph"],
    });
    await a.press("Mod+Shift+z");
    await b.press("Mod+Shift+z");
    await room.agree(
      "both have pressed Mod+Shift+z",
      lower === "A"
        ? {
            A: ["one quickAAA|BBB brown fox", "second paragraph"],
            B: ["one quickAAABBB| brown fox", "second paragraph"],
          }
        : {
            A: ["one quickBBBAAA| brown fox", "second paragraph"],
            B: ["one quickBBB|AAA brown fox", "second paragraph"],
          },
    );
  });
});

// The place a redo goes by is where the caret was before the first change of
// its step. A step that holds changes made at two places, merged because
// they followed one another within the merge interval, has one such place.
//
// The test states the outcome that is not wanted, and names the wanted one.
test.describe("known limits: the caret after a redo of changes made at two places in one step", () => {
  test("two Enters, at the end of a paragraph and at the start of the next, with the caret put at the second place after the undo", async ({
    open,
  }) => {
    const room = await open(TWO());
    const [a] = room.people;
    await a.caret("brown fox|");
    await a.press("Enter");
    await a.caret("|second paragraph");
    await a.press("Enter");
    await a.press("Mod+z");
    await a.caret("|second paragraph");
    await a.press("Mod+Shift+z");
    // Wanted: "one quick brown fox", "", "", "|second paragraph", where the
    // second Enter left the caret. The fork gave that before the redo went
    // by the kept place, when the caret was put there, and not otherwise.
    await room.agree("two Enters, Mod+z, a click, Mod+Shift+z", {
      A: ["one quick brown fox", "", "|", "second paragraph"],
    });
  });
});

// When loro-crdt passes over a redo step that would change nothing, the redo
// goes by the caret as it is. That is right only when the caret is where the
// step that is done had it. The place kept with that step is handed over
// after the redo has run, too late to be read in the document as it was.
//
// Each test states the outcome that is not wanted, and names the wanted one.
test.describe("known limits: the caret after a redo that passes over a step the other made void", () => {
  for (const [where, click] of [
    ["with the caret left where the undo put it", null],
    ["with the caret put elsewhere after the undo", "one| quick"],
  ] as const) {
    bothOrders(
      `an Enter at the start of a paragraph, ${where}`,
      async (open) => {
        const room = await open(TWO());
        const [a, b] = room.people;
        await a.select("brown fo[x]", true);
        await a.press("Backspace");
        await a.wait(1300);
        await a.caret("|second paragraph");
        await a.press("Enter");
        await a.press("Mod+z", 2);
        await room.sync();
        await b.select("brown fo[x]");
        await b.press("Backspace");
        await room.sync();
        if (click) {
          await a.caret(click);
        }
        await a.press("Mod+Shift+z");
        // Wanted: "one quick brown fo", "", "|second paragraph", where the
        // Enter left the caret, as after a redo that passes over nothing.
        await room.agree("Mod+Shift+z, which passes over the deletion", {
          A: byStore(
            ["one quick brown fo", "|", "second paragraph"],
            click
              ? ["one quick brown fo", "", "|second paragraph"]
              : ["one quick brown fo", "|", "second paragraph"],
          ),
        });
      },
    );
  }
});

// An undo takes back what my change did to the Loro document. A change that
// made a block anew (Enter in the middle of a block, indent, outdent,
// Backspace at the start of an item, a paragraph turned into a list item)
// is undone by deleting that block and bringing the old one back as it was.
// What someone else typed in the new block since then is deleted with it,
// for everyone. This is not a matter of timing. Redo brings it back.
//
// Each test states the outcome that is not wanted, and names the wanted one.
test.describe("known limits: undo of a change of structure takes the other's later typing with it", () => {
  bothOrders(
    "an Enter, after the other typed in the second half",
    async (open) => {
      const room = await open(TWO());
      const [a, b] = room.people;
      await a.caret("quick| brown");
      await a.press("Enter");
      await room.sync();
      await b.caret("brown| fox");
      await b.type("BBB");
      await room.agree("Enter, and B typed", {
        A: ["one quick", "| brownBBB fox", "second paragraph"],
      });
      await a.press("Mod+z");
      await room.agree("A has pressed Mod+z", {
        // Wanted: "one quick brownBBB fox".
        A: ["one quick| brown fox", "second paragraph"],
        B: ["one quick brown| fox", "second paragraph"],
      });
      await a.press("Mod+Shift+z");
      await room.agree("A has pressed Mod+Shift+z", {
        // The redo brings back what B typed too, and A's caret goes to the
        // end of what came back. Wanted: "| brownBBB fox".
        A: ["one quick", " brownBBB| fox", "second paragraph"],
        B: ["one quick", " brownBBB| fox", "second paragraph"],
      });
    },
  );

  bothOrders("an indent, after the other typed in the item", async (open) => {
    const room = await open(LIST());
    const [a, b] = room.people;
    await a.caret("second item|");
    await a.press("Tab");
    await room.sync();
    await b.caret("sec|ond");
    await b.type("BBB");
    await room.agree("Tab, and B typed", {
      A: [
        "intro",
        "- first item",
        "  - secBBBond item|",
        "- third item",
        "outro",
      ],
    });
    await a.press("Mod+z");
    await room.agree("A has pressed Mod+z", {
      // Wanted: "- secBBBond item".
      A: byStore(
        ["intro", "- first item", "- second item|", "- third item", "outro"],
        ["intro", "- first item", "- secBBBond item|", "- third item", "outro"],
      ),
      B: byStore(
        ["intro", "- first item", "- sec|ond item", "- third item", "outro"],
        ["intro", "- first item", "- secBBB|ond item", "- third item", "outro"],
      ),
    });
    await a.press("Mod+Shift+z");
    await room.agree("A has pressed Mod+Shift+z", {
      A: [
        "intro",
        "- first item",
        "  - secBBBond item|",
        "- third item",
        "outro",
      ],
      B: [
        "intro",
        "- first item",
        "  - secBBB|ond item",
        "- third item",
        "outro",
      ],
    });
  });

  bothOrders(
    "a Backspace at the start of an item, after the other typed in the item",
    async (open) => {
      const room = await open(LIST());
      const [a, b] = room.people;
      await a.caret("|second item");
      await a.press("Backspace");
      await room.sync();
      await b.caret("sec|ond");
      await b.type("BBB");
      await room.agree("Backspace, and B typed", {
        A: [
          "intro",
          "- first item",
          "  |secBBBond item",
          "- third item",
          "outro",
        ],
      });
      await a.press("Mod+z");
      await room.agree("A has pressed Mod+z", {
        // Wanted: "- secBBBond item".
        A: byStore(
          ["intro", "- first item", "- |second item", "- third item", "outro"],
          [
            "intro",
            "- first item",
            "- |secBBBond item",
            "- third item",
            "outro",
          ],
        ),
        B: byStore(
          ["intro", "- first item", "- sec|ond item", "- third item", "outro"],
          [
            "intro",
            "- first item",
            "- secBBB|ond item",
            "- third item",
            "outro",
          ],
        ),
      });
      await a.press("Mod+Shift+z");
      await room.agree("A has pressed Mod+Shift+z", {
        // As above. Wanted: "  |secBBBond item".
        A: [
          "intro",
          "- first item",
          byStore("  secBBB|ond item", "  |secBBBond item"),
          "- third item",
          "outro",
        ],
        B: [
          "intro",
          "- first item",
          "  secBBB|ond item",
          "- third item",
          "outro",
        ],
      });
    },
  );

  bothOrders(
    "a paragraph turned into a list item, after the other typed in it",
    async (open) => {
      const room = await open(page(p("intro"), p("middle"), p("outro")));
      const [a, b] = room.people;
      await a.caret("middle|");
      await a.press("Mod+Shift+8");
      await room.sync();
      await b.caret("mid|dle");
      await b.type("BBB");
      await room.agree("a list item, and B typed", {
        A: ["intro", "- midBBBdle|", "outro"],
      });
      await a.press("Mod+z");
      await room.agree("A has pressed Mod+z", {
        // Wanted: "midBBBdle".
        A: byStore(
          ["intro", "middle|", "outro"],
          ["intro", "midBBBdle|", "outro"],
        ),
        B: byStore(
          ["intro", "mid|dle", "outro"],
          ["intro", "midBBB|dle", "outro"],
        ),
      });
      await a.press("Mod+Shift+z");
      await room.agree("A has pressed Mod+Shift+z", {
        A: ["intro", "- midBBBdle|", "outro"],
        B: ["intro", "- midBBB|dle", "outro"],
      });
    },
  );
});

// The other side of the same limit. Once someone else has made anew the block
// my typing is in, that typing is theirs in the Loro document: it was deleted
// with the old block and written again with the new one. My undo takes back
// characters that are no longer there, so nothing changes on the page, and
// the step is used up.
test.describe("known limits: my undo does nothing once someone else has made the block anew", () => {
  bothOrders(
    "my typing, after the other pressed Enter before it",
    async (open) => {
      const room = await open(TWO());
      const [a, b] = room.people;
      await a.caret("brown| fox");
      await a.type("AAA");
      await room.sync();
      await b.caret("quick| brown");
      await b.press("Enter");
      await room.agree("A typed, B pressed Enter", {
        A: ["one quick", " brownAAA| fox", "second paragraph"],
      });
      await a.press("Mod+z");
      await room.agree("A has pressed Mod+z", {
        // Wanted: " brown| fox".
        A: ["one quick", " brownAAA| fox", "second paragraph"],
      });
      expect((await a.see()).canUndo).toBe(false);
    },
  );

  bothOrders("my typing, after the other indented the item", async (open) => {
    const room = await open(LIST());
    const [a, b] = room.people;
    await a.caret("second| item");
    await a.type("AAA");
    await room.sync();
    await b.caret("second|AAA");
    await b.press("Tab");
    await room.agree("A typed, B pressed Tab", {
      A: [
        "intro",
        "- first item",
        "  - secondAAA| item",
        "- third item",
        "outro",
      ],
    });
    await a.press("Mod+z");
    await room.agree("A has pressed Mod+z", {
      // Wanted: "  - second| item".
      A: byStore(
        [
          "intro",
          "- first item",
          "  - secondAAA| item",
          "- third item",
          "outro",
        ],
        ["intro", "- first item", "  - second| item", "- third item", "outro"],
      ),
    });
    expect((await a.see()).canUndo).toBe(false);
  });
});
