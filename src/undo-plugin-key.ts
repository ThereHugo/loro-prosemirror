import type { LoroDoc, UndoManager } from "loro-crdt";
import type { StableCaret } from "./cursor/common";
import { PluginKey } from "prosemirror-state";

export const loroUndoPluginKey = new PluginKey<LoroUndoPluginState>(
  "loro-undo",
);

export interface LoroUndoPluginProps {
  doc: LoroDoc;
  /**
   * Without one, the plugin makes its own. It lives as long as the plugin,
   * so that a state can be shown again in a new view, and keeps listening to
   * the document until the plugin is garbage collected. To end it as soon
   * as the editor goes, give one and free it then.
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
