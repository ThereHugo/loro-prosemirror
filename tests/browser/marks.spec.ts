// Marks, with two people in a real browser. Where does each mark end up for
// both, and does each caret stay on its own text?
//
// Every test also checks, for both people: the screen shows what the editor
// holds, the editor equals its Loro document, the browser's selection is the
// editor's, nothing was logged as an error, both see the same document, and
// each sees the other's cursor where the other's caret is.
import { bold, bothOrders, expect, p, page, test } from "./people";

const SENTENCE = "one quick brown fox jumps";

test.describe("one person marks a range while the other types", () => {
  bothOrders("inside it: the typing is marked", async (open) => {
    const room = await open(page(p(SENTENCE)));
    const [a, b] = room.people;
    await a.select("quick [brown fox] jumps");
    await b.caret("brown| fox");
    await a.press("Mod+b");
    await b.type("XY");
    expect(await room.look("before anything is delivered", false)).toEqual([]);
    await room.agree("then", {
      A: "one quick [<b:brownXY fox>] jumps",
      B: "one quick <b:brownXY>|<b: fox> jumps",
    });
  });

  bothOrders("before it: the typing is not marked", async (open) => {
    const room = await open(page(p(SENTENCE)));
    const [a, b] = room.people;
    await a.select("quick [brown fox] jumps");
    await b.caret("one| quick");
    await a.press("Mod+b");
    await b.type("XY");
    await room.agree("then", {
      A: "oneXY quick [<b:brown fox>] jumps",
      B: "oneXY| quick <b:brown fox> jumps",
    });
  });

  // At an edge of the range, Loro orders the typed text and the edge of the
  // mark by peer id. Both people see the same; which of the two it is depends
  // on who has the lower peer id.
  bothOrders("at its start: marked or not, by peer id", async (open, lower) => {
    const room = await open(page(p(SENTENCE)));
    const [a, b] = room.people;
    await a.select("quick [brown fox] jumps");
    await b.caret("quick |brown");
    await a.press("Mod+b");
    await b.type("XY");
    await room.agree(
      "then",
      lower === "A"
        ? {
            A: "one quick [<b:XYbrown fox>] jumps",
            B: "one quick <b:XY>|<b:brown fox> jumps",
          }
        : {
            A: "one quick [XY<b:brown fox>] jumps",
            B: "one quick XY|<b:brown fox> jumps",
          },
    );
  });

  bothOrders("at its end: marked or not, by peer id", async (open, lower) => {
    const room = await open(page(p(SENTENCE)));
    const [a, b] = room.people;
    await a.select("quick [brown fox] jumps");
    await b.caret("fox| jumps");
    await a.press("Mod+b");
    await b.type("XY");
    await room.agree(
      "then",
      lower === "A"
        ? {
            A: "one quick [<b:brown fox>]XY jumps",
            B: "one quick <b:brown fox>XY| jumps",
          }
        : {
            A: "one quick [<b:brown fox>]<b:XY> jumps",
            B: "one quick <b:brown foxXY>| jumps",
          },
    );
  });

  bothOrders(
    "at the end of the paragraph, where the range ends: marked or not, by peer id",
    async (open, lower) => {
      const room = await open(page(p(SENTENCE)));
      const [a, b] = room.people;
      await a.select("fox [jumps]");
      await b.caret("jumps|");
      await a.press("Mod+b");
      await b.type("XY");
      await room.agree(
        "then",
        lower === "A"
          ? {
              A: "one quick brown fox [<b:jumps>]XY",
              B: "one quick brown fox <b:jumps>XY|",
            }
          : {
              A: "one quick brown fox [<b:jumps>]<b:XY>",
              B: "one quick brown fox <b:jumpsXY>|",
            },
      );
    },
  );

  bothOrders(
    "over two paragraphs, the other types in the second",
    async (open) => {
      const room = await open(
        page(p("one quick brown fox"), p("second paragraph here")),
      );
      const [a, b] = room.people;
      await a.caret("quick |brown");
      // To the end of the paragraph, into the next one, to the end of "second".
      await a.press("Shift+ArrowRight", 9 + 1 + 6);
      // Once in 1,044 runs Mod+b acted on a selection two arrow keys short.
      // Not looked into: the editor learns of a selection made with the
      // arrow keys a moment after the browser has made it, and a key handled
      // before that would act on the selection as it was. Reading it here
      // makes the test wait until the editor has it.
      expect(await a.mine()).toEqual([
        "one quick [brown fox",
        "second] paragraph here",
      ]);
      await b.caret("sec|ond");
      await a.press("Mod+b");
      await b.type("XY");
      await room.agree("then", {
        A: ["one quick [<b:brown fox>", "<b:secXYond>] paragraph here"],
        B: ["one quick <b:brown fox>", "<b:secXY>|<b:ond> paragraph here"],
      });
    },
  );

  bothOrders("and the other types over the very word", async (open, lower) => {
    const room = await open(page(p(SENTENCE)));
    const [a, b] = room.people;
    await a.select("quick [brown] fox");
    await b.select("quick [brown] fox");
    await a.press("Mod+b");
    await b.type("red");
    // A's selection now holds the new word. Whether it is marked: by peer id.
    await room.agree(
      "then",
      lower === "A"
        ? {
            A: "one quick [<b:red>] fox jumps",
            B: "one quick <b:red>| fox jumps",
          }
        : { A: "one quick [red] fox jumps", B: "one quick red| fox jumps" },
    );
  });
});

