// The cursor plugin and loro-crdt's ephemeral store, with the real clock.
//
// The store orders the states of a peer by the millisecond they were set in,
// and of two set in the same one a receiver keeps the first. These tests run
// the real plugins and the real store against a stand-in for the editor view,
// as `replica.ts` does: what matters here is when a state is set, and a
// browser test cannot choose the millisecond.
import { LoroDoc, type PeerID } from "loro-crdt";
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
import { p, schema } from "./replica";

const TEXT = "one quick brown fox";
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

type PluginView = {
  update?: (view: EditorView, prev: EditorState) => void;
  destroy?: () => void;
};

/** The Loro document, the cursor store and what the store sent. */
type Shared = {
  doc: LoroDocType;
  store: CursorEphemeralStore;
  sent: Uint8Array[];
};

function share(): Shared {
  const doc = new LoroDoc() as LoroDocType;
  doc.setPeerId(7n);
  const store = new CursorEphemeralStore(doc.peerIdStr, 60_000);
  const sent: Uint8Array[] = [];
  store.subscribeLocalUpdates((update) => sent.push(update));
  return { doc, store, sent };
}

/**
 * An editor. Given what another one was made with, it is a second editor of
 * the same person on the same document and the same cursor store, as when an
 * application takes an editor down and puts a new one up.
 */
async function editor(shared?: Shared, focused = true) {
  const { doc, store, sent } = shared ?? share();
  const sync = LoroSyncPlugin({ doc });
  const cursor = LoroEphemeralCursorPlugin(store, {
    user: { name: "A", color: "red" },
  });
  const dom = new EventTarget();
  let pluginViews: PluginView[] = [];
  const view = {
    state: EditorState.create({
      schema,
      doc: schema.node("doc", null, [p(TEXT)]),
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
  // The sync plugin reads the Loro document from a timer. A new document is
  // empty: the text is written through the editor.
  await wait(20);
  if (!shared) {
    view.dispatch(view.state.tr.insertText(TEXT, 1));
    await wait(5);
  }
  expect(view.state.doc.textContent).toBe(TEXT);

  return {
    shared: { doc, store, sent },
    focus: () => {
      focused = true;
      dom.dispatchEvent(new Event("focusin"));
    },
    /** A view update that changes nothing. */
    touch: () => view.dispatch(view.state.tr),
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
      other.destroy();
      if (!state?.anchor) {
        return null;
      }
      const found = doc.getCursorPos(state.anchor);
      // The paragraph starts at position 1.
      return found ? found.offset + 1 : null;
    },
  };
}

describe("an editor that is destroyed", () => {
  test("without the focus, while a second editor on the same store has it: others still see that one's caret", async () => {
    const a = await editor();
    const b = await editor(a.shared, false);
    a.caretAt(10);
    await wait(5);
    expect(a.seenByOthers()).toBe(10);
    b.destroy();
    await wait(5);
    expect(a.seenByOthers()).toBe(10);
  });
});

describe("an editor without the focus", () => {
  test("is updated while a second editor on the same store has the focus: others still see that one's caret", async () => {
    const a = await editor();
    const b = await editor(a.shared, false);
    a.caretAt(10);
    await wait(5);
    b.caretAt(3);
    await wait(5);
    expect(a.seenByOthers()).toBe(10);
  });
});
