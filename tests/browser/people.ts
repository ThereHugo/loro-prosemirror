// Several people on one document. Each has a browser page of their own, with
// a real editor that they drive with the keyboard and the mouse. The test
// carries the updates from one page to another, so it decides who has seen
// what when someone acts.
import {
  type Browser,
  type BrowserContext,
  expect,
  type Page,
  test as base,
} from "@playwright/test";

import type { DocJson, Seen } from "./page/harness";

// --- Documents ---------------------------------------------------------------

type TextJson = { type: "text"; text: string; marks?: { type: string }[] };
type MentionJson = {
  type: "mention";
  attrs: { name: string };
  marks?: { type: string }[];
};
type Inline = string | TextJson | MentionJson;
type BlockJson = { type: string; content?: unknown[] };

const MARKS: { [letter: string]: { type: string; attrs?: object } } = {
  b: { type: "bold" },
  i: { type: "italic" },
  a: { type: "link", attrs: { href: "https://example.com/" } },
};

/** Text with marks: `styled("bi", "text")` is bold and italic. */
export const styled = (letters: string, text: string): TextJson => ({
  type: "text",
  text,
  marks: [...letters].map((letter) => MARKS[letter]),
});
export const bold = (text: string) => styled("b", text);
export const italic = (text: string) => styled("i", text);
export const link = (text: string) => styled("a", text);
/** A mention of `name`: one inline node, `@name` on the page. */
export const mention = (name: string, letters = ""): MentionJson => ({
  type: "mention",
  attrs: { name },
  marks: [...letters].map((letter) => MARKS[letter]),
});
/** Where a mention is in a snippet that places a caret or a selection. */
export const AT = "\ufffc";

const inline = (content: Inline[]): (TextJson | MentionJson)[] =>
  content
    .filter((part) => part !== "")
    .map((part) =>
      typeof part === "string" ? { type: "text", text: part } : part,
    );
export const p = (...content: Inline[]): BlockJson => ({
  type: "paragraph",
  content: inline(content),
});
/** A list item: a string is a paragraph. */
export const li = (...blocks: (BlockJson | string)[]): BlockJson => ({
  type: "listItem",
  content: blocks.map((block) =>
    typeof block === "string" ? p(block) : block,
  ),
});
export const ul = (...items: (BlockJson | string)[]): BlockJson => ({
  type: "bulletList",
  content: items.map((item) => (typeof item === "string" ? li(item) : item)),
});
/** A block that shows the view `view` of the database `page`: `@view(page:view)`. */
export const viewBlock = (page: string, view = "table"): BlockJson =>
  ({
    type: "databaseView",
    attrs: { notebook: "nb", page, view },
  }) as BlockJson;
export const page = (...blocks: BlockJson[]): DocJson => ({
  type: "doc",
  content: blocks,
});

// --- The story of a test -----------------------------------------------------

class Story {
  private readonly lines: string[] = [];
  say(line: string): void {
    this.lines.push(line);
  }
  /** What someone sees: the first line names them, the others line up. */
  sees(name: string, lines: string[]): void {
    for (const [index, line] of lines.entries()) {
      this.say(
        `      ${index === 0 ? `${name} sees` : " ".repeat(name.length + 5)}  ${line}`,
      );
    }
  }
  text(): string {
    return this.lines.join("\n");
  }
}

// --- One person --------------------------------------------------------------

const modifier = (key: string): string =>
  key.replace(/\bMod\b/g, "ControlOrMeta");

const same = (x: unknown, y: unknown): boolean =>
  JSON.stringify(x) === JSON.stringify(y);

/** The modifier keys `burst` holds: their bit and their key code. */
const HELD: { [name: string]: { bit: number; code: number } } = {
  Control: { bit: 2, code: 17 },
  Meta: { bit: 4, code: 91 },
  Shift: { bit: 8, code: 16 },
};

export class Person {
  /** Errors and warnings the page logged, and exceptions it threw. */
  readonly errors: string[] = [];
  /** Document updates on their way to each other person. */
  readonly docQueue = new Map<Person, string[]>();
  readonly presenceQueue = new Map<Person, string[]>();
  private lastClick: { time: number; x: number; y: number } | null = null;