test.describe("both mark overlapping ranges", () => {
  bothOrders("with the same mark: the union is marked", async (open) => {
    const room = await open(page(p(SENTENCE)));
    const [a, b] = room.people;
    await a.select("one [quick brown] fox");
    await b.select("quick [brown fox] jumps");
    await a.press("Mod+b");
    await b.press("Mod+b");
    await room.agree("then", {
      A: "one [<b:quick brown>]<b: fox> jumps",
      B: "one <b:quick >[<b:brown fox>] jumps",
    });
  });

  bothOrders("with different marks: each keeps its range", async (open) => {
    const room = await open(page(p(SENTENCE)));
    const [a, b] = room.people;
    await a.select("one [quick brown] fox");
    await b.select("quick [brown fox] jumps");
    await a.press("Mod+b");
    await b.press("Mod+i");
    await room.agree("then", {
      A: "one [<b:quick ><bi:brown>]<i: fox> jumps",
      B: "one <b:quick >[<bi:brown><i: fox>] jumps",
    });
  });

  bothOrders(
    "one removes the mark from a range in which the other adds it",
    async (open) => {
      // Mod+b on a range that is partly bold removes the mark from all of it.
      const room = await open(
        page(p("one ", bold("quick"), " brown fox jumps")),
      );
      const [a, b] = room.people;
      await a.select("one [quick brown] fox");
      await b.select("quick [brown fox] jumps");
      await a.press("Mod+b");
      await b.press("Mod+b");
      // A found " brown" not bold and wrote nothing for it: B's mark stays.
      await room.agree("then", {
        A: "one [quick <b:brown>]<b: fox> jumps",
        B: "one quick [<b:brown fox>] jumps",
      });
    },
  );
});

test.describe("one removes a mark that the other is typing in", () => {
  bothOrders(
    "in the middle of it: the typing loses the mark too",
    async (open) => {
      const room = await open(
        page(p("one quick ", bold("brown fox"), " jumps")),
      );
      const [a, b] = room.people;
      await a.select("quick [brown fox] jumps");
      await b.caret("brown| fox");
      await a.press("Mod+b");
      await b.type("XY");
      expect(await room.look("before anything is delivered", false)).toEqual(
        [],
      );
      await room.agree("then", {
        A: "one quick [brownXY fox] jumps",
        B: "one quick brownXY| fox jumps",
      });
      await b.type("Z");
      await room.agree("B types on", {
        A: "one quick [brownXYZ fox] jumps",
        B: "one quick brownXYZ| fox jumps",
      });
    },
  );

  bothOrders(
    "at its end: the typing keeps the mark or not, by peer id",
    async (open, lower) => {
      const room = await open(
        page(p("one quick ", bold("brown fox"), " jumps")),
      );
      const [a, b] = room.people;
      await a.select("quick [brown fox] jumps");
      await b.caret("fox| jumps");
      await a.press("Mod+b");
      await b.type("XY");
      await room.agree(
        "then",
        lower === "A"
          ? {
              A: "one quick [brown fox]<b:XY> jumps",
              B: "one quick brown fox<b:XY>| jumps",
            }
          : {
              A: "one quick [brown fox]XY jumps",
              B: "one quick brown foxXY| jumps",
            },
      );
      // B goes on in the style their text now has.
      await b.type("Z");
      await room.agree("B types on", {
        B:
          lower === "A"
            ? "one quick brown fox<b:XYZ>| jumps"
            : "one quick brown foxXYZ| jumps",
      });
    },
  );
});

