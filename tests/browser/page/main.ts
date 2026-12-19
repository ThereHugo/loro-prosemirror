// One person's editor: a real ProseMirror view under the library's plugins,
// with the keys a rich-text editor usually binds. The test opens this page
// once per person and carries the updates between the pages itself.
import { LoroDoc, UndoManager } from "loro-crdt";
import { baseKeymap, toggleMark } from "prosemirror-commands";
import { keymap } from "prosemirror-keymap";
import { Fragment, type Mark, Node, Schema } from "prosemirror-model";
import {
  liftListItem,
  sinkListItem,
  splitListItem,
  wrapInList,
} from "prosemirror-schema-list";
import {
  type Command,
  EditorState,
  NodeSelection,
  type Plugin,
  TextSelection,
} from "prosemirror-state";
import {
  type Decoration,
  type DecorationSet,
  EditorView,
} from "prosemirror-view";

import {
  canUndo,
  createNodeFromLoroObj,
  CursorEphemeralStore,
  type CursorUser,
  type LoroDocType,
  LoroEphemeralCursorPlugin,
  type LoroNode,
  LoroSyncPlugin,
  LoroUndoPlugin,
  redo,
  setBlockStore,
  setInlineStore,
  undo,
  updateLoroToPmState,
} from "../../../src";
import type { DocJson, Harness, Seen, StartOptions } from "./harness";

declare const __LORO_BLOCKS__: string;
declare const __LORO_INLINE__: string;
if (__LORO_BLOCKS__ === "tree") setBlockStore("tree");
if (__LORO_INLINE__ === "text") setInlineStore("text");

/** A view block as a line: `@view(page:view)`. */
const viewText = (node: Node): string =>
  `@view(${String(node.attrs.page)}:${String(node.attrs.view)})`;

/** The views a view block shows in turn. */
const VIEWS = ["table", "board", "list"];

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: {
      group: "block",
      content: "inline*",
      parseDOM: [{ tag: "p" }],
      toDOM: () => ["p", 0],
    },
    bulletList: {
      group: "block",
      content: "listItem+",
      parseDOM: [{ tag: "ul" }],
      toDOM: () => ["ul", 0],
    },
    listItem: {
      content: "paragraph block*",
      defining: true,
      parseDOM: [{ tag: "li" }],
      toDOM: () => ["li", 0],
    },
    // An inline node that holds nothing, as a mention is: `@` and a name.
    mention: {
      group: "inline",
      inline: true,
      atom: true,
      attrs: { name: { default: "" } },
      parseDOM: [
        {
          tag: "span.mention",
          getAttrs: (dom) => ({ name: dom.dataset.name ?? "" }),
        },
      ],
      toDOM: (node) => [
        "span",
        {
          class: "mention",
          "data-name": node.attrs.name as string,
          contenteditable: "false",
        },
        `@${node.attrs.name as string}`,
      ],
    },
    // A block that holds nothing and shows a view of a database, as an app
    // puts one among a page's blocks: it stores the database's page and the
    // view, and is drawn by the app, here as its two attributes.
    databaseView: {
      group: "block",
      atom: true,
      selectable: true,
      attrs: {
        notebook: { default: null },
        page: { default: null },
        view: { default: null },
      },
      parseDOM: [
        {
          tag: "div.view-block",
          getAttrs: (dom) => ({
            notebook: dom.dataset.notebook ?? null,
            page: dom.dataset.page ?? null,
            view: dom.dataset.view ?? null,
          }),
        },
      ],
      toDOM: (node) => [
        "div",
        {
          class: "view-block",
          "data-notebook": node.attrs.notebook as string,
          "data-page": node.attrs.page as string,
          "data-view": node.attrs.view as string,
          contenteditable: "false",
        },
        viewText(node),
      ],
    },
    text: { group: "inline" },
  },
  marks: {
    bold: {
      parseDOM: [{ tag: "strong" }, { tag: "b" }],
      toDOM: () => ["strong", 0],
    },
    italic: {
      parseDOM: [{ tag: "em" }, { tag: "i" }],
      toDOM: () => ["em", 0],
    },
    // Not inclusive: what is typed at its end is not part of it.
    link: {
      attrs: { href: {} },
      inclusive: false,
      parseDOM: [
        {
          tag: "a[href]",
          getAttrs: (dom) => ({ href: dom.getAttribute("href") }),
        },
      ],
      toDOM: (mark) => ["a", { href: mark.attrs.href as string }, 0],
    },
  },
});

