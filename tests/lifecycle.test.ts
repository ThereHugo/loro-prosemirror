// What the sync plugin does with its subscription to the Loro document when
// ProseMirror destroys its view: because the editor goes, or because the
// editor's plugins or state change and a new view of the plugin is made. And
// that the undo plugin still undoes once its state or plugins are shown
// again in a new view.
import { LoroDoc } from "loro-crdt";
import { EditorState, Plugin, TextSelection } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  LoroSyncPlugin,
  LoroUndoPlugin,
  redo,
  undo,
  type LoroDocType,
} from "../src";
import { schema } from "./replica";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** A document that counts the subscriptions to it that are live. */
const counted = (peer: bigint) => {
  const doc = new LoroDoc() as LoroDocType;
  doc.setPeerId(peer);
  const live = { count: 0 };
  const subscribe = doc.subscribe.bind(doc);
  vi.spyOn(doc, "subscribe").mockImplementation((listener) => {
    const unsubscribe = subscribe(listener);
    live.count++;
    let done = false;
    return () => {
      if (!done) {
        done = true;
        live.count--;
      }
      unsubscribe();
    };
  });
  return { doc, live };
};

type PluginView = { destroy?: () => void };

/**
 * A stand-in for an EditorView: `updateState` does what ProseMirror's does
 * with the plugin views when the plugins change.
 */
const open = (
  doc: LoroDocType,
  from: EditorState | readonly Plugin[] = [LoroSyncPlugin({ doc })],
) => {
  let views: PluginView[] = [];
  const view = {
    state:
      from instanceof EditorState
        ? from
        : EditorState.create({ schema, plugins: from }),
    isDestroyed: false,
    dispatch(tr: Parameters<EditorView["dispatch"]>[0]) {
      view.state = view.state.apply(tr);
    },
    updateState(state: EditorState) {
      const changed = state.plugins !== view.state.plugins;
      view.state = state;
      if (changed) {
        makeViews();
      }
    },
    destroy() {
      for (const pluginView of views) {
        pluginView.destroy?.();
      }
      views = [];
      view.isDestroyed = true;
    },
  };
  const makeViews = () => {
    for (const pluginView of views) {
      pluginView.destroy?.();
    }
    views = view.state.plugins.flatMap((plugin: Plugin) =>
      plugin.spec.view ? [plugin.spec.view(view as unknown as EditorView)] : [],
    );
  };
  makeViews();
  vi.runOnlyPendingTimers();
  return view;
};

/** Someone else, who types `text` at `pos` of what `doc` holds. */
const remote = (doc: LoroDocType, text: string, pos: number) => {
  const other = new LoroDoc() as LoroDocType;
  other.setPeerId(99n);
  other.import(doc.export({ mode: "snapshot" }));
  const theirs = open(other);
  theirs.dispatch(theirs.state.tr.insertText(text, pos));
  vi.runAllTimers();
  return other.export({ mode: "update", from: doc.oplogVersion() });
};

/** A plugin of something else. */
const aPlugin = () => new Plugin({});

it("stops listening to the document when the editor is destroyed", () => {
  const { doc, live } = counted(2n);
  const view = open(doc);
  expect(live.count).toBe(1);
  view.destroy();
  vi.runAllTimers();
  expect(live.count).toBe(0);
});

it("misses no change from Loro while its plugins change", () => {
  const { doc, live } = counted(2n);
  const view = open(doc);
  view.dispatch(view.state.tr.insertText("hello", 1));
  const update = remote(doc, "REMOTE ", 1);
  // Another plugin comes in, as when Tiptap registers one.
  view.updateState(
    view.state.reconfigure({ plugins: [...view.state.plugins, aPlugin()] }),
  );
  // Before the new plugin view has loaded: a change arrives, and the
  // editor's person types.
  doc.import(update);
  view.dispatch(view.state.tr.insertText("!", view.state.doc.content.size - 1));
  vi.runAllTimers();
  expect(view.state.doc.textContent).toBe("REMOTE hello!");
  expect(JSON.stringify(doc.toJSON())).toContain("REMOTE hello!");
  expect(live.count).toBe(1);
});

