// Pasting, with two people: what the editor makes of what is pasted (plain
// text, HTML from a browser, from a word processor, from a spreadsheet,
// Markdown as text), and what happens to what the other types meanwhile.
// In Chromium the content goes through the system clipboard and Mod+v;
// Firefox and WebKit do not let a page write the clipboard, so the editor
// gets the paste event the browser would send.
//
// The test page's schema is a paragraph, a bullet list, bold, italic and a
// link: what it has no rule for is left out by ProseMirror, its text kept.
// Whatever is pasted ends as blocks of the schema or as text.
import { bothOrders, expect, li, p, page, test, ul } from "./people";

test.describe("pasting", () => {
  bothOrders(
    "HTML from a browser, with marks, inside a line the other types in",
    async (open) => {
      const room = await open(page(p("one  two"), p("end")));
      const [a, b] = room.people;
      await a.caret("one | two");
      await b.caret("two|");
      await a.paste({
        "text/html":
          '<meta charset="utf-8"><span style="color: rgb(0, 0, 0); font-family: Arial">is <b>bold</b> and <i>slanted</i> and <a href="https://example.com/">linked</a></span>',
        "text/plain": "is bold and slanted and linked",
      });
      await b.type("!");
      await room.agree("then", {
        A: ["one is <b:bold> and <i:slanted> and <a:linked>| two!", "end"],
        B: ["one is <b:bold> and <i:slanted> and <a:linked> two!|", "end"],
      });
    },
  );

  bothOrders(
    "two paragraphs, the other typing before the caret",
    async (open) => {
      const room = await open(page(p("one  two"), p("end")));
      const [a, b] = room.people;
      await a.caret("one | two");
      await b.caret("o|ne");
      await a.paste({
        "text/html": "<p>first</p><p>second</p>",
        "text/plain": "first\n\nsecond",
      });
      await b.type("BB");
      await room.agree("then", {
        A: ["oBBne first", "second| two", "end"],
        B: ["oBB|ne first", "second two", "end"],
      });
    },
  );

  bothOrders(
    "two paragraphs, the other typing after the caret: their typing stays in the first half",
    async (open) => {
      // Pasting several blocks cuts the line in two, as Enter does: what the
      // other typed after the cut stays in the first half, the second half
      // being a new block (the brief's "Tech stack": typing in a block whose
      // structure someone else changes).
      const room = await open(page(p("one  two"), p("end")));
      const [a, b] = room.people;
      await a.caret("one | two");
      await b.caret("tw|o");
      await a.paste({
        "text/html": "<p>first</p><p>second</p>",
        "text/plain": "first\n\nsecond",
      });
      await b.type("BB");
      await room.agree("then", {
        A: ["one firstBB", "second| two", "end"],
        B: ["one firstBB|", "second two", "end"],
      });
    },
  );

  bothOrders(
    "a list, in an empty line, while the other types below",
    async (open) => {
      const room = await open(page(p("intro"), p(""), p("outro")));
      const [a, b] = room.people;
      await a.caretInBlock(1, "start");
      await b.caret("outro|");
      await a.paste({
        "text/html": "<ul><li><p>apples</p></li><li><p>pears</p></li></ul>",
        "text/plain": "apples\npears",
      });
      await b.type(" BB");
      await room.agree("then", {
        A: ["intro", "- apples", "- pears|", "outro BB"],
        B: ["intro", "- apples", "- pears", "outro BB|"],
      });
    },
  );

  bothOrders("plain text with line breaks", async (open) => {
    const room = await open(page(p("intro"), p(""), p("outro")));
    const [a, b] = room.people;
    await a.caretInBlock(1, "start");
    await b.caret("intro|");
    await a.paste({ "text/plain": "line one\nline two" });
    await b.type(" BB");
    await room.agree("then", {
      A: ["intro BB", "line one", "line two|", "outro"],
      B: ["intro BB|", "line one", "line two", "outro"],
    });
  });

  bothOrders("Markdown as plain text stays text", async (open) => {
    const room = await open(page(p("intro"), p("")));
    const [a, b] = room.people;
    await a.caretInBlock(1, "start");
    await b.caret("intro|");
    await a.paste({ "text/plain": "# Title\n- **item**\n[a](https://x.test)" });
    await b.type(" BB");
    await room.agree("then", {
      A: ["intro BB", "# Title", "- **item**", "[a](https://x.test)|"],
      B: ["intro BB|", "# Title", "- **item**", "[a](https://x.test)"],
    });
  });

  bothOrders(
    "HTML from a word processor: its styles and its own markup left out",
    async (open) => {
      const room = await open(page(p("intro"), p("")));
      const [a, b] = room.people;
      await a.caretInBlock(1, "start");
      await b.caret("intro|");
      // As Word writes it: namespaces, conditional comments, classes and
      // styles of its own, `o:p`, and a list as paragraphs.
      await a.paste({
        "text/html": [
          '<html xmlns:o="urn:schemas-microsoft-com:office:office"><head><style><!-- p.MsoNormal {margin:0cm} --></style></head><body>',
          "<!--StartFragment-->",
          '<p class=MsoNormal><b><span style="font-size:14.0pt;color:#C00000">Plan</span></b><o:p></o:p></p>',
          '<p class=MsoNormal>Week <i>one</i>: <span style="mso-spacerun:yes">&nbsp;</span>start<o:p></o:p></p>',
          "<!--EndFragment--></body></html>",
        ].join(""),
        "text/plain": "Plan\r\nWeek one:  start\r\n",
      });
      await b.type(" BB");
      await room.agree("then", {
        A: ["intro BB", "<b:Plan>", "Week <i:one>:  start|"],
        B: ["intro BB|", "<b:Plan>", "Week <i:one>:  start"],
      });
    },
  );

  bothOrders(
    "HTML from a spreadsheet: each cell's text, nothing of the table",
    async (open) => {
      const room = await open(page(p("intro"), p("")));
      const [a, b] = room.people;
      await a.caretInBlock(1, "start");
      await b.caret("intro|");
      await a.paste({
        "text/html":
          '<table border=0 cellpadding=0 cellspacing=0><col width=87><tr height=21><td style="color:red">Name</td><td>Count</td></tr><tr><td>pears</td><td align=right>3</td></tr></table>',
        "text/plain": "Name\tCount\npears\t3\n",
      });
      await b.type(" BB");
      // The test page's schema has no table and no rule for one: the
      // cells' text comes as one run (Savoir's editor makes each row a line).
      await room.agree("then", {
        A: ["intro BB", "NameCountpears3|"],
        B: ["intro BB|", "NameCountpears3"],
      });
    },
  );

  bothOrders(
    "a paste undone, after the other typed beside it",
    async (open) => {
      const room = await open(page(p("one  two")));
      const [a, b] = room.people;
      await a.caret("one | two");
      await a.paste({
        "text/html": "<p>is <b>bold</b></p>",
        "text/plain": "is bold",
      });
      await room.sync();
      await b.caret("two|");
      await b.type("!");
      await room.sync();
      await a.press("Mod+z");
      await room.agree("then", {
        A: ["one | two!"],
        B: ["one  two!|"],
      });
    },
  );

  bothOrders("a block copied and pasted in the same page", async (open) => {
    const room = await open(page(ul(li("apples"), li("pears")), p("")));
    const [a, b] = room.people;
    await a.select("[apples]");
    await a.press("Mod+c");
    await a.caretInBlock(2, "start");
    await b.caret("pears|");
    await a.press("Mod+v");
    await b.type(" BB");
    await room.agree("then", {
      A: ["- apples", "- pears BB", "~", "- apples|"],
      B: ["- apples", "- pears BB|", "~", "- apples"],
    });
  });

  bothOrders("what a page must not run or keep is left out", async (open) => {
    const room = await open(page(p("one  two")));
    const [a, b] = room.people;
    await a.caret("one | two");
    await b.caret("two|");
    await a.paste({
      "text/html":
        '<p>x<img src="data:," onerror="window.pwned = true"><script>window.pwned = true</script>' +
        '<span style="color:red" onclick="window.pwned = true">red</span></p>',
      "text/plain": "xred",
    });
    await b.type("!");
    await room.agree("then", {
      A: ["one xred| two!"],
      B: ["one xred two!|"],
    });
    for (const person of [a, b]) {
      const left = await person.page.evaluate(() => ({
        pwned: "pwned" in window,
        html: document.querySelector(".ProseMirror")?.innerHTML ?? "",
      }));
      expect(left.pwned, `${person.name}: something pasted ran`).toBe(false);
      // The editor's own drawing aside: the others' cursors, and the image
      // that keeps an empty line open.
      expect(left.html).not.toMatch(
        /onerror|onclick|<script|<img(?! class="ProseMirror-separator")|style="color/,
      );
    }
  });
});
