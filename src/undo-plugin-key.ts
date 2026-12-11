import type { LoroDoc, UndoManager } from "loro-crdt";
import type { StableCaret } from "./cursor/common";
import { PluginKey } from "prosemirror-state";

export const loroUndoPluginKey = new PluginKey<LoroUndoPluginState>(
  "loro-undo",
);

export interface LoroUndoPluginProps {
  doc: LoroDoc;
  /**
   * Without one, the plugin makes its own, the first time a state is made
   * with it. It lives as long as the plugin and the states, so that a state
   * can be shown again in a new view, and keeps listening to the document
   * until they are garbage collected.
   *
   * A state given new plugins, as Tiptap does each time it mounts an editor,
   * keeps the undo manager it had, as it keeps the plugin's state: one given
   * to the new plugin is not used. To end the manager sooner, give one, and
   * free it once no state that holds it will be used again: when the editor
   * is destroyed, not when it is unmounted.
   */
  undoManager?: UndoManager;
}

export interface LoroUndoPluginState {
  undoManager: UndoManager;
  canUndo: boolean;
  canRedo: boolean;
  /** True for the time the `undo` or `redo` command runs the undo manager. */
  isUndoing: { current: boolean };
  /**
   * Set for the time the `redo` command runs the undo manager's redo.
   * `kept` is what the next redo step tells of where the caret was before
   * the change it brings back, and `caret` that place as a position in the
   * document before the redo. The sync plugin goes by it, and leaves in
   * `otherwise` where it would have put the caret without it.
   */
  redoing: {
    current: {
      kept: StableCaret | null;
      caret: number | null;
      otherwise: number | null;
    } | null;
  };
  /** What the `undo` or `redo` command does once the undo manager returns. */
  afterUndo: { current: (() => void) | null };
}