  constructor(
    readonly name: string,
    readonly page: Page,
    private readonly story: Story,
  ) {
    page.on("console", (message) => {
      if (message.type() === "error" || message.type() === "warning") {
        this.errors.push(`${message.type()}: ${message.text()}`);
      }
    });
    page.on("pageerror", (error) => {
      this.errors.push(`exception: ${error.message}`);
    });
  }

  /** Returns once the editor has finished what it was doing. */
  async settled(): Promise<void> {
    await this.page.evaluate(() => window.harness.settle());
  }

  /** What this person sees, once the editor has finished what it was doing. */
  async see(): Promise<Seen> {
    await this.settled();
    return this.page.evaluate(() => window.harness.see());
  }

  /** The document with this person's caret or selection. */
  async mine(): Promise<string[]> {
    return (await this.see()).mine;
  }

  /** The document with the cursors of the others, as drawn in this editor. */
  async others(): Promise<string[]> {
    return (await this.see()).remote;
  }

  private async locate(spec: string, marker: string): Promise<number> {
    const at = spec.indexOf(marker);
    if (at < 0) {
      throw new Error(`"${spec}" has no ${marker}`);
    }
    const snippet = spec.replace(/[|[\]]/g, "");
    const hits = await this.page.evaluate(
      (text) => window.harness.find(text),
      snippet,
    );
    if (hits.length !== 1) {
      throw new Error(
        `${this.name}: "${snippet}" is ${hits.length} times on the page, not once`,
      );
    }
    return hits[0] + spec.slice(0, at).replace(/[|[\]]/g, "").length;
  }

  private async clickAt(pos: number): Promise<void> {
    const { x, top, bottom } = await this.page.evaluate(
      (at) => window.harness.coords(at),
      pos,
    );
    const y = (top + bottom) / 2;
    // ProseMirror takes two clicks at one place within half a second for a
    // double click.
    const last = this.lastClick;
    if (last && Math.hypot(last.x - x, last.y - y) < 12) {
      const since = Date.now() - last.time;
      if (since < 550) {
        await this.page.waitForTimeout(550 - since);
      }
    }
    await this.page.mouse.click(x, y);
    this.lastClick = { time: Date.now(), x, y };
  }

  private async expectSelection(anchor: number, head: number): Promise<void> {
    let selection = { anchor: -1, head: -1 };
    for (let attempt = 0; attempt < 40; attempt++) {
      selection = (await this.see()).selection;
      if (selection.anchor === anchor && selection.head === head) {
        return;
      }
      await this.page.waitForTimeout(25);
    }
    throw new Error(
      `${this.name}: the selection is ${selection.anchor}-${selection.head}, wanted ${anchor}-${head}`,
    );
  }

  /** Click where `|` is in a piece of text that is once on the page. */
  async caret(spec: string): Promise<void> {
    const pos = await this.locate(spec, "|");
    await this.clickAt(pos);
    try {
      await this.expectSelection(pos, pos);
    } catch (error) {
      // About one click in a thousand lands elsewhere. Not looked into: the
      // place is read again and clicked again, once, and the transcript
      // says so, with where the selection was instead.
      this.story.say(
        `${this.name}  clicks at ${JSON.stringify(spec)}: the caret is not there (${String((error as Error).message)}), a second click`,
      );
      await this.clickAt(await this.locate(spec, "|"));
      await this.expectSelection(pos, pos);
    }
    this.story.say(`${this.name}  clicks at ${JSON.stringify(spec)}`);
  }

  /** Click at the start or the end of the nth textblock of the page. */
  async caretInBlock(index: number, where: "start" | "end"): Promise<void> {
    const blocks = await this.page.evaluate(() => window.harness.textblocks());
    const block = blocks[index];
    if (!block) {
      throw new Error(`${this.name}: the page has no textblock ${index}`);
    }
    const pos = block[where];
    await this.clickAt(pos);
    await this.expectSelection(pos, pos);
    this.story.say(
      `${this.name}  clicks at the ${where} of block ${index + 1}`,
    );
  }

  /**
   * Select from `[` to `]`: a click, then Shift and the arrow keys. With
   * `backward`, from `]` to `[`.
   */
  async select(spec: string, backward = false): Promise<void> {
    const from = await this.locate(spec, "[");
    const to = await this.locate(spec, "]");
    const anchor = backward ? to : from;
    const head = backward ? from : to;
    await this.clickAt(anchor);
    await this.expectSelection(anchor, anchor);
    const key = backward ? "Shift+ArrowLeft" : "Shift+ArrowRight";
    for (let step = 0; step < to - from; step++) {
      await this.page.keyboard.press(key);
    }
    await this.expectSelection(anchor, head);
    this.story.say(
      `${this.name}  selects ${JSON.stringify(spec)}${backward ? " from its end" : ""}`,
    );
  }