test.describe("a mark switched on at an empty caret, then typing", () => {
  bothOrders("alone", async (open) => {
    const room = await open(page(p(SENTENCE)));
    const [a] = room.people;
    await a.caret("quick |brown");
    await a.press("Mod+b");
    await a.type("BOLD ");
    await room.agree("then", { A: "one quick <b:BOLD >|brown fox jumps" });
    await a.press("Mod+b");
    await a.type("plain ");
    await room.agree("switched off again", {
      A: "one quick <b:BOLD >plain |brown fox jumps",
    });
  });

  bothOrders(
    "while the other types at the same place: each text keeps its own style",
    async (open, lower) => {
      const room = await open(page(p(SENTENCE)));
      const [a, b] = room.people;
      await a.caret("quick |brown");
      await b.caret("quick |brown");
      await a.press("Mod+b");
      await a.type("BOLD");
      await b.type("plain");
      await room.agree(
        "then",
        lower === "A"
          ? {
              A: "one quick <b:BOLD>|plainbrown fox jumps",
              B: "one quick <b:BOLD>plain|brown fox jumps",
            }
          : {
              A: "one quick plain<b:BOLD>|brown fox jumps",
              B: "one quick plain|<b:BOLD>brown fox jumps",
            },
      );
      await a.type("1");
      await b.type("2");
      await room.agree(
        "one more character each",
        lower === "A"
          ? {
              A: "one quick <b:BOLD1>|plain2brown fox jumps",
              B: "one quick <b:BOLD1>plain2|brown fox jumps",
            }
          : {
              A: "one quick plain2<b:BOLD1>|brown fox jumps",
              B: "one quick plain2|<b:BOLD1>brown fox jumps",
            },
      );
    },
  );

  bothOrders(
    "when a change by the other arrives before the first character",
    async (open) => {
      const room = await open(page(p(SENTENCE), p("second")));
      const [a, b] = room.people;
      await a.caret("quick |brown");
      await b.caret("second|");
      await a.press("Mod+b");
      await b.type("!");
      await room.deliver(b, a);
      await a.type("BOLD");
      await room.agree("then", {
        A: ["one quick <b:BOLD>|brown fox jumps", "second!"],
      });
    },
  );

  bothOrders(
    "when the other's typing in the same paragraph arrives before the first character",
    async (open) => {
      const room = await open(page(p(SENTENCE)));
      const [a, b] = room.people;
      await a.caret("quick |brown");
      await b.caret("one| quick");
      await a.press("Mod+b");
      await b.type("!");
      await room.deliver(b, a);
      await a.type("BOLD");
      await room.agree("then", {
        A: "one! quick <b:BOLD>|brown fox jumps",
      });
    },
  );

  bothOrders(
    "when only the other's cursor arrives before the first character",
    async (open) => {
      const room = await open(page(p(SENTENCE)));
      const [a, b] = room.people;
      await a.caret("quick |brown");
      await a.press("Mod+b");
      await b.caret("one| quick");
      await room.deliver(b, a);
      await a.type("BOLD");
      await room.agree("then", {
        A: "one quick <b:BOLD>|brown fox jumps",
      });
    },
  );

  // What the other changes right at the caret, or around the caret's
  // paragraph, replaces a range of the editor's document that starts at the
  // caret or holds its paragraph. The caret has not left its text.
  bothOrders(
    "when the other deletes the character right after the caret",
    async (open) => {
      const room = await open(page(p("one quick brown fox"), p("second")));
      const [a, b] = room.people;
      await a.caret("quick| brown");
      await room.sync();
      await a.press("Mod+b");
      await b.caret("quick| brown");
      await b.press("Delete");
      await room.deliver(b, a);
      await a.type("X");
      await room.agree("then", {
        A: ["one quick<b:X>|brown fox", "second"],
      });
    },
  );

  // This one passed before the marks were tied to the caret's block as well:
  // it is here so that the pair stays whole.
  bothOrders(
    "when the other deletes the character right before the caret",
    async (open) => {
      const room = await open(page(p("one quick brown fox"), p("second")));
      const [a, b] = room.people;
      await a.caret("quick| brown");
      await room.sync();
      await a.press("Mod+b");
      await b.caret("quick| brown");
      await b.press("Backspace");
      await room.deliver(b, a);
      await a.type("X");
      await room.agree("then", {
        A: ["one quic<b:X>| brown fox", "second"],
      });
    },
  );

  bothOrders(
    "when the other marks the word right after the caret",
    async (open) => {
      const room = await open(page(p("one quick brown fox"), p("second")));
      const [a, b] = room.people;
      await a.caret("quick |brown");
      await room.sync();
      await a.press("Mod+b");
      await b.select("quick [brown] fox");
      await b.press("Mod+i");
      await room.deliver(b, a);
      await a.type("X");
      await room.agree("then", {
        A: ["one quick <b:X>|<i:brown> fox", "second"],
      });
    },
  );

  bothOrders(
    "when the other's typing in the paragraphs before and after arrives in one delivery",
    async (open) => {
      const room = await open(
        page(p("first line"), p("one quick brown fox"), p("third line")),
      );
      const [a, b] = room.people;
      await a.caret("quick| brown");
      await room.sync();
      await a.press("Mod+b");
      await b.caret("first| line");
      await b.type("B");
      await b.caret("third| line");
      await b.type("C");
      await room.deliver(b, a);
      await a.type("X");
      await room.agree("then", {
        A: ["firstB line", "one quick<b:X>| brown fox", "thirdC line"],
      });
    },
  );

  // The mark was switched on for a place in a text. When that text is gone,
  // the mark is not carried to wherever the caret ends up.
  bothOrders(
    "when the other deletes the paragraph the caret is in: the mark is dropped",
    async (open) => {
      const room = await open(
        page(p("one quick brown fox"), p("second"), p("third")),
      );
      const [a, b] = room.people;
      await a.caret("sec|ond");
      await room.sync();
      await a.press("Mod+b");
      await b.caret("one quick brown fox|");
      await b.press("Shift+ArrowRight", 7);
      expect(await b.mine()).toEqual([
        "one quick brown fox[",
        "second]",
        "third",
      ]);
      await b.press("Backspace");
      await room.deliver(b, a);
      await a.type("X");
      await room.agree("then", {
        A: ["one quick brown fox", "X|third"],
      });
    },
  );

  bothOrders(
    "switched off at the end of bold text, when a change by the other arrives before the first character",
    async (open) => {
      const room = await open(
        page(p("one quick ", bold("brown"), " fox jumps"), p("second")),
      );
      const [a, b] = room.people;
      await a.caret("brown| fox");
      await b.caret("second|");
      await a.press("Mod+b");
      await b.type("!");
      await room.deliver(b, a);
      await a.type("plain");
      await room.agree("then", {
        A: ["one quick <b:brown>plain| fox jumps", "second!"],
      });
    },
  );
});

