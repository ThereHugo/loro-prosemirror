// The browser's own undo and redo, sent as `beforeinput` events (from its
// Edit menu, its context menu, or a key no command took): Loro's undo and
// redo take their place in an editor that can be edited, and an editor that
// cannot be edited is left to the browser. The browser tests show the same
// in an editor that can be edited.
import { EditorState } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { expect, it, vi } from "vitest";

import { LoroDoc } from "loro-crdt";
import { LoroUndoPlugin, type LoroDocType } from "../src";
import { schema } from "./replica";

const send = (editable: boolean, inputType: string) => {
  const doc = new LoroDoc() as LoroDocType;
  const plugin = LoroUndoPlugin({ doc });
  const state = EditorState.create({ schema, plugins: [plugin] });
  const view = { editable, state, dispatch: vi.fn() } as unknown as EditorView;
  const preventDefault = vi.fn();
  const event = { inputType, preventDefault } as unknown as InputEvent;
  const taken = plugin.props.handleDOMEvents?.beforeinput?.call(
    plugin,
    view,
    event,
  );
  return { taken, prevented: preventDefault.mock.calls.length > 0 };
};

it.each(["historyUndo", "historyRedo"])(
  "takes %s in an editor that can be edited, even with nothing to do",
  (inputType) => {
    expect(send(true, inputType)).toEqual({ taken: true, prevented: true });
  },
);

it.each(["historyUndo", "historyRedo"])(
  "leaves %s to the browser in an editor that cannot be edited",
  (inputType) => {
    expect(send(false, inputType)).toEqual({ taken: false, prevented: false });
  },
);

it("leaves any other input to the editor", () => {
  expect(send(true, "insertText")).toEqual({ taken: false, prevented: false });
});