  async type(text: string): Promise<void> {
    await this.page.keyboard.type(text);
    this.story.say(`${this.name}  types ${JSON.stringify(text)}`);
  }

  /** Press a key, such as "Enter", "Mod+b" or "Shift+Tab". */
  async press(key: string, times = 1): Promise<void> {
    for (let count = 0; count < times; count++) {
      await this.page.keyboard.press(modifier(key));
    }
    this.story.say(
      `${this.name}  presses ${key}${times > 1 ? ` ${times} times` : ""}`,
    );
  }

  /**
   * Paste `data` (type to value): through the system clipboard and Mod+v
   * where the page may write the clipboard (Chromium), else as the paste
   * event the browser would send.
   */
  async paste(data: { [type: string]: string }): Promise<void> {
    let how = "";
    try {
      await this.page.evaluate(async (content) => {
        const item = new ClipboardItem(
          Object.fromEntries(
            Object.entries(content).map(([type, value]) => [
              type,
              new Blob([value], { type }),
            ]),
          ),
        );
        await navigator.clipboard.write([item]);
      }, data);
      await this.page.keyboard.press("ControlOrMeta+v");
    } catch {
      how = " (as a paste event: the clipboard cannot be written here)";
      await this.page.evaluate((content) => {
        window.harness.paste(content);
      }, data);
    }
    this.story.say(`${this.name}  pastes ${JSON.stringify(data)}${how}`);
  }

  /**
   * Compose `text` with an input method, without committing it; `commit`
   * ends the composition with its text. In Chromium through its own input
   * method interface; in Firefox and WebKit, whose input methods Playwright
   * cannot drive, the page writes the composition as a browser does (see
   * `compose` in page/main.ts).
   */
  async compose(text: string, commit = false): Promise<void> {
    if (this.engine() === "chromium") {
      const session = await this.page.context().newCDPSession(this.page);
      await (commit
        ? session.send("Input.insertText", { text })
        : session.send("Input.imeSetComposition", {
            text,
            selectionStart: text.length,
            selectionEnd: text.length,
          }));
      await session.detach();
    } else {
      await this.page.evaluate(
        ([composed, ends]) => window.harness.compose(composed, ends),
        [text, commit] as const,
      );
    }
    this.story.say(
      `${this.name}  ${commit ? "commits" : "composes"} ${JSON.stringify(text)}`,
    );
  }

  async commit(text: string): Promise<void> {
    await this.compose(text, true);
  }

  /**
   * Drag the block holding `from` (a snippet that is once on the page) with
   * the mouse, Alt held, and let it go over the block holding `to`, in its
   * upper half (`before`) or lower half (`after`).
   */
  async drag(
    from: string,
    to: string,
    side: "before" | "after",
  ): Promise<void> {
    const point = async (
      snippet: string,
      where: "middle" | "before" | "after",
    ) => {
      const at = await this.locate(`${snippet}|`, "|");
      const { x, top, bottom } = await this.page.evaluate(
        (pos) => window.harness.coords(pos),
        at - 1,
      );
      const y =
        where === "before"
          ? top + 1
          : where === "after"
            ? bottom - 1
            : (top + bottom) / 2;
      return { x, y };
    };
    const start = await point(from, "middle");
    const end = await point(to, side);
    await this.page.keyboard.down("Alt");
    await this.page.mouse.move(start.x, start.y);
    await this.page.mouse.down();
    await this.page.mouse.move(end.x, end.y, { steps: 4 });
    await this.page.mouse.up();
    await this.page.keyboard.up("Alt");
    this.story.say(
      `${this.name}  drags the block of ${JSON.stringify(from)} ${side} the block of ${JSON.stringify(to)}`,
    );
  }

  /** The engine this person's page runs in. */
  engine(): string | undefined {
    return this.page.context().browser()?.browserType().name();
  }