/**
 * Moves the block the caret is in one place up (-1) or down (1) among its
 * siblings, as the move key of an editor does: the same node is put back, so
 * that the binding can tell a move. In the first paragraph of an item, the
 * item moves.
 */
const moveBlock =
  (direction: -1 | 1): Command =>
  (state, dispatch) => {
    const { $from, anchor, head } = state.selection;
    let depth = $from.depth;
    if (
      depth > 1 &&
      $from.node(depth - 1).type === schema.nodes.listItem &&
      $from.index(depth - 1) === 0
    ) {
      depth--;
    }
    if (depth < 1) {
      return false;
    }
    const parent = $from.node(depth - 1);
    const index = $from.index(depth - 1);
    const other = parent.maybeChild(index + direction);
    if (other == null) {
      return false;
    }
    if (dispatch) {
      const block = parent.child(index);
      const start = $from.before(depth);
      const to =
        direction === 1 ? start + other.nodeSize : start - other.nodeSize;
      const tr = state.tr.delete(start, start + block.nodeSize);
      tr.insert(to, block);
      const shift = to - start;
      tr.setSelection(
        TextSelection.create(tr.doc, anchor + shift, head + shift),
      );
      dispatch(tr);
    }
    return true;
  };

/**
 * A drag of a block by the mouse, as an editor's handle does it, with Alt
 * held over the text: the block pressed (by the rule of `moveBlock`) goes
 * before or after the block it is let go over, by the half of it, among
 * the target's siblings when their parent takes it. The same node is put
 * back, so that the binding can tell a move.
 */
const blockOf = (pos: number): { start: number; depth: number } | null => {
  const $pos = view.state.doc.resolve(pos);
  let depth = $pos.depth;
  if (
    depth > 1 &&
    $pos.node(depth - 1).type === schema.nodes.listItem &&
    $pos.index(depth - 1) === 0
  ) {
    depth--;
  }
  return depth < 1 ? null : { start: $pos.before(depth), depth };
};
function dragBlocks(root: HTMLElement): void {
  let from: number | null = null;
  // Heard first, and kept from the editor: its own press would select.
  root.addEventListener(
    "mousedown",
    (event) => {
      if (!event.altKey) {
        return;
      }
      event.stopPropagation();
      const found = view.posAtCoords({
        left: event.clientX,
        top: event.clientY,
      });
      from = found ? (blockOf(found.pos)?.start ?? null) : null;
      event.preventDefault();
    },
    { capture: true },
  );
  root.addEventListener("mouseup", (event) => {
    const start = from;
    from = null;
    if (start == null || !event.altKey) {
      return;
    }
    const found = view.posAtCoords({ left: event.clientX, top: event.clientY });
    const target = found ? blockOf(found.pos) : null;
    const block = view.state.doc.nodeAt(start);
    if (!target || !block || target.start === start) {
      return;
    }
    const node = view.state.doc.nodeAt(target.start)!;
    const box = (
      view.nodeDOM(target.start) as HTMLElement
    ).getBoundingClientRect();
    const to =
      event.clientY < box.top + box.height / 2
        ? target.start
        : target.start + node.nodeSize;
    const $to = view.state.doc.resolve(to);
    if (
      (to > start && to < start + block.nodeSize) ||
      !$to.parent.canReplace($to.index(), $to.index(), Fragment.from(block))
    ) {
      return;
    }
    const tr = view.state.tr.delete(start, start + block.nodeSize);
    const at = tr.mapping.map(to);
    tr.insert(at, block);
    tr.setSelection(TextSelection.near(tr.doc.resolve(at + 1)));
    view.dispatch(tr);
    event.preventDefault();
  });
}

/**
 * A view block of this person's database (`db` and their name), after the
 * top-level block the caret is in, as an app's menu inserts one; the caret
 * stays where it is.
 */
const insertView: Command = (state, dispatch) => {
  const { $from } = state.selection;
  if ($from.depth < 1) {
    return false;
  }
  if (dispatch) {
    const block = schema.nodes.databaseView.create({
      notebook: "nb",
      page: `db${mentionName}`,
      view: VIEWS[0],
    });
    dispatch(state.tr.insert($from.after(1), block).scrollIntoView());
  }
  return true;
};

