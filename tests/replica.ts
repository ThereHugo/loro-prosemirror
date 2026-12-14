// Several people on one document, in one process and without a browser: each
// replica is a LoroDoc and an editor state under the real plugins, and the
// test decides who receives what and when.
import {
  isContainer,
  LoroDoc,
  LoroList,
  LoroMap,
  LoroText,
  UndoManager,
} from "loro-crdt";
import { Schema, type Node, type NodeSpec } from "prosemirror-model";
import {
  EditorState,
  TextSelection,
  type Transaction,
} from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { expect, vi } from "vitest";

import {
  createNodeFromLoroObj,
  readKids,
  LoroSyncPlugin,
  loroSyncPluginKey,
  LoroUndoPlugin,
  redo,
  undo,
  updateLoroToPmState,
  type LoroDocType,
  type LoroNode,
} from "../src";

export const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "inline*" },
    heading: {
      group: "block",
      content: "inline*",
      attrs: { level: { default: 1 } },
    },
    callout: {
      group: "block",
      content: "inline*",
      attrs: { tone: { default: "note" } },
    },
    codeBlock: { group: "block", content: "text*", marks: "", code: true },
    bulletList: { group: "block", content: "listItem+" },
    listItem: { content: "paragraph block*" },
    mention: {
      group: "inline",
      inline: true,
      atom: true,
      attrs: { name: { default: "" } },
    },
    text: { group: "inline" },
  },
  marks: {
    bold: {},
    italic: {},
  },
});

/**
 * The schema of a newer version of the app: one more block type, one more
 * inline node, one more mark, and an `id` on paragraphs and headings. Someone
 * on the version above edits the same document without them.
 */
const withId = (name: string): NodeSpec => {
  const spec = schema.spec.nodes.get(name)!;
  return { ...spec, attrs: { ...spec.attrs, id: { default: null } } };
};
export const newer: Schema = new Schema({
  nodes: schema.spec.nodes
    .update("paragraph", withId("paragraph"))
    .update("heading", withId("heading"))
    .addBefore("text", "quote", { group: "block", content: "inline*" })
    .addBefore("text", "tag", {
      group: "inline",
      inline: true,
      atom: true,
      attrs: { name: { default: "" } },
    }),
  marks: schema.spec.marks.addToEnd("underline", {}),
});

export const p = (text: string): Node =>
  schema.node("paragraph", null, text ? [schema.text(text)] : []);

export const item = (text: string): Node =>
  schema.node("listItem", null, [p(text)]);

/** A small seeded generator, so that a failing run can be replayed. */
export const random = (seed: number) => {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, below: (n: number) => Math.floor(next() * n) };
};
export type Random = ReturnType<typeof random>;

/**
 * The document every replica starts from: one empty paragraph, written once.
 * Two replicas that each wrote their own first content would each create the
 * list of children of the root, and one of the two lists would win.
 */
const base = (() => {
  let bytes: Uint8Array | null = null;
  return (): Uint8Array => {
    if (bytes == null) {
      const doc = new LoroDoc() as LoroDocType;
      doc.setPeerId(1n);
      updateLoroToPmState(doc, new Map(), EditorState.create({ schema }));
      bytes = doc.export({ mode: "snapshot" });
    }
    return bytes;
  };
})();

type TestView = {
  state: EditorState;
  isDestroyed: boolean;
  dispatch(transaction: Transaction): void;
};

export type ReplicaOptions = { from?: Uint8Array; schema?: Schema };

export class Replica {
  readonly name: string;
  readonly doc: LoroDocType;
  readonly view: TestView;
  /** Local updates not yet delivered, per receiver. */
  readonly outbox = new Map<Replica, Uint8Array[]>();
  /** How many times an untouched block was checked to have kept its container. */
  kept = 0;
  /**
   * The block being moved. Loro cannot move a container in a list, so it
   * gets a new one; every other block keeps its own, its neighbours too.
   */
  private moving: Node | null = null;
  /** Any block may get a new container: see `dispatchMoving`. */
  private movingAny = false;