  /**
   * The browser's own undo or redo, as its Edit menu or context menu sends
   * it: an input event, with no key. Whether the editor took it.
   */
  async browserHistory(kind: "undo" | "redo"): Promise<boolean> {
    const taken = await this.page.evaluate(
      (inputType) => {
        const event = new InputEvent("beforeinput", {
          inputType,
          bubbles: true,
          cancelable: true,
        });
        document.querySelector(".ProseMirror")?.dispatchEvent(event);
        return event.defaultPrevented;
      },
      kind === "undo" ? "historyUndo" : "historyRedo",
    );
    this.story.say(`${this.name}  chooses ${kind} in the browser's menu`);
    return taken;
  }

  async wait(ms: number): Promise<void> {
    await this.page.waitForTimeout(ms);
    this.story.say(`${this.name}  waits ${ms} ms`);
  }

  /**
   * Press keys so that they all reach the page before it handles the first,
   * as keys do when they were pressed while the page was busy. The page then
   * handles one after the other without running a timer in between: a
   * browser serves the input that is waiting before the timers that are due.
   * Each key is a letter, or a letter with `Mod` and `Shift`.
   *
   * Chromium only: the keys go through its DevTools protocol, all sent
   * before the first is handled. Firefox and WebKit have no such way in
   * Playwright (each key is sent once the one before is handled), so a test
   * that bursts is skipped there.
   */
  async burst(...keys: string[]): Promise<void> {
    base.skip(
      this.engine() !== "chromium",
      "keys sent at once need Chromium's DevTools protocol",
    );
    const session = await this.page.context().newCDPSession(this.page);
    const mod = process.platform === "darwin" ? "Meta" : "Control";
    const sent: Promise<unknown>[] = [];
    const send = (event: { [name: string]: unknown }) => {
      sent.push(session.send("Input.dispatchKeyEvent", event as never));
    };
    for (const key of keys) {
      const parts = key.split("+");
      const letter = parts.pop()!;
      if (!/^[a-z]$/.test(letter)) {
        throw new Error(`burst takes letters, not ${JSON.stringify(key)}`);
      }
      const held = parts.map((part) => (part === "Mod" ? mod : part));
      let modifiers = 0;
      const hold = (type: "rawKeyDown" | "keyUp", name: string) => {
        modifiers ^= HELD[name].bit;
        send({
          type,
          key: name,
          code: `${name}Left`,
          windowsVirtualKeyCode: HELD[name].code,
          modifiers,
        });
      };
      for (const name of held) {
        hold("rawKeyDown", name);
      }
      const shifted = held.includes("Shift");
      const plain = held.every((name) => name === "Shift");
      const typed = shifted ? letter.toUpperCase() : letter;
      const which = {
        key: typed,
        code: `Key${letter.toUpperCase()}`,
        windowsVirtualKeyCode: letter.toUpperCase().charCodeAt(0),
        modifiers,
      };
      send({
        ...which,
        type: plain ? "keyDown" : "rawKeyDown",
        ...(plain ? { text: typed } : {}),
      });
      send({ ...which, type: "keyUp" });
      for (const name of [...held].reverse()) {
        hold("keyUp", name);
      }
    }
    await Promise.all(sent);
    await session.detach();
    this.story.say(`${this.name}  presses ${keys.join(", then at once ")}`);
  }
}

// --- The room ----------------------------------------------------------------

export type DeliverOptions = {
  /** Default: both. */
  what?: "doc" | "presence" | "both";
  /** One import for all waiting updates, or one import each. */
  how?: "batch" | "each";
  /** Deliver the waiting updates in another order, or each one twice. */
  order?: "sent" | "reversed";
  twice?: boolean;
};

export class Room {
  constructor(
    readonly people: Person[],
    private readonly story: Story,
  ) {}

  /**
   * Move what each person produced into the queues towards the others. Each
   * page first finishes what it was doing: a key that moves the caret is
   * read by the editor from the browser's `selectionchange`, after the key
   * press has returned, and the new cursor is only then sent.
   */
  private async collect(): Promise<void> {
    for (const person of this.people) {
      await person.settled();
      const [updates, presence] = await person.page.evaluate(() => [
        window.harness.take(),
        window.harness.takePresence(),
      ]);
      for (const other of this.people) {
        if (other !== person) {
          person.docQueue.get(other)!.push(...updates);
          person.presenceQueue.get(other)!.push(...presence);
        }
      }
    }
  }

