import { type ContainerID, Cursor, UndoManager, type Value } from "loro-crdt";
import {
  type Command,
  EditorState,
  Plugin,
  type StateField,
} from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import {
  convertPmSelectionToCursors,
  cursorEq,
  locateCursor,
  locateStableCaret,
  type StableCaret,
  stableCaretAt,
} from "./cursor/common";
import type { LoroDocType } from "./lib";
import { setCaretNear } from "./redo-caret";
import { RESCUE_ORIGIN } from "./rescue";
import { syncCursorsToPmSelection } from "./sync-plugin";
import { loroSyncPluginKey, type LoroSyncPluginState } from "./sync-plugin-key";
import { configLoroTextStyle } from "./text-style";
import {
  loroUndoPluginKey,
  type LoroUndoPluginProps,
  type LoroUndoPluginState,
} from "./undo-plugin-key";

type Cursors = { anchor: Cursor | null; focus: Cursor | null };

/**
 * The view whose hooks an undo manager has. A view of a state can be made
 * before the view it replaces is destroyed: that one leaves the hooks alone.
 */
const hookedBy = new WeakMap<UndoManager, EditorView>();

export const LoroUndoPlugin = (props: LoroUndoPluginProps): Plugin => {
  let manager = props.undoManager;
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

        const undoManager = (manager ??= new UndoManager(props.doc, {}));
        undoManager.addExcludeOriginPrefix("sys:init");
        // Blocks put back from under a deleted one: no one's change.
        undoManager.addExcludeOriginPrefix(RESCUE_ORIGIN);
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

    props: {
      handleDOMEvents: {
        // The browser's own undo and redo (its Edit menu, its context menu,
        // or a key no command took) would take back what it last did to the
        // page's DOM, which the editor would then read as a new change and
        // write to Loro. Loro's undo and redo take their place, in an
        // editor that can be edited. prosemirror-history does the same.
        beforeinput: (view, event) => {
          const command =
            event.inputType === "historyUndo"
              ? undo
              : event.inputType === "historyRedo"
                ? redo
                : null;
          if (command == null || !view.editable) {
            return false;
          }
          event.preventDefault();
          command(view.state, view.dispatch);
          return true;
        },
      },
    },

    view: (view: EditorView) => {
      // The one that `undo` and `redo` run, which is not this plugin's when
      // the state was made with other plugins and given this one since.
      const { undoManager } = loroUndoPluginKey.getState(view.state)!;
      hookedBy.set(undoManager, view);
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
          value: origin ? caretToKeep(view.state, loroState, origin) : null,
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
        restored = null;
        const undoState = loroUndoPluginKey.getState(view.state);
        const redoing = undoState?.redoing.current;
        if (undoState && redoing) {
          // The cursors kept with a step that was undone are those of the
          // selection after the undo: they point at where the text that
          // comes back was not yet. The sync plugin has put the caret at the
          // end of what the redo brought back. It went by the place the next
          // redo step told. The undo manager passes over a step that would
          // change nothing: when this is not that step, the caret goes where
          // it would have gone without that place.
          const { otherwise } = redoing;
          if (
            redoing.caret != null &&
            otherwise != null &&
            !sameCaret(keptCaret(meta.value), redoing.kept)
          ) {
            undoState.afterUndo.current = () => setCaretNear(view, otherwise);
          }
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
          if (hookedBy.get(undoManager) !== view) {
            return;
          }
          hookedBy.delete(undoManager);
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

  return run(undoState);
};

export const redo: Command = (state, dispatch): boolean => {
  const undoState = loroUndoPluginKey.getState(state);
  if (!undoState) {
    return false;
  }

  if (!dispatch) {
    return undoState.undoManager.canRedo();
  }

  const kept = keptCaret(undoState.undoManager.topRedoValue());
  return run(undoState, {
    kept,
    caret: caretBeforeRedo(state, kept),
    otherwise: null,
  });
};

/**
 * What an undo leaves with its redo step: the place it puts the caret back
 * to, where the caret was before the change, in the form in which the caret
 * itself is followed through the changes of others.
 */
function caretToKeep(
  state: EditorState,
  loroState: LoroSyncPluginState,
  cursor: Cursor,
): Value {
  try {
    const doc = loroState.doc as LoroDocType;
    const found = locateCursor(
      cursor,
      doc,
      loroState.mapping,
      loroState.containerId,
    );
    if (!found) {
      return null;
    }
    const caret = stableCaretAt(state.doc, found.pos, doc, loroState.mapping);
    return {
      block: caret.block ?? null,
      cursor: caret.cursor?.encode() ?? null,
    };
  } catch {
    return null;
  }
}

/** The caret an undo left with a step, or null for any other value. */
function keptCaret(value: Value | undefined): StableCaret | null {
  if (value == null || typeof value !== "object" || !("cursor" in value)) {
    return null;
  }
  const { block, cursor } = value as { block?: Value; cursor?: Value };
  try {
    const caret: StableCaret = {
      block: typeof block === "string" ? (block as ContainerID) : undefined,
      cursor: cursor instanceof Uint8Array ? Cursor.decode(cursor) : undefined,
    };
    return caret.block || caret.cursor ? caret : null;
  } catch {
    return null;
  }
}

const sameCaret = (a: StableCaret | null, b: StableCaret | null): boolean =>
  a?.block === b?.block && cursorEq(a?.cursor, b?.cursor);

/**
 * Where the caret was before the change that the next redo step brings
 * back, as a position in `state.doc`. Null when the step does not tell: it
 * was not left by this plugin's undo, or the place is gone since.
 */
function caretBeforeRedo(
  state: EditorState,
  kept: StableCaret | null,
): number | null {
  const loroState = loroSyncPluginKey.getState(state);
  if (kept == null || loroState?.doc == null) {
    return null;
  }
  try {
    const found = locateStableCaret(
      kept,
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
  redoing: LoroUndoPluginState["redoing"]["current"] = null,
): boolean {
  undoState.isUndoing.current = true;
  undoState.redoing.current = redoing;
  try {
    return redoing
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