/** The selected view block shows the view `pick` gives for the one it shows, as its view bar does. */
const showView =
  (pick: (now: string) => string): Command =>
  (state, dispatch) => {
    const { selection } = state;
    if (
      !(selection instanceof NodeSelection) ||
      selection.node.type !== schema.nodes.databaseView
    ) {
      return false;
    }
    if (dispatch) {
      const next = pick(selection.node.attrs.view as string);
      dispatch(state.tr.setNodeAttribute(selection.from, "view", next));
    }
    return true;
  };

/** The next view. */
const nextView = showView(
  (now) => VIEWS[(VIEWS.indexOf(now) + 1) % VIEWS.length],
);
/** This person's own view (`v` and their name): one write, as the other's. */
const ownView = showView(() => `v${mentionName}`);

const keys = keymap({
  "Mod-z": undo,
  "Mod-y": redo,
  "Mod-Shift-z": redo,
  "Mod-b": toggleMark(schema.marks.bold),
  "Mod-i": toggleMark(schema.marks.italic),
  "Mod-k": toggleMark(schema.marks.link, { href: "https://example.com/" }),
  // A mention of this person, at the caret or over the selection, with the
  // marks there, as an editor's picker inserts one.
  "Mod-e": (state, dispatch) => {
    dispatch?.(
      state.tr
        .replaceSelectionWith(
          schema.nodes.mention.create({ name: mentionName }),
          true,
        )
        .scrollIntoView(),
    );
    return true;
  },
  "Mod-g": insertView,
  "Mod-j": nextView,
  "Mod-Shift-j": ownView,
  Enter: splitListItem(schema.nodes.listItem),
  Tab: sinkListItem(schema.nodes.listItem),
  "Shift-Tab": liftListItem(schema.nodes.listItem),
  "Mod-Shift-8": wrapInList(schema.nodes.bulletList),
  "Alt-ArrowUp": moveBlock(-1),
  "Alt-ArrowDown": moveBlock(1),
});

const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
};
const fromBase64 = (text: string): Uint8Array =>
  Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

// --- What a document looks like, as lines of text ---------------------------

type Marker = { pos: number; text: string; order: number };

const TAGS: [string, string][] = [
  ["bold", "b"],
  ["italic", "i"],
  ["link", "a"],
];
const tagOf = (names: Iterable<string>): string => {
  const set = new Set(names);
  return TAGS.filter(([name]) => set.has(name))
    .map(([, letter]) => letter)
    .join("");
};
const MARK_OF_ELEMENT: { [tagName: string]: string } = {
  STRONG: "bold",
  EM: "italic",
  A: "link",
};
/** The name a drawn cursor carries. */
const labelOf = (cursor: Element): string =>
  cursor.querySelector("div")?.textContent ?? "?";
const wrap = (tag: string, text: string): string =>
  text === "" ? "" : tag ? `<${tag}:${text}>` : text;

function render(doc: Node, markers: Marker[] = []): string[] {
  const lines: string[] = [];
  const used = new Set<Marker>();
  const at = (pos: number): string =>
    markers
      .filter((marker) => marker.pos === pos)
      .sort((a, b) => a.order - b.order)
      .map((marker) => {
        used.add(marker);
        return marker.text;
      })
      .join("");
  const inline = (block: Node, start: number): string => {
    let out = at(start);
    let pos = start;
    block.forEach((child) => {
      if (child.isText) {
        const text = child.text ?? "";
        const tag = tagOf(child.marks.map((mark: Mark) => mark.type.name));
        let piece = "";
        for (let i = 0; i < text.length; i++) {
          piece += text[i];
          const here = at(pos + i + 1);
          if (here !== "" || i === text.length - 1) {
            out += wrap(tag, piece) + here;
            piece = "";
          }
        }
      } else {
        const tag = tagOf(child.marks.map((mark: Mark) => mark.type.name));
        out +=
          wrap(tag, `@${(child.attrs.name as string) ?? child.type.name}`) +
          at(pos + child.nodeSize);
      }
      pos += child.nodeSize;
    });
    return out;
  };
  const walk = (
    parent: Node,
    start: number,
    indent: string,
    bullet: string,
  ) => {
    let pos = start;
    let previous: Node | null = null;
    parent.forEach((child, _offset, index) => {
      const prefix = indent + (index === 0 ? bullet : bullet ? "  " : "");
      if (child.isTextblock) {
        lines.push(prefix + inline(child, pos + 1));
      } else if (child.type.name === "bulletList") {
        if (previous?.type.name === "bulletList") {
          // Two lists that follow one another, not one list.
          lines.push(prefix + "~");
        }
        let itemPos = pos + 1;
        child.forEach((item) => {
          walk(item, itemPos + 1, indent + (bullet ? "  " : ""), "- ");
          itemPos += item.nodeSize;
        });
      } else if (child.type === schema.nodes.databaseView) {
        lines.push(prefix + viewText(child));
      } else {
        lines.push(prefix + `@${child.type.name}`);
      }
      previous = child;
      pos += child.nodeSize;
    });
  };
  walk(doc, 0, "", "");
  for (const marker of markers) {
    if (!used.has(marker)) {
      lines.push(`(not in a textblock, at ${marker.pos}) ${marker.text}`);
    }
  }
  return lines;
}

