import type { ContainerID, LoroDoc, Subscription } from "loro-crdt";
import { PluginKey } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import type { StableCaret } from "./cursor/common";
import type { LoroDocType, LoroNodeMapping } from "./lib";

export const loroSyncPluginKey = new PluginKey<LoroSyncPluginState>(
  "loro-sync",
);

export interface LoroSyncPluginProps {
  doc: LoroDocType;
  mapping?: LoroNodeMapping;
  containerId?: ContainerID;
}

export interface LoroSyncPluginState extends LoroSyncPluginProps {
  changedBy: "local" | "import" | "checkout";
  mapping: LoroNodeMapping;
  snapshot?: LoroDoc | null;
  view?: EditorView;
  containerId?: ContainerID;
  docSubscription?: Subscription | null;
  /**
   * The local selection, taken while the editor and the Loro document agreed:
   * after each local change and each move of the caret. A change made by
   * someone else is in the Loro document before it is in the editor, and by
   * then the offsets of the editor say nothing about the Loro document.
   */
  localSelection?: { anchor: StableCaret; focus: StableCaret } | null;
}