  private async pending(): Promise<number> {
    await this.collect();
    let count = 0;
    for (const person of this.people) {
      for (const queue of person.docQueue.values()) {
        count += queue.length;
      }
      for (const queue of person.presenceQueue.values()) {
        count += queue.length;
      }
    }
    return count;
  }

  private async pass(
    from: Person,
    to: Person,
    options: DeliverOptions,
  ): Promise<[number, number]> {
    const what = options.what ?? "both";
    let updates: string[] = [];
    let presence: string[] = [];
    if (what !== "presence") {
      updates = from.docQueue.get(to)!.splice(0);
      if (options.order === "reversed") {
        updates.reverse();
      }
      if (options.twice) {
        updates = [...updates, ...updates];
      }
      if (updates.length > 0) {
        await to.page.evaluate(
          ([batch, how]) => window.harness.receive(batch, how),
          [updates, options.how ?? "batch"] as const,
        );
        await to.settled();
      }
    }
    if (what !== "doc") {
      presence = from.presenceQueue.get(to)!.splice(0);
      if (presence.length > 0) {
        await to.page.evaluate(
          (batch) => window.harness.receivePresence(batch),
          presence,
        );
        await to.settled();
      }
    }
    return [updates.length, presence.length];
  }

  /** `to` receives what `from` did and has not been delivered yet. */
  async deliver(
    from: Person,
    to: Person,
    options: DeliverOptions = {},
  ): Promise<void> {
    await this.collect();
    const [updates, presence] = await this.pass(from, to, options);
    const what = [
      updates > 0 ? `${updates} update${updates > 1 ? "s" : ""}` : "",
      presence > 0 ? "cursor" : "",
    ]
      .filter(Boolean)
      .join(" and ");
    const extra = [
      options.order === "reversed" ? "last first" : "",
      options.twice ? "each twice" : "",
      options.how === "each" ? "one at a time" : "",
    ]
      .filter(Boolean)
      .join(", ");
    this.story.say(
      `   -> ${to.name} receives from ${from.name}: ${what || "nothing"}${extra ? ` (${extra})` : ""}`,
    );
  }

  /** Everyone receives everything, until nobody has anything left to send. */
  async sync(): Promise<void> {
    for (let round = 0; round < 12; round++) {
      if ((await this.pending()) === 0) {
        this.story.say("   -> everyone has received everything");
        return;
      }
      for (const from of this.people) {
        for (const to of this.people) {
          if (from !== to) {
            await this.pass(from, to, {});
          }
        }
      }
    }
    throw new Error("the people never stop sending to one another");
  }

  /**
   * Write down what everyone sees, and return what is wrong in general:
   * something on screen that the editor does not hold, an editor that differs
   * from its Loro document, a browser selection that is not the editor's, a
   * logged error. With `settled` (everyone has received everything): people
   * who see different documents, and a cursor drawn elsewhere than where its
   * owner's caret is.
   */
  async look(label: string, settled = true): Promise<string[]> {
    const problems: string[] = [];
    const seen = new Map<Person, Seen>();
    for (const person of this.people) {
      seen.set(person, await person.see());
    }
    this.story.say(`   ${label}`);
    for (const person of this.people) {
      const view = seen.get(person)!;
      this.story.sees(person.name, view.all);
      if (!same(view.screen, view.remote)) {
        problems.push(
          `${person.name}: the screen shows ${JSON.stringify(view.screen)}, the editor holds ${JSON.stringify(view.remote)}`,
        );
      }
      if (!same(view.loro, view.lines)) {
        problems.push(
          `${person.name}: the editor holds ${JSON.stringify(view.lines)}, its Loro document ${JSON.stringify(view.loro)}`,
        );
      }
      if (!view.focused) {
        problems.push(`${person.name}: the editor has lost the focus`);
      } else if (!same(view.domSelection, view.selection)) {
        problems.push(
          `${person.name}: the browser's selection is ${JSON.stringify(view.domSelection)}, the editor's ${JSON.stringify(view.selection)}`,
        );
      }
      for (const error of person.errors.splice(0)) {
        problems.push(`${person.name}: logged ${error}`);
      }
    }
    if (settled) {
      const first = this.people[0];
      for (const person of this.people.slice(1)) {
        if (!same(seen.get(person)!.lines, seen.get(first)!.lines)) {
          problems.push(
            `${first.name} and ${person.name} see different documents`,
          );
        }
      }
      for (const owner of this.people) {
        const { anchor, head } = seen.get(owner)!.selection;
        for (const viewer of this.people) {
          if (viewer === owner) {
            continue;
          }
          const drawn = seen
            .get(viewer)!
            .cursors.filter((cursor) => cursor.name === owner.name);
          if (drawn.length !== 1) {
            problems.push(
              `${viewer.name} sees ${drawn.length} cursors of ${owner.name}`,
            );
          } else if (drawn[0].pos !== head) {
            problems.push(
              `${viewer.name} sees the cursor of ${owner.name} at ${drawn[0].pos}, their caret is at ${head}`,
            );
          }
          // The selection: drawn from one end to the other, or not at all.
          const wanted =
            anchor === head
              ? []
              : [{ from: Math.min(anchor, head), to: Math.max(anchor, head) }];
          const shown = seen
            .get(viewer)!
            .highlights.filter((highlight) => highlight.name === owner.name)
            .map(({ from, to }) => ({ from, to }));
          if (!same(shown, wanted)) {
            problems.push(
              `${viewer.name} sees the selection of ${owner.name} as ${JSON.stringify(shown)}, it is ${JSON.stringify(wanted)}`,
            );
          }
        }
      }
    }
    for (const problem of problems) {
      this.story.say(`      PROBLEM  ${problem}`);
    }
    return problems;
  }