/** The same lines, read from what the browser shows. */
function renderDom(root: HTMLElement, nameOf: (peer: string) => string) {
  const lines: string[] = [];
  type Segment = { text: string; tag: string } | { marker: string };
  const inline = (block: Element): string => {
    const segments: Segment[] = [];
    let selected: string | null = null;
    const select = (peer: string | null) => {
      if (peer === selected) {
        return;
      }
      if (selected != null) {
        segments.push({ marker: "]}" });
      }
      if (peer != null) {
        segments.push({ marker: `{${nameOf(peer)}[` });
      }
      selected = peer;
    };
    const visit = (node: ChildNode, marks: string[], peer: string | null) => {
      if (node.nodeType === 3) {
        if (node.nodeValue) {
          select(peer);
          segments.push({ text: node.nodeValue, tag: tagOf(marks) });
        }
        return;
      }
      if (!(node instanceof HTMLElement)) {
        return;
      }
      if (node.classList.contains("ProseMirror-loro-cursor")) {
        select(null);
        segments.push({ marker: `{${labelOf(node)}}` });
        return;
      }
      if (
        node.tagName === "BR" ||
        node.classList.contains("ProseMirror-separator")
      ) {
        return;
      }
      if (node.classList.contains("mention")) {
        // Someone's selection over it styles the node itself.
        select(
          node.classList.contains("loro-selection")
            ? (node.dataset.peer ?? "?")
            : peer,
        );
        // Its own run: `@A` beside the text `x` reads `x@A`, as `render` has it.
        segments.push({ marker: "" });
        segments.push({ text: node.textContent ?? "", tag: tagOf(marks) });
        segments.push({ marker: "" });
        return;
      }
      const own = MARK_OF_ELEMENT[node.tagName];
      const inside = node.classList.contains("loro-selection")
        ? (node.dataset.peer ?? "?")
        : peer;
      node.childNodes.forEach((child) =>
        visit(child, own ? [...marks, own] : marks, inside),
      );
    };
    block.childNodes.forEach((child) => visit(child, [], null));
    select(null);
    let out = "";
    let run: { text: string; tag: string } | null = null;
    for (const segment of segments) {
      if ("marker" in segment) {
        if (run) {
          out += wrap(run.tag, run.text);
          run = null;
        }
        out += segment.marker;
      } else if (run && run.tag === segment.tag) {
        run.text += segment.text;
      } else {
        if (run) {
          out += wrap(run.tag, run.text);
        }
        run = { ...segment };
      }
    }
    return run ? out + wrap(run.tag, run.text) : out;
  };
  const walk = (parent: Element, indent: string, bullet: string) => {
    let index = 0;
    let previous = "";
    for (const child of Array.from(parent.children)) {
      const prefix = indent + (index === 0 ? bullet : bullet ? "  " : "");
      if (child.classList.contains("ProseMirror-loro-cursor")) {
        lines.push(`(not in a textblock) {${labelOf(child)}}`);
        continue;
      }
      if (child.tagName === "P") {
        lines.push(prefix + inline(child));
      } else if (child.classList.contains("view-block")) {
        lines.push(prefix + (child.textContent ?? ""));
      } else if (child.tagName === "UL") {
        if (previous === "UL") {
          lines.push(prefix + "~");
        }
        for (const item of Array.from(child.children)) {
          if (item.tagName === "LI") {
            walk(item, indent + (bullet ? "  " : ""), "- ");
          } else if (item.classList.contains("ProseMirror-loro-cursor")) {
            lines.push(`(not in a textblock) {${labelOf(item)}}`);
          } else {
            lines.push(`(in a list) <${item.tagName.toLowerCase()}>`);
          }
        }
      } else {
        lines.push(prefix + `<${child.tagName.toLowerCase()}>`);
      }
      previous = child.tagName;
      index++;
    }
  };
  walk(root, "", "");
  return lines;
}

