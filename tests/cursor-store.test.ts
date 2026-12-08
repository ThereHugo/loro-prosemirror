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

// A selection that changes twice with no pause is what an undo does, and it
// does not always fall within one millisecond: each case runs several times.
const TIMES = 20;

/**
 * An editor whose caret others see at 4 does `act` within one millisecond.
 * Others then see its caret at `expected`, or none when that is null.
 */
async function inOneMillisecond(
  expected: number | null,
  act: (a: Awaited<ReturnType<typeof editor>>) => void,
) {
  for (let i = 0; i < TIMES; i++) {
    const a = await editor();
    a.caretAt(4);
    await wait(5);
    startOfMillisecond();
    act(a);
    await wait(5);
    expect(a.seenByOthers()).toBe(expected);
  }
}

describe("cursor states set with no pause between them", () => {
  test("two caret moves: others end with the second", async () => {
    await inOneMillisecond(15, (a) => {
      a.caretAt(10);
      a.caretAt(15);
    });
  });

  // What this needs besides the rule is that the plugin compares a new
  // selection with the state that waits, not with the one that was set:
  // otherwise it sets nothing for the third move, and the second goes out
  // after the first.
  test("a caret move, then the caret back where it was: others end there", async () => {
    await inOneMillisecond(10, (a) => {
      a.caretAt(10);
      a.caretAt(15);
      a.caretAt(10);
    });
  });

  test("a caret move, then the editor loses focus: others see no cursor", async () => {
    await inOneMillisecond(null, (a) => {
      a.caretAt(10);
      a.blur();
    });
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
    await inOneMillisecond(null, (a) => {
      a.caretAt(10);
      a.destroy();
    });
  });

  test("right after a caret move and a loss of focus: others see no cursor", async () => {
    await inOneMillisecond(null, (a) => {
      a.caretAt(10);
      a.blur();
      a.destroy();
    });
  });

  // An application that takes an editor down and puts a new one up gives
  // both the same store.
  test("right before a second editor on the same store takes the focus: others see its caret", async () => {
    for (let i = 0; i < TIMES; i++) {
      const a = await editor();
      const b = await editor(a.shared, false);
      a.caretAt(4);
      b.caretAt(10);
      await wait(5);
      startOfMillisecond();
      a.destroy();
      b.focus();
      await wait(5);
      expect(b.seenByOthers()).toBe(10);
    }
  });

  test("right after a caret move, and before a second editor on the same store takes the focus: others see its caret", async () => {
    for (let i = 0; i < TIMES; i++) {
      const a = await editor();
      const b = await editor(a.shared, false);
      a.caretAt(4);
      b.caretAt(10);
      await wait(5);
      startOfMillisecond();
      a.caretAt(15);
      a.destroy();
      b.focus();
      await wait(5);
      expect(b.seenByOthers()).toBe(10);
    }
  });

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

// A store that was destroyed takes its state away and sets nothing more.
describe("a store that is destroyed", () => {
  test("while a caret move waits for its millisecond: others see no cursor, and its timer stays stopped", async () => {
    for (let i = 0; i < TIMES; i++) {
      const a = await editor();
      a.caretAt(4);
      await wait(5);
      startOfMillisecond();
      a.caretAt(10);
      a.caretAt(15);
      a.shared.store.destroy();
      await wait(5);
      expect(a.seenByOthers()).toBe(null);
      // The interval loro-crdt 1.20.0 runs while a store holds a state. Its
      // 1.10.2 does not clear the field on `destroy`.
      expect(
        (a.shared.store as unknown as { timer?: unknown }).timer,
      ).toBeUndefined();
    }
  });

  test("right after its editor: others see no cursor", async () => {
    await inOneMillisecond(null, (a) => {
      a.caretAt(10);
      a.destroy();
      a.shared.store.destroy();
    });
  });

  test("right after one of its editors, as a second one takes the focus: others see no cursor", async () => {
    for (let i = 0; i < TIMES; i++) {
      const a = await editor();
      const b = await editor(a.shared, false);
      a.caretAt(4);
      b.caretAt(10);
      await wait(5);
      startOfMillisecond();
      a.caretAt(15);
      a.destroy();
      b.focus();
      a.shared.store.destroy();
      await wait(5);
      expect(b.seenByOthers()).toBe(null);
    }
  });

  test("before its editor: the cursor is taken away at the next caret move, and nothing is sent after", async () => {
    const a = await editor();
    a.caretAt(4);
    await wait(5);
    a.shared.store.destroy();
    await wait(5);
    expect(a.seenByOthers()).toBe(4);
    a.caretAt(10);
    await wait(5);
    expect(a.seenByOthers()).toBe(null);
    const sent = a.shared.sent.length;
    a.caretAt(12);
    a.touch();
    a.touch();
    await wait(5);
    expect(a.shared.sent.length).toBe(sent);
  });
});