  /**
   * `peer` is the Loro peer id. Loro orders what two people insert at one
   * place by it, so a run only replays when it is fixed. Not 1: that is the
   * peer that wrote the first paragraph. Timers must be faked (`vi`).
   * `from` is the document to open, by default one empty paragraph, and
   * `schema` that of this person's version of the app.
   */
  constructor(
    name: string,
    peer: bigint,
    { from = base(), schema: own = schema }: ReplicaOptions = {},
  ) {
    this.name = name;
    this.doc = new LoroDoc() as LoroDocType;
    this.doc.setPeerId(peer);
    this.doc.import(from);
    const sync = LoroSyncPlugin({ doc: this.doc });
    const history = LoroUndoPlugin({
      doc: this.doc,
      // Every change is its own step, whatever the clock says.
      undoManager: new UndoManager(this.doc, { mergeInterval: 0 }),
    });
    const replica = this;
    this.view = {
      state: EditorState.create({ schema: own, plugins: [sync, history] }),
      isDestroyed: false,
      dispatch(tr: Transaction) {
        replica.apply(tr);
      },
    };
    sync.spec.view!(this.view as unknown as EditorView);
    history.spec.view!(this.view as unknown as EditorView);
    // The sync plugin loads the document from a timer.
    vi.runOnlyPendingTimers();
    this.doc.subscribeLocalUpdates((update) => {
      for (const queue of this.outbox.values()) {
        queue.push(update);
      }
    });
  }

  get state(): EditorState {
    return this.view.state;
  }

  /**
   * The Loro container behind each block of the page, in order. A block of a
   * type this editor's schema does not have is not on its page.
   */
  containers(): string[] {
    const list = readKids(this.doc.getMap("doc"), true);
    if (list == null) {
      return [];
    }
    const { nodes } = this.state.schema;
    return (list.toArray() as (LoroMap | LoroText)[])
      .filter(
        (child) =>
          !(child instanceof LoroMap) ||
          nodes[child.get("nodeName") as string] != null,
      )
      .map((child) => (isContainer(child) ? child.id : ""));
  }

  /**
   * What an editor view does with a transaction. Then: a block that a local
   * change did not touch is still backed by the container it had. Equal
   * editors and equal documents do not show this; where someone else's typing
   * lands depends on it.
   */
  private apply(tr: Transaction): void {
    const previous = this.view.state;
    const local =
      tr.docChanged &&
      tr.getMeta(loroSyncPluginKey) == null &&
      tr.getMeta("addToHistory") !== false;
    const had = local ? this.containers() : [];
    this.view.state = previous.applyTransaction(tr).state;
    if (!local) {
      return;
    }
    // A node that was on the page more than once had a container at each
    // place.
    const before = new Map<Node, string[]>();
    previous.doc.forEach((block, _offset, index) => {
      const ids = before.get(block) ?? [];
      ids.push(had[index] ?? "");
      before.set(block, ids);
    });
    const has = this.containers();
    const { doc } = this.view.state;
    doc.forEach((block, _offset, index) => {
      // Nothing to keep for a block that no container backed: one added
      // to complete a page for the schema.
      const was = before.get(block)?.filter((id) => id !== "");
      if (was === undefined || was.length === 0) {
        return;
      }
      // A block can be in the page more than once as the same node, as
      // after a copy-drag: one of its places keeps the container.
      if (has.some((id, i) => was.includes(id) && doc.child(i) === block)) {
        this.kept++;
        return;
      }
      if (!was.includes(has[index])) {
        // Loro cannot move a container: the moved block gets a new one.
        if (block === this.moving || this.movingAny) {
          return;
        }
        throw new Error(
          `${this.name}: block ${index} ("${block.textContent}") was not touched but its container changed`,
        );
      }
      this.kept++;
    });
  }

  dispatch(tr: Transaction): void {
    this.view.dispatch(tr);
  }

  get text(): string {
    return this.state.doc.textBetween(0, this.state.doc.content.size, "\n");
  }

  /** Every position a caret can take inside a block. */
  carets(): number[] {
    const out: number[] = [];
    this.state.doc.descendants((node, pos) => {
      if (!node.isTextblock) {
        return true;
      }
      let offset = 0;
      out.push(pos + 1);
      node.forEach((child) => {
        if (child.isText) {
          const text = child.text ?? "";
          for (let i = 1; i <= text.length; i++) {
            // Not inside a surrogate pair.
            const code = text.charCodeAt(i);
            if (!(code >= 0xdc00 && code <= 0xdfff)) {
              out.push(pos + 1 + offset + i);
            }
          }
        } else {
          out.push(pos + 1 + offset + child.nodeSize);
        }
        offset += child.nodeSize;
      });
      return false;
    });
    return out;
  }

  caretAt(pos: number): void {
    this.dispatch(
      this.state.tr.setSelection(TextSelection.create(this.state.doc, pos)),
    );
  }

  type(text: string): void {
    this.dispatch(this.state.tr.insertText(text));
  }

  /** Replace the whole page. */
  fill(...blocks: Node[]): void {
    this.dispatch(
      this.state.tr.replaceWith(0, this.state.doc.content.size, blocks),
    );
  }