// --- The editor --------------------------------------------------------------

let doc: LoroDocType;
let view: EditorView;
/** The name a mention inserted here carries: this person's. */
let mentionName = "";
let store: CursorEphemeralStore;
let cursors: Plugin<DecorationSet>;
const outbox: Uint8Array[] = [];
const presenceOutbox: Uint8Array[] = [];

const nameOf = (peer: string): string =>
  store.getAll()[peer as `${number}`]?.user?.name ?? peer;

function makeBase(json: DocJson): string {
  const base = new LoroDoc() as LoroDocType;
  base.setPeerId(1n);
  updateLoroToPmState(
    base,
    new Map(),
    EditorState.create({
      schema,
      doc: Node.fromJSON(schema, json),
      // The plugin configures how marks grow before anything is written.
      plugins: [LoroSyncPlugin({ doc: base })],
    }),
  );
  return toBase64(base.export({ mode: "snapshot" }));
}

function start(options: StartOptions): void {
  mentionName = options.name;
  doc = new LoroDoc() as LoroDocType;
  doc.setPeerId(BigInt(options.peer));
  doc.import(fromBase64(options.base));
  // Long enough that no cursor expires during a test.
  store = new CursorEphemeralStore(doc.peerIdStr, 600_000);
  cursors = LoroEphemeralCursorPlugin(store, {
    user:
      options.color === null
        ? ({ name: options.name } as CursorUser)
        : { name: options.name, color: options.color ?? "#c2410c" },
  });
  const plugins = [
    ...(options.cursorsFirst ? [cursors] : []),
    LoroSyncPlugin({ doc }),
    LoroUndoPlugin({
      doc,
      undoManager:
        options.mergeInterval == null
          ? undefined
          : new UndoManager(doc, { mergeInterval: options.mergeInterval }),
    }),
    ...(options.cursorsFirst ? [] : [cursors]),
    keys,
    keymap(baseKeymap),
  ];
  doc.subscribeLocalUpdates((update) => {
    outbox.push(update);
  });
  store.subscribeLocalUpdates((update) => {
    presenceOutbox.push(update);
  });
  view = new EditorView(document.querySelector("#editor"), {
    state: EditorState.create({ schema, plugins }),
  });
  dragBlocks(view.dom);
  view.focus();
}

// --- An input method, as a browser drives one -------------------------------

/** The text being composed: a live range, which follows edits around it. */
let composition: { range: Range; text: string } | null = null;

function compose(text: string, commit: boolean): void {
  const target = view.dom;
  const live =
    composition != null &&
    composition.range.startContainer.isConnected &&
    composition.range.toString() === composition.text;
  if (!live) {
    // A new composition, at the caret.
    composition = null;
    target.dispatchEvent(
      new CompositionEvent("compositionstart", { data: "", bubbles: true }),
    );
    const selection = document.getSelection()!;
    let node = selection.focusNode!;
    let offset = selection.focusOffset;
    if (!(node instanceof Text)) {
      // In an empty block, or between two elements: a text node of its own.
      const made = document.createTextNode("");
      node.insertBefore(made, node.childNodes[offset] ?? null);
      node = made;
      offset = 0;
    }
    const range = document.createRange();
    range.setStart(node, offset);
    range.setEnd(node, offset);
    composition = { range, text: "" };
  }
  const { range } = composition!;
  const node = range.startContainer as Text;
  const offset = range.startOffset;
  node.replaceData(offset, composition!.text.length, text);
  range.setStart(node, offset);
  range.setEnd(node, offset + text.length);
  composition!.text = text;
  const selection = document.getSelection()!;
  selection.collapse(node, offset + text.length);
  target.dispatchEvent(
    new CompositionEvent("compositionupdate", { data: text, bubbles: true }),
  );
  target.dispatchEvent(
    new InputEvent("input", {
      data: text,
      inputType: commit ? "insertFromComposition" : "insertCompositionText",
      isComposing: !commit,
      bubbles: true,
    }),
  );
  if (commit) {
    composition = null;
    target.dispatchEvent(
      new CompositionEvent("compositionend", { data: text, bubbles: true }),
    );
  }
}