  /** Everyone receives everything, then `look`. */
  async settle(label = "then"): Promise<string[]> {
    await this.sync();
    return this.look(label);
  }

  /**
   * Everyone receives everything. Then nothing is wrong in general (see
   * `look`), and each person named in `expected` sees these lines, as `read`
   * gives them. A string is a document of one line.
   */
  private async expectEach(
    label: string,
    expected: { [name: string]: string | string[] },
    what: string,
    read: (person: Person) => Promise<string[]>,
  ): Promise<void> {
    const problems = await this.settle(label);
    for (const person of this.people) {
      const wanted = expected[person.name];
      if (wanted !== undefined) {
        expect(
          await read(person),
          `${what} ${person.name} sees, ${label}`,
        ).toEqual(typeof wanted === "string" ? [wanted] : wanted);
      }
    }
    expect(problems, label).toEqual([]);
  }

  /**
   * Everyone receives everything. Then nothing is wrong in general (see
   * `look`), and each person named in `expected` sees these lines, with their
   * own caret or selection in them. A string is a document of one line.
   */
  agree(
    label: string,
    expected: { [name: string]: string | string[] },
  ): Promise<void> {
    return this.expectEach(label, expected, "what", (person) => person.mine());
  }

  /**
   * The same as `agree`, for the cursors of the others: each person named in
   * `expected` sees these lines, with the cursors and selections of the
   * others drawn in them and without their own.
   */
  shows(
    label: string,
    expected: { [name: string]: string | string[] },
  ): Promise<void> {
    return this.expectEach(label, expected, "the cursors", (person) =>
      person.others(),
    );
  }

  /**
   * `to` receives the cursor updates of `from` that are waiting, one at a
   * time. Returns what `to` saw after each of them: the document with the
   * cursors of the others.
   */
  async cursorSteps(from: Person, to: Person): Promise<string[][]> {
    await this.collect();
    const steps: string[][] = [];
    const waiting = from.presenceQueue.get(to)!.splice(0);
    this.story.say(
      `   -> ${to.name} receives from ${from.name}: ${waiting.length} cursor update${waiting.length === 1 ? "" : "s"}, one at a time`,
    );
    for (const update of waiting) {
      await to.page.evaluate(
        (batch) => window.harness.receivePresence(batch),
        [update],
      );
      const seen = await to.others();
      this.story.sees(to.name, seen);
      steps.push(seen);
    }
    return steps;
  }
}

// --- Opening a room ----------------------------------------------------------

export type RoomOptions = {
  /** Default: A and B. */
  names?: string[];
  /**
   * Loro peer ids, in the order of the names. Loro orders what two people
   * insert at one place by them. Default: 11, 12, 13.
   */
  peers?: number[];
  mergeInterval?: number;
  /**
   * The colours of their cursors, in the order of the names. Null: none is
   * sent.
   */
  colors?: (string | null)[];
  /** The cursor plugin before the sync plugin (see `StartOptions`). */
  cursorsFirst?: boolean;
};

