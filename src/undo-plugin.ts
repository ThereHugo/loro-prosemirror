import { Cursor, UndoManager } from "loro-crdt";
import {
  type Command,
  EditorState,
  Plugin,
  type StateField,
} from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { convertPmSelectionToCursors, locateCursor } from "./cursor/common";
import type { LoroDocType } from "./lib";
import { syncCursorsToPmSelection } from "./sync-plugin";
import { loroSyncPluginKey } from "./sync-plugin-key";
import { configLoroTextStyle } from "./text-style";
import {
  loroUndoPluginKey,
  type LoroUndoPluginProps,
  type LoroUndoPluginState,
} from "./undo-plugin-key";

type Cursors = { anchor: Cursor | null; focus: Cursor | null };
export const LoroUndoPlugin = (props: LoroUndoPluginProps): Plugin => {
  const undoManager = props.undoManager || new UndoManager(props.doc, {});
  let lastSelection: Cursors = {
    anchor: null,
    focus: null,
  };
  // Where the undo that is running puts the caret back: where it was before
  // the change it takes back. Kept with the redo step that the undo leaves.
  let restored: Cursor | null = null;
  return new Plugin({
    key: loroUndoPluginKey,
    state: {
      init: (_config, editorState): LoroUndoPluginState => {
        configLoroTextStyle(props.doc, editorState.schema);

        undoManager.addExcludeOriginPrefix("sys:init");
        return {
          undoManager,
          canUndo: undoManager.canUndo(),
          canRedo: undoManager.canRedo(),
          isUndoing: { current: false },
          redoing: { current: null },
          afterUndo: { current: null },
        };
      },
      apply: (tr, state, oldEditorState, _newEditorState) => {
        const undoState = loroUndoPluginKey.getState(oldEditorState);
        const loroState = loroSyncPluginKey.getState(oldEditorState);
        if (!undoState || !loroState) {
          return state;
        }

        const canUndo = undoState.undoManager.canUndo();
        const canRedo = undoState.undoManager.canRedo();
        // A change made by someone else has already been applied to the Loro
        // document, which the previous editor state no longer matches: its
        // selection cannot be looked up there. The "doc-changed" transaction
        // that follows reads it from a state that does match.
        const fromLoro =
          tr.getMeta(loroSyncPluginKey)?.type === "non-local-updates";
        if (!fromLoro) {
          const { anchor, focus } = convertPmSelectionToCursors(
            oldEditorState.doc,
            oldEditorState.selection,
            loroState,
          );
          lastSelection = {
            anchor: anchor ?? null,
            focus: focus ?? null,
          };
        }
        return {
          ...state,
          canUndo,
          canRedo,
        };
      },
    } as StateField<LoroUndoPluginState>,

    view: (view: EditorView) => {
      undoManager.setOnPush((isUndo, _counterRange) => {
        const origin = isUndo ? null : restored;
        restored = null;
        const loroState = loroSyncPluginKey.getState(view.state);
        if (loroState?.doc == null) {
          return {
            value: null,
            cursors: [],
          };
        }

        const cursors: Cursor[] = [];
        let selection = lastSelection;
        if (!isUndo) {
          const loroState = loroSyncPluginKey.getState(view.state);
          if (loroState) {
            const { anchor, focus } = convertPmSelectionToCursors(
              view.state.doc,
              view.state.selection,
              loroState,
            );
            selection.anchor = anchor || null;
            selection.focus = focus || null;
          }
        }

        if (selection.anchor) {
          cursors.push(selection.anchor);
        }
        if (selection.focus) {
          cursors.push(selection.focus);
        }

        return {
          value: origin?.encode() ?? null,
          // The undo manager will internally transform the cursors.
          // Undo/redo operations may recreate deleted content, so we need to remap
          // the cursors to their new positions. Additionally, if containers are deleted
          // and recreated, they also need remapping. Remote changes to the document
          // should be considered in these transformations.
          cursors,
        };
      });
      undoManager.setOnPop((isUndo, meta, _counterRange) => {
        // After this call, the `onPush` will be called immediately.
        // The immediate `onPush` will contain the inverse operations that undone the effect caused by the current `onPop`
        const loroState = loroSyncPluginKey.getState(view.state);
        if (loroState?.doc == null) {
          return;
        }
        const undoState = loroUndoPluginKey.getState(view.state);
        if (undoState?.redoing.current) {
          // The cursors kept with a step that was undone are those of the
          // selection after the undo: they point at where the text that
          // comes back was not yet. The sync plugin puts the caret at the
          // end of what a redo brings back.
          return;
        }

        const anchor: Cursor | undefined = meta.cursors[0];
        const focus: Cursor | undefined = meta.cursors[1];
        if (anchor == null) {
          return;
        }
        if (isUndo) {
          restored = focus ?? anchor;
        }
        // Not from inside the undo manager's call: `onPush` runs right after
        // this one and reads the selection for the step it keeps.
        const restore = () => syncCursorsToPmSelection(view, anchor, focus);
        if (undoState?.isUndoing.current) {
          // The `undo` or `redo` command is running: it sets the selection
          // as soon as the undo manager returns.
          undoState.afterUndo.current = restore;
        } else {
          // The undo manager was called directly.
          setTimeout(restore, 0);
        }
      });
      return {
        destroy: () => {
          undoManager.setOnPop();
          undoManager.setOnPush();
        },
      };
    },
  });
};