function see(): Seen {
  const state = view.state;
  const { anchor, head, from, to, empty } = state.selection;
  const own: Marker[] = empty
    ? [{ pos: head, text: "|", order: 2 }]
    : [
        { pos: from, text: "[", order: 4 },
        { pos: to, text: "]", order: 0 },
      ];
  const others: Marker[] = [];
  const seenCursors: { name: string; pos: number }[] = [];
  const highlights: { name: string; from: number; to: number }[] = [];
  for (const found of cursors.getState(state)?.find() ?? []) {
    const decoration = found as Decoration & {
      type: { toDOM?: HTMLElement; attrs?: { [key: string]: string } };
    };
    const widget = decoration.type.toDOM;
    if (widget) {
      const name = labelOf(widget);
      seenCursors.push({ name, pos: decoration.from });
      others.push({ pos: decoration.from, text: `{${name}}`, order: 2 });
    } else {
      // A selection is drawn in each textblock it covers.
      const name = nameOf(decoration.type.attrs?.["data-peer"] ?? "?");
      highlights.push({ name, from: decoration.from, to: decoration.to });
      state.doc.nodesBetween(decoration.from, decoration.to, (node, pos) => {
        if (!node.isTextblock) {
          return true;
        }
        const start = Math.max(decoration.from, pos + 1);
        const end = Math.min(decoration.to, pos + 1 + node.content.size);
        if (start < end) {
          others.push({ pos: start, text: `{${name}[`, order: 3 });
          others.push({ pos: end, text: "]}", order: 1 });
        }
        return false;
      });
    }
  }
  let domSelection: Seen["domSelection"] = null;
  const selection = document.getSelection();
  if (
    selection?.anchorNode &&
    selection.focusNode &&
    view.dom.contains(selection.anchorNode)
  ) {
    try {
      domSelection = {
        anchor: view.posAtDOM(selection.anchorNode, selection.anchorOffset),
        head: view.posAtDOM(selection.focusNode, selection.focusOffset),
      };
    } catch {
      domSelection = null;
    }
  }
  let loro: string[];
  try {
    loro = render(
      createNodeFromLoroObj(schema, doc.getMap("doc") as LoroNode, new Map()),
    );
  } catch (error) {
    loro = [`(cannot be built: ${String(error)})`];
  }
  return {
    lines: render(state.doc),
    mine: render(state.doc, own),
    all: render(state.doc, [...own, ...others]),
    remote: render(state.doc, others),
    screen: renderDom(view.dom, nameOf),
    loro,
    selection: { anchor, head },
    domSelection,
    focused: view.hasFocus() && document.hasFocus(),
    cursors: seenCursors,
    highlights,
    canUndo: canUndo(state),
  };
}

function textblocks(): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  view.state.doc.descendants((node, pos) => {
    if (!node.isTextblock) {
      return true;
    }
    out.push({ start: pos + 1, end: pos + 1 + node.content.size });
    return false;
  });
  return out;
}

function find(snippet: string): number[] {
  const hits: number[] = [];
  for (const { start, end } of textblocks()) {
    const text = view.state.doc.textBetween(start, end, undefined, "\ufffc");
    for (
      let i = text.indexOf(snippet);
      i >= 0;
      i = text.indexOf(snippet, i + 1)
    ) {
      hits.push(start + i);
    }
  }
  return hits;
}

const harness: Harness = {
  makeBase,
  start,
  take: () => outbox.splice(0).map(toBase64),
  receive: (updates, how) => {
    const bytes = updates.map(fromBase64);
    if (how === "batch") {
      doc.importBatch(bytes);
    } else {
      for (const update of bytes) {
        doc.import(update);
      }
    }
  },
  takePresence: () => presenceOutbox.splice(0).map(toBase64),
  receivePresence: (updates) => {
    for (const update of updates) {
      store.apply(fromBase64(update));
    }
  },
  see,
  find,
  textblocks,
  coords: (pos) => {
    const rect = view.coordsAtPos(pos);
    return { x: rect.left, top: rect.top, bottom: rect.bottom };
  },
  paste: (data) => {
    const transfer = new DataTransfer();
    for (const [type, value] of Object.entries(data)) {
      transfer.setData(type, value);
    }
    view.dom.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: transfer,
        bubbles: true,
        cancelable: true,
      }),
    );
  },
  compose,
  settle: () =>
    new Promise((resolve) => {
      setTimeout(() => {
        requestAnimationFrame(() => setTimeout(resolve, 0));
      }, 0);
    }),
};

declare global {
  interface Window {
    harness: Harness;
  }
}
window.harness = harness;