test.describe("the caret of one person when the other marks the text around it", () => {
  bothOrders(
    "inside the range: it stays, and what is typed is marked",
    async (open) => {
      const room = await open(page(p(SENTENCE)));
      const [a, b] = room.people;
      await a.caret("bro|wn");
      await b.select("quick [brown fox] jumps");
      await b.press("Mod+b");
      await room.agree("then", { A: "one quick <b:bro>|<b:wn fox> jumps" });
      await a.type("Z");
      await room.agree("A types", {
        A: "one quick <b:broZ>|<b:wn fox> jumps",
        B: "one quick [<b:broZwn fox>] jumps",
      });
    },
  );

  bothOrders(
    "at the end of the range: it stays, and what is typed is marked",
    async (open) => {
      const room = await open(page(p(SENTENCE)));
      const [a, b] = room.people;
      await a.caret("fox| jumps");
      await b.select("quick [brown fox] jumps");
      await b.press("Mod+b");
      await room.agree("then", { A: "one quick <b:brown fox>| jumps" });
      await a.type("Z");
      await room.agree("A types", {
        A: "one quick <b:brown foxZ>| jumps",
        B: "one quick [<b:brown fox>]<b:Z> jumps",
      });
    },
  );

  bothOrders("a selection across the range: it stays", async (open) => {
    const room = await open(page(p(SENTENCE)));
    const [a, b] = room.people;
    await a.select("one [quick brown fox] jumps");
    await b.select("quick [brown] fox");
    await b.press("Mod+b");
    await room.agree("then", { A: "one [quick <b:brown> fox] jumps" });
    await a.press("Mod+i");
    await room.agree("A marks their selection", {
      A: "one [<i:quick ><bi:brown><i: fox>] jumps",
      B: "one <i:quick >[<bi:brown>]<i: fox> jumps",
    });
  });
});

