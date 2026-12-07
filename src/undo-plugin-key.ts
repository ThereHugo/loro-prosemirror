import type { LoroDoc, UndoManager } from "loro-crdt";
import { PluginKey } from "prosemirror-state";

export const loroUndoPluginKey = new PluginKey<LoroUndoPluginState>(
  "loro-undo",
);

export interface LoroUndoPluginProps {
  doc: LoroDoc;
  undoManager?: UndoManager;
}

export interface LoroUndoPluginState {
  undoManager: UndoManager;
  canUndo: boolean;
  canRedo: boolean;
  /** True for the time the `undo` or `redo` command runs the undo manager. */
  isUndoing: { current: boolean };
  /** True for the time the `redo` command runs the undo manager's redo. */
  isRedoing: { current: boolean };
  /** What the `undo` or `redo` command does once the undo manager returns. */
  afterUndo: { current: (() => void) | null };
}