export function canUndo(state: EditorState): boolean {
  const undoState = loroUndoPluginKey.getState(state);
  return undoState?.undoManager.canUndo() || false;
}

export function canRedo(state: EditorState): boolean {
  const undoState = loroUndoPluginKey.getState(state);
  return undoState?.undoManager.canRedo() || false;
}

export const undo: Command = (state, dispatch): boolean => {
  const undoState = loroUndoPluginKey.getState(state);
  if (!undoState) {
    return false;
  }

  if (!dispatch) {
    return undoState.undoManager.canUndo();
  }

  return run(undoState, "undo");
};

export const redo: Command = (state, dispatch): boolean => {
  const undoState = loroUndoPluginKey.getState(state);
  if (!undoState) {
    return false;
  }

  if (!dispatch) {
    return undoState.undoManager.canRedo();
  }

  return run(undoState, "redo", caretBeforeRedo(state, undoState.undoManager));
};

/**
 * Where the caret was before the change that the next redo brings back, as a
 * position in `state.doc`: the undo of that change put the caret there and
 * left the place with the redo step. Null when it is not known: a step left
 * by something else than this plugin's undo, a place that is gone since, or
 * a loro-crdt that does not show the step.
 */
function caretBeforeRedo(
  state: EditorState,
  undoManager: UndoManager,
): number | null {
  const loroState = loroSyncPluginKey.getState(state);
  const value = undoManager.topRedoValue?.();
  if (loroState?.doc == null || !(value instanceof Uint8Array)) {
    return null;
  }
  try {
    const found = locateCursor(
      Cursor.decode(value),
      loroState.doc as LoroDocType,
      loroState.mapping,
      loroState.containerId,
    );
    return found?.exact ? found.pos : null;
  } catch {
    return null;
  }
}

/**
 * Runs an undo or a redo and finishes it before returning.
 *
 * loro-crdt sends the change to the editor, and calls `onPop`, inside the
 * call to its undo manager. Nothing is left for a timer to do: a key that was
 * waiting while this ran is handled before any timer, and would be typed
 * into an editor that still takes itself to be undoing, where it is not
 * written to the Loro document, and before the selection is put back.
 */
function run(
  undoState: LoroUndoPluginState,
  what: "undo" | "redo",
  caretBeforeRedo: number | null = null,
): boolean {
  undoState.isUndoing.current = true;
  undoState.redoing.current =
    what === "redo" ? { caret: caretBeforeRedo } : null;
  try {
    return what === "redo"
      ? undoState.undoManager.redo()
      : undoState.undoManager.undo();
  } finally {
    undoState.isUndoing.current = false;
    undoState.redoing.current = null;
    // Set by `onPop`, inside the call above.
    const restore = undoState.afterUndo.current;
    undoState.afterUndo.current = null;
    restore?.();
  }
}