it("keeps one subscription when the editor is given a new state", () => {
  const { doc, live } = counted(2n);
  const view = open(doc);
  view.updateState(
    EditorState.create({ schema, plugins: [LoroSyncPlugin({ doc })] }),
  );
  vi.runAllTimers();
  expect(live.count).toBe(1);
  view.dispatch(view.state.tr.insertText("x", 1));
  doc.import(remote(doc, "y", 1));
  vi.runAllTimers();
  expect(view.state.doc.textContent).toBe("yx");
  view.destroy();
  vi.runAllTimers();
  expect(live.count).toBe(0);
});

it("stops listening, without errors, when the sync plugin is taken out", () => {
  const { doc, live } = counted(2n);
  const view = open(doc);
  view.updateState(view.state.reconfigure({ plugins: [aPlugin()] }));
  vi.runAllTimers();
  expect(live.count).toBe(0);
  expect(() => doc.import(remote(doc, "y", 1))).not.toThrow();
});

type View = ReturnType<typeof open>;

/** An editor with undo, in which "hello" was typed. */
const typed = (doc: LoroDocType) => {
  const view = open(doc, [LoroSyncPlugin({ doc }), LoroUndoPlugin({ doc })]);
  view.dispatch(view.state.tr.insertText("hello", 1));
  vi.runAllTimers();
  return view;
};

/** An editor with undo, in which "hello" was typed, then destroyed. */
const typedThenGone = (doc: LoroDocType) => {
  const view = typed(doc);
  view.destroy();
  vi.runAllTimers();
  return view.state;
};

it("undoes in a new view of the state its editor had", () => {
  const { doc } = counted(2n);
  const view = open(doc, typedThenGone(doc));
  expect(undo(view.state, view.dispatch)).toBe(true);
  vi.runAllTimers();
  expect(view.state.doc.textContent).toBe("");
});

it("undoes in a new state made with the plugins its editor had", () => {
  const { doc } = counted(2n);
  const view = open(doc, typedThenGone(doc).plugins);
  expect(view.state.doc.textContent).toBe("hello");
  expect(undo(view.state, view.dispatch)).toBe(true);
  vi.runAllTimers();
  expect(view.state.doc.textContent).toBe("");
});

const select = (view: View, from: number, to = from) =>
  view.dispatch(
    view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)),
  );

const selection = (view: View) => [
  view.state.selection.from,
  view.state.selection.to,
];

/**
 * Deletes "ell" from "hello", with it selected, undoes and redoes, and
 * checks that each puts the selection back.
 */
const undoesAndRedoes = (view: View) => {
  // Past the time in which the undo manager merges changes into one step.
  vi.advanceTimersByTime(10_000);
  select(view, 2, 5);
  view.dispatch(view.state.tr.deleteSelection());
  vi.runAllTimers();
  expect(view.state.doc.textContent).toBe("ho");
  select(view, 1);
  expect(undo(view.state, view.dispatch)).toBe(true);
  vi.runAllTimers();
  expect(view.state.doc.textContent).toBe("hello");
  expect(selection(view)).toEqual([2, 5]);
  select(view, 1);
  expect(redo(view.state, view.dispatch)).toBe(true);
  vi.runAllTimers();
  expect(view.state.doc.textContent).toBe("ho");
  expect(selection(view)).toEqual([2, 2]);
};

// Tiptap makes every extension's plugins again each time it mounts an
// editor, and gives them to the state it had: `reconfigure` keeps the undo
// plugin's state, with the undo manager the first plugin made.
it("puts the selection back on undo and redo after the editor is mounted again with new plugins", () => {
  const { doc } = counted(2n);
  const state = typedThenGone(doc).reconfigure({
    plugins: [LoroSyncPlugin({ doc }), LoroUndoPlugin({ doc })],
  });
  undoesAndRedoes(open(doc, state));
});

it("puts the selection back on undo and redo in a view made before the one it replaces is destroyed", () => {
  const { doc } = counted(2n);
  const first = typed(doc);
  const second = open(doc, first.state);
  first.destroy();
  undoesAndRedoes(second);
});
