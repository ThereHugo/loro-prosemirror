// Inline nodes that hold nothing, such as a mention, kept as one character
// of their block's text (`setInlineStore("text")`, LORO_INLINE=text). The
// test page inserts a mention of the person with Mod+e, with the marks at
// the caret; it shows as `@A`, and as `AT` in a snippet that places a caret.
//
// Kept in maps (the default), an inline node inserted inside a text moves
// the text after it to another LoroText, and what someone else types there
// at that moment stays before the node; a mark on it is not stored. Those
// limits are stated by the unit tests; these run with the node in the text,
// where neither holds.
//
// Every test also checks what `Room.look` checks: screen, Loro document,
// selection, logged errors, the same document for both, and each person's
// cursor drawn where their caret is.
import {
  AT,
  bold,
  bothOrders,
  IN_TEXT,
  mention,
  p,
  page,
  test,
} from "./people";

test.skip(!IN_TEXT, "inline nodes in the text: LORO_INLINE=text");

bothOrders(
  "a mention inserted inside a word while the other types at the end of the line",
  async (open) => {
    const room = await open(page(p("abcdef")));
    const [a, b] = room.people;
    await a.caret("abc|def");
    await b.caret("abcdef|");
    await a.press("Mod+e");
    await b.type("BB");
    await room.agree("then", {
      A: "abc@A|defBB",
      B: "abc@AdefBB|",
    });
  },
);

bothOrders(
  "a mention inserted where the other is typing",
  async (open, lower) => {
    const room = await open(page(p("one two")));
    const [a, b] = room.people;
    await a.caret("one |two");
    await b.caret("one |two");
    await a.press("Mod+e");
    await b.type("BB");
    // Loro orders what two people insert at one place by peer id; each
    // caret stays after what its person inserted.
    await room.agree("then", {
      A: lower === "A" ? "one @A|BBtwo" : "one BB@A|two",
      B: lower === "A" ? "one @ABB|two" : "one BB|@Atwo",
    });
    // Typed right after the mention: text, never a part of it.
    await a.type("x");
    await room.agree("A types after it", {
      A: lower === "A" ? "one @Ax|BBtwo" : "one BB@Ax|two",
    });
  },
);

bothOrders("two mentions inserted at the same place", async (open, lower) => {
  const room = await open(page(p("one two")));
  const [a, b] = room.people;
  await a.caret("one |two");
  await b.caret("one |two");
  await a.press("Mod+e");
  await b.press("Mod+e");
  await room.agree("then", {
    A: lower === "A" ? "one @A|@Btwo" : "one @B@A|two",
    B: lower === "A" ? "one @A@B|two" : "one @B|@Atwo",
  });
});

bothOrders(
  "a mention made bold while the other types beside it",
  async (open) => {
    const room = await open(page(p("ab", mention("C"), "cd")));
    const [a, b] = room.people;
    await a.select(`[ab${AT}]cd`);
    await b.caret(`ab${AT}cd|`);
    await a.press("Mod+b");
    await b.type("X");
    await room.agree("then", {
      A: "[<b:ab><b:@C>]cdX",
      B: "<b:ab><b:@C>cdX|",
    });
  },
);

bothOrders(
  "a mention with a mark, inserted and deleted while the other types after it",
  async (open) => {
    const room = await open(page(p(bold("ab"), "cd")));
    const [a, b] = room.people;
    await a.caret("ab|cd");
    await b.caret("abcd|");
    // At the end of bold text: the mention is bold, as text typed there is.
    await a.press("Mod+e");
    await b.type("X");
    await room.agree("inserted", {
      A: "<b:ab><b:@A>|cdX",
      B: "<b:ab><b:@A>cdX|",
    });
    await a.press("Backspace");
    await b.type("Y");
    await room.agree("deleted", {
      A: "<b:ab>|cdXY",
      B: "<b:ab>cdXY|",
    });
  },
);

bothOrders(
  "a mention undone and redone while the other types around it",
  async (open) => {
    const room = await open(page(p("one two")));
    const [a, b] = room.people;
    await a.caret("one |two");
    await a.press("Mod+e");
    await room.sync();
    // A click at the mention's edge selects it: the arrows go there.
    await b.caret("t|wo");
    await b.press("ArrowLeft");
    await b.type("B");
    await b.caret("|one");
    await b.press("ArrowRight", 4);
    await b.type("C");
    await room.sync();
    await a.press("Mod+z");
    // The caret is put back where it was before the mention, as for text:
    // after the space, before what the other typed there.
    await room.agree("undone", {
      A: "one |CBtwo",
      B: "one C|Btwo",
    });
    await a.press("Mod+Shift+z");
    await room.agree("redone", {
      A: "one C@A|Btwo",
      B: "one C|@ABtwo",
    });
  },
);

bothOrders(
  "the other's caret after a mention when someone types before it",
  async (open) => {
    const room = await open(page(p("hi ", mention("C"), " there")));
    const [a, b] = room.people;
    // A click at the mention's edge can select it: the arrows go there.
    await a.caret(" |there");
    await a.press("ArrowLeft");
    await b.caret("|hi");
    await b.type(">> ");
    await room.agree("then", {
      A: ">> hi @C| there",
      B: ">> |hi @C there",
    });
    await a.type("!");
    await room.agree("A types", {
      A: ">> hi @C!| there",
    });
  },
);