  /**
   * Move a top-level block, as the same node, to index `to` of the page
   * without it. `how` is the way the transaction says it: a step that
   * deletes it then one that inserts it, the other way round, or one step
   * that writes again the whole stretch between the two places.
   */
  move(
    from: number,
    to: number,
    how: "delete first" | "insert first" | "one step" = "delete first",
  ): void {
    const { doc } = this.state;
    const block = doc.child(from);
    const at = (index: number, page: Node = doc): number => {
      let pos = 0;
      for (let i = 0; i < index; i++) {
        pos += page.child(i).nodeSize;
      }
      return pos;
    };
    const tr = this.state.tr;
    const start = at(from);
    if (how === "delete first") {
      tr.delete(start, start + block.nodeSize);
      tr.insert(at(to, tr.doc), block);
    } else if (how === "insert first") {
      const target = to > from ? at(to + 1) : at(to);
      tr.insert(target, block);
      const shifted = to > from ? start : start + block.nodeSize;
      tr.delete(shifted, shifted + block.nodeSize);
    } else {
      const low = Math.min(from, to);
      const high = Math.max(from, to);
      const stretch: Node[] = [];
      for (let i = low; i <= high; i++) {
        stretch.push(doc.child(i));
      }
      const order = stretch.filter((node) => node !== block);
      order.splice(to - low, 0, block);
      tr.replaceWith(at(low), at(high + 1), order);
    }
    this.dispatchMoving(block, tr);
  }

  /** Dispatch a transaction that, with what else it does, moves `block`. */
  dispatchMoving(block: Node, tr: Transaction): void {
    this.moving = block;
    try {
      this.dispatch(tr);
    } finally {
      this.moving = null;
    }
  }

  /**
   * Dispatch a transaction that moves a block past others. In a list either
   * the block or those it passes get new containers, and which is not
   * checked.
   */
  dispatchMovingAny(tr: Transaction): void {
    this.movingAny = true;
    try {
      this.dispatch(tr);
    } finally {
      this.movingAny = false;
    }
  }

  /** Whether there was something to undo. */
  undo(): boolean {
    // No timer is run: the command has finished when it returns.
    return undo(this.state, (tr) => this.dispatch(tr));
  }

  redo(): boolean {
    return redo(this.state, (tr) => this.dispatch(tr));
  }

  /** Deliver up to `count` waiting updates from another replica. */
  receive(from: Replica, count: number): void {
    const queue = from.outbox.get(this) ?? [];
    const batch = queue.splice(0, count);
    if (batch.length > 0) {
      this.doc.importBatch(batch);
      // loro-prosemirror 0.4.4 puts the selection back from a timer. Run it,
      // so that the same tests can be run against it.
      vi.runAllTimers();
    }
  }

  /** The editor shows exactly what its Loro document describes. */
  check(where: string): void {
    this.state.doc.check();
    const fresh = createNodeFromLoroObj(
      this.state.schema,
      this.doc.getMap("doc") as LoroNode,
      new Map(),
    );
    expect(
      fresh?.toJSON(),
      `${this.name} ${where}: editor differs from its Loro document`,
    ).toEqual(this.state.doc.toJSON());
  }

  /** The children of each block in Loro: the text of a LoroText, "@" for a node. */
  inside(): string[][] {
    const list = readKids(this.doc.getMap("doc"), true)!;
    return (list.toArray() as unknown[]).map((block) => {
      const children =
        block instanceof LoroMap ? block.get("children") : undefined;
      return children instanceof LoroList
        ? children
            .toArray()
            .map((child) =>
              child instanceof LoroText ? child.toString() : "@",
            )
        : [];
    });
  }

  /** How many LoroTexts and nodes back each block. */
  texts(): number[] {
    return this.inside().map((children) => children.length);
  }
}

/** Peer ids for one run: fixed by the seed, in an order that changes with it. */
export const team = (names: string[], seed: number): Replica[] =>
  names.map(
    (name, i) =>
      new Replica(
        name,
        BigInt(seed) * 8n + BigInt(2 + ((i + seed) % names.length)),
      ),
  );

export const connect = (replicas: Replica[]): void => {
  for (const a of replicas) {
    for (const b of replicas) {
      if (a !== b) {
        a.outbox.set(b, []);
      }
    }
  }
};

export const settle = (replicas: Replica[]): void => {
  for (let round = 0; round < 4; round++) {
    for (const to of replicas) {
      for (const from of replicas) {
        if (to !== from) {
          to.receive(from, 1e9);
        }
      }
    }
  }
};

/** Two connected people. */
export const pair = (
  aPeer = 11n,
  bPeer = 12n,
  options: { a?: ReplicaOptions; b?: ReplicaOptions } = {},
): [Replica, Replica] => {
  const a = new Replica("a", aPeer, options.a);
  const b = new Replica("b", bPeer, options.b);
  connect([a, b]);
  return [a, b];
};