test.describe("a mark that does not grow when one types at its end: a link", () => {
  bothOrders(
    "one makes a link while the other types at its end: in the link or not, by peer id",
    async (open, lower) => {
      const room = await open(page(p(SENTENCE)));
      const [a, b] = room.people;
      await a.select("quick [brown fox] jumps");
      await b.caret("fox| jumps");
      await a.press("Mod+k");
      await b.type("XY");
      await room.agree(
        "then",
        lower === "A"
          ? {
              A: "one quick [<a:brown fox>]XY jumps",
              B: "one quick <a:brown fox>XY| jumps",
            }
          : {
              A: "one quick [<a:brown fox>]<a:XY> jumps",
              B: "one quick <a:brown foxXY>| jumps",
            },
      );
      // What is typed after the link from now on is not in it.
      await b.type("Z");
      await room.agree("B types on", {
        B:
          lower === "A"
            ? "one quick <a:brown fox>XYZ| jumps"
            : "one quick <a:brown foxXY>Z| jumps",
      });
    },
  );
});

test.describe("both type in marked text, each key delivered at once", () => {
  bothOrders(
    "at the same place in a bold word: each keeps their run",
    async (open) => {
      const room = await open(
        page(p("one quick ", bold("brown fox"), " jumps")),
      );
      const [a, b] = room.people;
      await a.caret("brown| fox");
      await b.caret("brown| fox");
      for (const [x, y] of ["a1", "b2", "c3"]) {
        await a.type(x);
        await room.deliver(a, b);
        await b.type(y);
        await room.deliver(b, a);
      }
      await room.agree("then", {
        A: "one quick <b:brown123abc>|<b: fox> jumps",
        B: "one quick <b:brown123>|<b:abc fox> jumps",
      });
    },
  );
});

test.describe("updates that arrive in another order, or twice", () => {
  bothOrders("marks and typing, last first and each twice", async (open) => {
    const room = await open(page(p(SENTENCE)));
    const [a, b] = room.people;
    await a.select("quick [brown fox] jumps");
    await a.press("Mod+b");
    await a.select("one [quick brown] fox");
    await a.press("Mod+i");
    await a.caret("brown| fox");
    await a.type("XY");
    await b.caret("jumps|");
    await room.deliver(a, b, { order: "reversed", twice: true, how: "each" });
    await room.agree("then", {
      A: "one <i:quick ><bi:brownXY>|<b: fox> jumps",
      B: "one <i:quick ><bi:brownXY><b: fox> jumps|",
    });
  });
});

test.describe("known limits", () => {
  // A block is one Loro container, and Enter in its middle deletes the end of
  // its text and writes it again in a new block. A mark that someone else puts
  // on that text at the same moment is put on the deleted text.
  bothOrders(
    "one marks a range while the other presses Enter inside it: the part after the cut is not marked",
    async (open) => {
      const room = await open(page(p(SENTENCE)));
      const [a, b] = room.people;
      await a.select("quick [brown fox] jumps");
      await b.caret("brown| fox");
      await a.press("Mod+b");
      await b.press("Enter");
      await room.agree("then", {
        // Wanted: " fox" bold in the second paragraph.
        B: ["one quick <b:brown>", "| fox jumps"],
      });
    },
  );

  // The text after the cut is written again in a new block, and the caret
  // goes there with it. The marks switched on at the caret are kept only
  // while the caret stays in its block.
  bothOrders(
    "a mark switched on at the caret is dropped when the other presses Enter before it in the same paragraph",
    async (open) => {
      const room = await open(page(p(SENTENCE)));
      const [a, b] = room.people;
      await a.caret("brown| fox");
      await room.sync();
      await a.press("Mod+b");
      await b.caret("one| quick");
      await b.press("Enter");
      await room.deliver(b, a);
      await a.type("X");
      await room.agree("then", {
        // Wanted: "X" bold.
        A: ["one", " quick brownX| fox jumps"],
      });
    },
  );
});
