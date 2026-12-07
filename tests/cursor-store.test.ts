// The cursor plugin and loro-crdt's ephemeral store, with the real clock.
//
// The store orders the states of a peer by the millisecond they were set in,
// and of two set in the same one a receiver keeps the first. These tests run
// the real plugins and the real store against a stand-in for the editor view,
// as `replica.ts` does: what matters here is when a state is set, and a
// browser test cannot choose the millisecond.
import { LoroDoc, type PeerID } from "loro-crdt";
import { Schema } from "prosemirror-model";
import {
  EditorState,
  TextSelection,
  type Transaction,
} from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { describe, expect, test } from "vitest";

import {
  CursorEphemeralStore,
  LoroEphemeralCursorPlugin,
  LoroSyncPlugin,
  type LoroDocType,
} from "../src";

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "inline*" },
    text: { group: "inline" },
  },
});

const TEXT = "one quick brown fox";
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Returns at the start of a millisecond, so that what follows fits in it. */
function startOfMillisecond() {
  const now = Date.now();
  while (Date.now() === now) {
    // Spin.
  }
}

type PluginView = {
  update?: (view: EditorView, prev: EditorState) => void;
  destroy?: () => void;
};

async function editor() {
  const doc = new LoroDoc() as LoroDocType;
  doc.setPeerId(7n);
  const store = new CursorEphemeralStore(doc.peerIdStr, 60_000);
  const sent: Uint8Array[] = [];
  store.subscribeLocalUpdates((update) => sent.push(update));
  const sync = LoroSyncPlugin({ doc });
  const cursor = LoroEphemeralCursorPlugin(store, {
    user: { name: "A", color: "red" },
  });
  let focused = true;
  const dom = new EventTarget();
  let pluginViews: PluginView[] = [];
  const view = {
    state: EditorState.create({
      schema,
      doc: schema.node("doc", null, [
        schema.node("paragraph", null, [schema.text(TEXT)]),
      ]),
      plugins: [sync, cursor],
    }),
    isDestroyed: false,
    dom,
    hasFocus: () => focused,
    dispatch(tr: Transaction) {
      const prev = view.state;
      view.state = view.state.apply(tr);
      for (const pluginView of pluginViews) {
        pluginView.update?.(view as unknown as EditorView, prev);
      }
    },
  };
  pluginViews = [
    sync.spec.view!(view as unknown as EditorView),
    cursor.spec.view!(view as unknown as EditorView),
  ];
  // The sync plugin reads the Loro document from a timer. It is empty: the
  // text is written through the editor.
  await wait(20);
  view.dispatch(view.state.tr.insertText(TEXT, 1));
  await wait(5);
  expect(view.state.doc.textContent).toBe(TEXT);

  return {
    doc,
    sent,
    caretAt: (pos: number) =>
      view.dispatch(
        view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)),
      ),
    blur: () => {
      focused = false;
      dom.dispatchEvent(new Event("focusout"));
    },
    destroy: () => {
      view.isDestroyed = true;
      for (const pluginView of pluginViews) {
        pluginView.destroy?.();
      }
    },
    /** Where someone who received every update sees this editor's caret. */
    seenByOthers: (): number | null => {
      const other = new CursorEphemeralStore("8" as PeerID, 60_000);
      for (const update of sent) {
        other.apply(update);
      }
      const state = other.getAll()[doc.peerIdStr];
      if (!state?.anchor) {
        return null;
      }
      const found = doc.getCursorPos(state.anchor);
      // The paragraph starts at position 1.
      return found ? found.offset + 1 : null;
    },
  };
}

// A selection that changes twice with no pause is what an undo does, and it
// does not always fall within one millisecond: each case runs several times.
const TIMES = 20;

describe("cursor states set with no pause between them", () => {
  test("two caret moves: others end with the second", async () => {
    for (let i = 0; i < TIMES; i++) {
      const a = await editor();
      a.caretAt(4);
      await wait(5);
      startOfMillisecond();
      a.caretAt(10);
      a.caretAt(15);
      await wait(5);
      expect(a.seenByOthers()).toBe(15);
    }
  });

  test("a caret move, then the caret back where it was: others end there", async () => {
    for (let i = 0; i < TIMES; i++) {
      const a = await editor();
      a.caretAt(4);
      await wait(5);
      startOfMillisecond();
      a.caretAt(10);
      a.caretAt(15);
      a.caretAt(10);
      await wait(5);
      expect(a.seenByOthers()).toBe(10);
    }
  });

  test("a caret move, then the editor loses focus: others see no cursor", async () => {
    for (let i = 0; i < TIMES; i++) {
      const a = await editor();
      a.caretAt(4);
      await wait(5);
      startOfMillisecond();
      a.caretAt(10);
      a.blur();
      await wait(5);
      expect(a.seenByOthers()).toBe(null);
    }
  });
});

describe("an editor that is destroyed", () => {
  test("some time after its last caret move: others see no cursor", async () => {
    const a = await editor();
    a.caretAt(4);
    await wait(5);
    a.caretAt(10);
    await wait(5);
    a.destroy();
    await wait(5);
    expect(a.seenByOthers()).toBe(null);
  });

  test("right after a caret move: others see no cursor", async () => {
    for (let i = 0; i < TIMES; i++) {
      const a = await editor();
      a.caretAt(4);
      await wait(5);
      startOfMillisecond();
      a.caretAt(10);
      a.destroy();
      await wait(5);
      expect(a.seenByOthers()).toBe(null);
    }
  });

  test("right after a caret move and a loss of focus: others see no cursor", async () => {
    for (let i = 0; i < TIMES; i++) {
      const a = await editor();
      a.caretAt(4);
      await wait(5);
      startOfMillisecond();
      a.caretAt(10);
      a.blur();
      a.destroy();
      await wait(5);
      expect(a.seenByOthers()).toBe(null);
    }
  });
});
