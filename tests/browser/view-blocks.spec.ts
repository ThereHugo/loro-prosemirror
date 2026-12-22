// A block that shows a view of a database, with two people: a block that
// holds nothing and stores the database's page and the view it shows, as an
// app puts one among a page's blocks (Savoir's specs/databases.md, "In a
// page"). The test page draws it as `@view(page:view)`; Mod+g puts one of
// the person's database (`dbA`, `dbB`) after the block the caret is in, and
// Mod+j shows the next view (table, board, list) in the block selected,
// Mod+Shift+j the person's own (`vA`, `vB`). The
// arrows select it from the line before, and Backspace deletes it.
//
// Every test also checks what `Room.look` checks: screen, Loro document,
// selection, logged errors, the same document for both, and each person's
// cursor drawn where their caret is.
import {
  bothOrders,
  byStore,
  expect,
  p,
  page,
  TREE,
  viewBlock,
} from "./people";

bothOrders(
  "a view block put after a line while the other types in it, undone and redone",
  async (open) => {
    const room = await open(page(p("one"), p("two")));
    const [a, b] = room.people;
    await a.caret("one|");
    await b.caret("one|");
    await a.press("Mod+g");
    await b.type("!");
    await room.agree("then", {
      A: ["one|!", "@view(dbA:table)", "two"],
      B: ["one!|", "@view(dbA:table)", "two"],
    });
    await a.press("Mod+z");
    // The caret goes back by a cursor kept in the text, which the other's
    // "!" typed at that place comes before.
    await room.agree("undone", {
      A: ["one!|", "two"],
      B: ["one!|", "two"],
    });
    await a.press("Mod+Shift+z");
    // The redo selects the block it brings back; the arrow goes on past it.
    await a.press("ArrowRight");
    await room.agree("redone", {
      A: ["one!", "@view(dbA:table)", "|two"],
      B: ["one!|", "@view(dbA:table)", "two"],
    });
  },
);

bothOrders(
  "two view blocks put after the same line at the same moment",
  async (open, lower) => {
    const room = await open(page(p("one"), p("two")));
    const [a, b] = room.people;
    await a.caret("one|");
    await b.caret("on|e");
    await a.press("Mod+g");
    await b.press("Mod+g");
    // Both kept, in one order for both: in a list the lower peer id's first,
    // in a tree either.
    await room.sync();
    const aFirst = TREE ? (await a.mine())[1].includes("dbA") : lower === "A";
    const [first, second] = aFirst ? ["dbA", "dbB"] : ["dbB", "dbA"];
    await room.agree("then", {
      A: ["one|", `@view(${first}:table)`, `@view(${second}:table)`, "two"],
      B: ["on|e", `@view(${first}:table)`, `@view(${second}:table)`, "two"],
    });
    await b.press("Mod+z");
    await room.agree("B undoes", {
      A: ["one|", "@view(dbA:table)", "two"],
    });
  },
);

bothOrders(
  "the view shown in a block chosen while the other types after it, undone",
  async (open) => {
    const room = await open(page(p("one"), viewBlock("db"), p("two")));
    const [a, b] = room.people;
    await a.caret("one|");
    await a.press("ArrowRight");
    await b.caret("two|");
    await a.press("Mod+j");
    await b.type("!");
    await a.press("ArrowRight");
    await room.agree("then", {
      A: ["one", "@view(db:board)", "|two!"],
      B: ["one", "@view(db:board)", "two!|"],
    });
    await a.press("ArrowLeft");
    await a.press("Mod+z");
    await a.caret("|two!");
    await room.agree("undone", {
      A: ["one", "@view(db:table)", "|two!"],
    });
  },
);

bothOrders(
  "two views chosen in one block, the later write kept",
  async (open) => {
    const room = await open(page(p("one"), viewBlock("db"), p("two")));
    const [a, b] = room.people;
    await a.caret("one|");
    await a.press("ArrowRight");
    await b.caret("one|");
    await b.press("ArrowRight");
    await a.press("Mod+j");
    await b.press("Mod+j", 2);
    // B's second choice took: B wrote twice, so B's is the later write.
    await expect
      .poll(async () => (await b.see()).lines[1])
      .toBe("@view(db:list)");
    await room.sync();
    await a.caret("|two");
    await b.caret("two|");
    await room.agree("then", {
      A: ["one", "@view(db:list)", "|two"],
      B: ["one", "@view(db:list)", "two|"],
    });
  },
);

bothOrders(
  "two views chosen in one block at the same moment",
  async (open, lower) => {
    const room = await open(page(p("one"), viewBlock("db"), p("two")));
    const [a, b] = room.people;
    await a.caret("one|");
    await a.press("ArrowRight");
    await b.caret("one|");
    await b.press("ArrowRight");
    await a.press("Mod+Shift+j");
    await b.press("Mod+Shift+j");
    await room.sync();
    await a.caret("|two");
    await b.caret("two|");
    // One write each at one time: the higher peer id's is kept, for both.
    const shown = lower === "A" ? "@view(db:vB)" : "@view(db:vA)";
    await room.agree("then", {
      A: ["one", shown, "|two"],
      B: ["one", shown, "two|"],
    });
  },
);

bothOrders(
  "a block deleted while the other chooses its view, and the deletion undone",
  async (open) => {
    const room = await open(page(p("one"), viewBlock("db"), p("two")));
    const [a, b] = room.people;
    await a.caret("one|");
    await a.press("ArrowRight");
    await b.caret("one|");
    await b.press("ArrowRight");
    await a.press("Backspace");
    await b.press("Mod+j");
    // B's choice took, before B hears of the deletion.
    await expect
      .poll(async () => (await b.see()).lines[1])
      .toBe("@view(db:board)");
    await b.caret("two|");
    await room.agree("then", {
      A: ["one", "|two"],
      B: ["one", "two|"],
    });
    await a.press("Mod+z");
    await room.sync();
    await a.caret("|two");
    // Back as one block. In a list the block brought back is a new one: the
    // view written on the deleted one is lost; the tree keeps it.
    const back = byStore("@view(db:table)", "@view(db:board)");
    await room.agree("undone", {
      A: ["one", back, "|two"],
      B: ["one", back, "two|"],
    });
  },
);