async function openRoom(
  browser: Browser,
  contexts: BrowserContext[],
  story: Story,
  doc: DocJson,
  options: RoomOptions,
): Promise<Room> {
  const names = options.names ?? ["A", "B"];
  const peers = options.peers ?? names.map((_, index) => 11 + index);
  const people: Person[] = [];
  let snapshot: string | null = null;
  for (const [index, name] of names.entries()) {
    // Chromium lets a page write the clipboard only with this permission;
    // the other two engines have no such permission to grant.
    const context = await browser.newContext(
      browser.browserType().name() === "chromium"
        ? { permissions: ["clipboard-read", "clipboard-write"] }
        : {},
    );
    contexts.push(context);
    const tab = await context.newPage();
    const person = new Person(name, tab, story);
    await tab.goto("/");
    await tab.waitForFunction(() => window.harness != null);
    snapshot ??= await tab.evaluate(
      (json) => window.harness.makeBase(json),
      doc,
    );
    await tab.evaluate((start) => window.harness.start(start), {
      name,
      peer: String(peers[index]),
      base: snapshot,
      mergeInterval: options.mergeInterval,
      color: options.colors?.[index],
      cursorsFirst: options.cursorsFirst,
    });
    await person.settled();
    people.push(person);
  }
  for (const person of people) {
    for (const other of people) {
      if (other !== person) {
        person.docQueue.set(other, []);
        person.presenceQueue.set(other, []);
      }
    }
  }
  const room = new Room(people, story);
  story.say(
    `   ${names.map((name, index) => `${name} is peer ${peers[index]}`).join(", ")}`,
  );
  // Opening a document must not change it.
  for (const person of people) {
    const written = await person.page.evaluate(() => window.harness.take());
    if (written.length > 0) {
      throw new Error(
        `${person.name}: opening the document wrote ${written.length} updates`,
      );
    }
  }
  return room;
}

type Fixtures = {
  /** Open a document for several people. */
  open: (doc: DocJson, options?: RoomOptions) => Promise<Room>;
};

export const test = base.extend<Fixtures>({
  open: async ({ browser }, use, testInfo) => {
    const story = new Story();
    const contexts: BrowserContext[] = [];
    const rooms: Room[] = [];
    await use(async (doc, options = {}) => {
      const room = await openRoom(browser, contexts, story, doc, options);
      rooms.push(room);
      return room;
    });
    // What a page logged after the last look of the test.
    const late: string[] = [];
    for (const person of rooms.flatMap((room) => room.people)) {
      await person.settled().catch(() => {});
      for (const error of person.errors.splice(0)) {
        late.push(`${person.name}: logged ${error}`);
        story.say(`      PROBLEM  ${person.name}: logged ${error}`);
      }
    }
    await testInfo.attach("transcript", {
      body: story.text(),
      contentType: "text/plain",
    });
    for (const context of contexts) {
      await context.close();
    }
    expect(late, "logged after the last look").toEqual([]);
  },
});

export { expect };

/**
 * The same test twice, with the Loro peer ids of A and B exchanged: Loro
 * orders what two people insert at one place by peer id, so a result can
 * depend on who has the lower one.
 */
/**
 * LORO_BLOCKS=tree: the page keeps blocks in a Loro tree, where a block that
 * goes to another place stays the same block. `byStore` gives what a test
 * expects with each store.
 */
export const TREE = process.env.LORO_BLOCKS === "tree";
export const byStore = <T>(list: T, tree: T): T => (TREE ? tree : list);
export const IN_TEXT = process.env.LORO_INLINE === "text";
/** What a test expects with inline nodes in maps, and in the text. */
export const byInline = <T>(map: T, text: T): T => (IN_TEXT ? text : map);

export const bothOrders = (
  title: string,
  body: (
    open: (doc: DocJson, options?: RoomOptions) => Promise<Room>,
    /** Who has the lower peer id. */
    lower: "A" | "B",
  ) => Promise<void>,
): void => {
  for (const [label, peers] of [
    ["A has the lower peer id", [11, 12]],
    ["B has the lower peer id", [12, 11]],
  ] as const) {
    test(`${title} (${label})`, async ({ open }) => {
      await body(
        (doc, options = {}) => open(doc, { ...options, peers: [...peers] }),
        peers[0] < peers[1] ? "A" : "B",
      );
    });
  }
};
