# Browser tests: two people on one document

These tests run the plugins under a real ProseMirror editor in a real browser,
with two people on one document. They cover marks, lists, undo and redo from
the keyboard, the cursor of the other person, a block dragged with the mouse,
paste, input methods (a composition, as in Japanese or with dead keys), and
a block that holds nothing and stores attributes (a view of a database, as
an app shows one among a page's blocks: `view-blocks.spec.ts`).
They run in Chromium, Firefox and WebKit.

```bash
pnpm test:browser
```

The first time, download the browsers with `pnpm exec playwright install`, or
point `PLAYWRIGHT_CHROMIUM_PATH`, `PLAYWRIGHT_FIREFOX_PATH` and
`PLAYWRIGHT_WEBKIT_PATH` at browsers you already have. `--project chromium`
runs one engine.

## How they work

- Each person has a browser page of their own, with one editor in it
  (`page/main.ts`). The page is served by Vite from the sources in `src/`.
- Everything a person does goes through the keyboard and the mouse: a click
  to put the caret, Shift and the arrow keys to select, keys to type and to
  run commands (`Mod+b`, `Enter`, `Tab`, `Mod+z` and so on).
- The test carries the Loro updates and the cursor updates from one page to
  the other. So it decides who has seen what: two people can act at the same
  moment, and an update can arrive late, twice, or before another.
- Nothing is mocked. The editor, the Loro document, the undo manager and the
  cursor store are the real ones.

What differs by engine:

- Keys sent all at once (`burst`) need Chromium's DevTools protocol: those
  tests are skipped in Firefox and WebKit.
- A composition is sent through the DevTools protocol in Chromium, as an
  input method sends it. Firefox and WebKit have no such way from a test:
  the page plays it with the same DOM changes and events
  (`compositionstart`, `compositionupdate`, `beforeinput`, `input`,
  `compositionend`), which is what ProseMirror reads.
- A paste goes through the clipboard and `Mod+v` where the browser lets a
  test write it (Chromium), and through a `paste` event with the same data
  elsewhere.
- A drag is the page's own (`page/main.ts`), with Alt held, as an editor's
  handle would drag: one move of the same node, before or after a block.

`people.ts` holds the helpers. `Room.agree` delivers everything, then checks
what each person sees and that nothing is wrong in general: the screen shows
what the editor holds, the editor holds what its Loro document holds, the
browser's selection is the editor's, nothing was logged as an error, both
people see the same document, and each cursor is drawn where its owner's
caret is.

Loro orders what two people do at the same place by their peer ids. A test
written with `bothOrders` runs twice, once with each person having the lower
id.

## Reading a test

What a person sees is written one line per textblock:

| Written      | Means                                                  |
| ------------ | ------------------------------------------------------ |
| `- text`     | a list item; two more spaces for each level            |
| `<b:text>`   | bold; `<i:` italic, `<a:` link, `<bi:` bold and italic |
| `\|`         | the person's own caret                                 |
| `[` and `]`  | the person's own selection                             |
| `{A}`        | the cursor of A, as drawn in this editor               |
| `{A[` … `]}` | the selection of A, as drawn in this editor            |

Each run writes `test-results/browser-transcript.txt`: every test with what
each person did and saw, step by step.

## Known limits

The groups named `known limits` state outcomes that are not wanted and that
the library does not fix today. Each test names the outcome that is wanted.
Most come from one cause: a block that is split, joined, indented,
outdented or put into a list is deleted from the Loro document and written
again, so what someone else does to the old block at the same moment has
nowhere to go, and an undo of the change deletes the new block with what
others have typed in it since.

Two groups in `undo.spec.ts` are about the caret after a redo and have
another cause. An undo keeps, with the redo step it makes, where the caret
was before the change, and the redo goes by that place. A step that holds
changes made at two places has one such place, that of its first change. And
when loro-crdt passes over a redo step that would change nothing and does the
next one, the place kept with that next step is not used: the redo goes by
the caret as it is.

A composition under way in a line where the other types has its own case.
While someone composes, the plugin writes the other's change into the text
the input method holds instead of drawing the line again, which would write
the composed text twice. When the other's change comes where the
composition starts, in it or across it, the input method would take the
other's text as its own: the plugin draws the line again then, as before,
and part of the composition stays twice (`か仮名` where `仮名` was
composed), in the document too, with nothing of the other's lost
(`ime.spec.ts`: the other types at the place of the composition, just
before it, and in it). Outside Chromium the composition is played by the
page as a DOM range, which follows an edit as the plugin expects; whether
Safari's own input methods follow it the same way is not tested here, and
is to be tried by hand.

Content that a person's schema cannot show (a block type, an inline node or
a mark from another version of the app) is covered by the unit tests in
`tests/collaboration.test.ts`, not here. It stays in the Loro document, and
the editor that cannot show it edits around it. Two limits remain. A block
that this editor adds right after the block before such content goes after
that content, which stays with the block it followed. And this editor
cannot take such a mark off text: what it types inside text under the mark
takes the mark for the others, as it would with a mark it has. For that, the
plugin sets the document's default text style (`configDefaultTextStyle`),
which an app that wants another default for its own texts sets after it.

## Other sources

`LORO_PROSEMIRROR_SRC` runs the same tests on another copy of the library's
sources, for comparison:

```bash
git archive v0.4.4 src | tar -x -C /tmp/upstream
LORO_PROSEMIRROR_SRC=/tmp/upstream/src BROWSER_TEST_PORT=5198 pnpm test:browser
```

`BROWSER_TEST_PORT` (default 5199) is the port of the page, and
`BROWSER_TRANSCRIPT` the name of the transcript file.
