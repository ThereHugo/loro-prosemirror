// Input methods, with two people: a word composed in Japanese, or a letter
// with an accent typed by a dead key, while what the other does arrives. In
// Chromium through its own input method interface; in Firefox and WebKit,
// whose input methods Playwright cannot drive, the page writes the
// composition as a browser does, with its events (see `compose` in
// page/main.ts): those runs prove what the editor and the binding do with a
// composition, not what a real input method of that engine does.
import { bothOrders, p, page, test, ul } from "./people";

test.describe("input methods", () => {
  bothOrders("a Japanese word composed alone", async (open) => {
    const room = await open(page(p("one two"), p("end")));
    const [a, b] = room.people;
    await a.caret("one two|");
    await a.compose("に");
    await a.compose("にほ");
    await a.compose("にほん");
    await a.commit("日本");
    await room.agree("then", {
      A: ["one two日本|", "end"],
      B: ["one two日本", "end|"],
    });
  });

  bothOrders("letters with accents, by a dead key", async (open) => {
    const room = await open(page(p("caf"), p("end")));
    const [a] = room.people;
    await a.caret("caf|");
    await a.compose("´");
    await a.commit("é");
    await a.type(" ");
    await a.compose("¨");
    await a.commit("ü");
    await room.agree("then", { A: ["café ü|", "end"] });
  });

  bothOrders(
    "the other types in another line, mid-composition",
    async (open) => {
      const room = await open(page(p("one two"), p("end")));
      const [a, b] = room.people;
      await a.caret("one two|");
      await b.caret("end|");
      await a.compose("に");
      await a.compose("にほ");
      await b.press("Enter");
      await b.type("new");
      await room.deliver(b, a);
      await a.compose("にほん");
      await a.commit("日本");
      await room.agree("then", {
        A: ["one two日本|", "end", "new"],
        B: ["one two日本", "end", "new|"],
      });
    },
  );

  bothOrders(
    "the other types in the same line, before the composition, mid-composition",
    async (open) => {
      const room = await open(page(p("one two"), p("end")));
      const [a, b] = room.people;
      await a.caret("one two|");
      await b.caret("o|ne");
      await a.compose("に");
      await a.compose("にほ");
      await b.type("BB");
      await room.deliver(b, a);
      await a.compose("にほん");
      await a.commit("日本");
      await room.agree("then", {
        A: ["oBBne two日本|", "end"],
        B: ["oBB|ne two日本", "end"],
      });
    },
  );

  bothOrders(
    "the other types in the same line, their caret shown, mid-composition",
    async (open) => {
      // The other's caret cuts the line's text where they type.
      const room = await open(page(p("one two"), p("end")));
      const [a, b] = room.people;
      await a.caret("one two|");
      await b.caret("o|ne");
      await room.deliver(b, a);
      await a.compose("に");
      await a.compose("にほ");
      await b.type("BB");
      await room.deliver(b, a);
      await a.compose("にほん");
      await a.commit("日本");
      await room.agree("then", {
        A: ["oBBne two日本|", "end"],
        B: ["oBB|ne two日本", "end"],
      });
    },
  );

  bothOrders(
    "the other types after the composition, their caret shown, mid-composition",
    async (open) => {
      const room = await open(page(p("one two"), p("end")));
      const [a, b] = room.people;
      await a.caret("one |two");
      await b.caret("two|");
      await room.deliver(b, a);
      await a.compose("か");
      await b.type("BB");
      await room.deliver(b, a);
      await a.compose("かな");
      await a.commit("仮名");
      await room.agree("then", {
        A: ["one 仮名|twoBB", "end"],
        B: ["one 仮名twoBB|", "end"],
      });
    },
  );

  bothOrders(
    "the other types in the same line, after the composition, mid-composition",
    async (open) => {
      const room = await open(page(p("one two"), p("end")));
      const [a, b] = room.people;
      await a.caret("one |two");
      await b.caret("two|");
      await a.compose("é");
      await b.type("BB");
      await room.deliver(b, a);
      await a.commit("é");
      await room.agree("then", {
        A: ["one é|twoBB", "end"],
        B: ["one étwoBB|", "end"],
      });
    },
  );

  bothOrders(
    "the other types in the same list item, mid-composition",
    async (open) => {
      const room = await open(page(ul("apples and pears")));
      const [a, b] = room.people;
      await a.caret("apples and pears|");
      await b.caret("app|les");
      await a.compose("か");
      await b.type("BB");
      await room.deliver(b, a);
      await a.compose("かき");
      await a.commit("柿");
      await room.agree("then", {
        A: ["- appBBles and pears柿|"],
        B: ["- appBB|les and pears柿"],
      });
    },
  );

  bothOrders(
    "the other types at the place of the composition",
    async (open, lower) => {
      const room = await open(page(p("one two")));
      const [a, b] = room.people;
      await a.caret("one |two");
      await b.caret("one |two");
      await a.compose("か");
      await b.type("BB");
      await room.deliver(b, a);
      await a.compose("かな");
      await a.commit("仮名");
      // Who goes first is the order of peer ids, as for any two people
      // typing at one place. When the other's text comes first, it comes
      // exactly where the composition starts, and the composition ends:
      // what was composed so far stays, and the input method starts again
      // after it (a limit, see `keepComposition`).
      await room.agree(
        "then",
        lower === "A"
          ? { A: ["one 仮名|BBtwo"], B: ["one 仮名BB|two"] }
          : { A: ["one BBか仮名|two"], B: ["one BB|か仮名two"] },
      );
    },
  );

  bothOrders(
    "the other types just before the composition what comes before it",
    async (open) => {
      // Comparing the texts would put the other's space at the
      // composition's start, where the input method would take it: the
      // composition ends instead, as when the other types at its place.
      const room = await open(page(p("one two")));
      const [a, b] = room.people;
      await a.caret("one |two");
      await b.caret("one| two");
      await a.compose("か");
      await b.type(" ");
      await room.deliver(b, a);
      await a.compose("かな");
      await a.commit("仮名");
      await room.agree("then", {
        A: ["one  か仮名|two"],
        B: ["one | か仮名two"],
      });
    },
  );

  bothOrders(
    "the other replaces the text just before the composition",
    async (open) => {
      // What the other wrote must stay out of the composition: the
      // composition's start follows a deletion that ends there.
      const room = await open(page(p("one two")));
      const [a, b] = room.people;
      await a.caret("one |two");
      await b.select("one[ ]two");
      await a.compose("か");
      await b.type("X");
      await room.deliver(b, a);
      await a.compose("かな");
      await a.commit("仮名");
      await room.agree("then", { A: ["oneX仮名|two"], B: ["oneX|仮名two"] });
    },
  );

  bothOrders("the other types in the composition", async (open) => {
    // The composition ends: what was composed so far stays, with the
    // other's letter in it, and the input method starts again after it.
    const room = await open(page(p("one two")));
    const [a, b] = room.people;
    await a.caret("one two|");
    await a.compose("に");
    await a.compose("にほ");
    await room.deliver(a, b);
    await b.caret("twoに|ほ");
    await b.type("X");
    await room.deliver(b, a);
    await a.compose("にほん");
    await a.commit("日本");
    await room.agree("then", {
      A: ["one twoにXほ日本|"],
      B: ["one twoにX|ほ日本"],
    });
  });

  bothOrders("the other deletes the line being composed in", async (open) => {
    // What is composed lands where the caret went: the start of the next line.
    const room = await open(page(p("one"), p("two"), p("three")));
    const [a, b] = room.people;
    await a.caret("two|");
    await b.caret("three|");
    await a.compose("ü");
    await b.select("[two]");
    await b.press("Backspace", 2);
    await room.deliver(b, a);
    await a.commit("ü");
    await room.agree("then", {
      A: ["one", "ü|three"],
      B: ["one|", "üthree"],
    });
  });

  bothOrders(
    "a composition undone, after the other typed in the line",
    async (open) => {
      const room = await open(page(p("one two")));
      const [a, b] = room.people;
      await a.caret("one two|");
      await a.compose("に");
      await a.compose("にほ");
      await a.commit("日本");
      await room.sync();
      await b.caret("o|ne");
      await b.type("BB");
      await room.sync();
      await a.press("Mod+z");
      await room.agree("then", {
        A: ["oBBne two|"],
        B: ["oBB|ne two"],
      });
    },
  );
});
