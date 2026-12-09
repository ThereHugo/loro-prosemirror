import {
  type ContainerID,
  Cursor,
  isContainer,
  LoroList,
  LoroMap,
  LoroText,
  type PeerID,
} from "loro-crdt";
import { Node } from "prosemirror-model";
import { EditorState, Plugin, PluginKey, Selection } from "prosemirror-state";
import {
  Decoration,
  type DecorationAttrs,
  DecorationSet,
} from "prosemirror-view";

import {
  CHILDREN_KEY,
  type LoroDocType,
  type LoroNode,
  type LoroNodeMapping,
  ROOT_DOC_KEY,
  WEAK_NODE_TO_LORO_CONTAINER_MAPPING,
} from "../lib";
import {
  loroSyncPluginKey,
  type LoroSyncPluginState,
} from "../sync-plugin-key";

export type CursorUser = { name: string; color: string };
export type CursorPresenceState = {
  anchor?: Cursor;
  focus?: Cursor;
  user?: CursorUser;
};

export interface CursorPresenceStore {
  getAll(): Record<PeerID, CursorPresenceState>;
  getLocal(): CursorPresenceState | undefined;
  setLocal(state: CursorPresenceState): void;
  subscribe(listener: (by: "local" | "import" | "timeout") => void): () => void;
}

export interface CursorPluginOptions {
  getSelection?: (state: EditorState) => Selection;
  createCursor?: (user: PeerID) => Element;
  createSelection?: (user: PeerID) => DecorationAttrs;
  user?: CursorUser;
}

export const createCursorPlugin = (
  pluginKey: PluginKey<{ presenceUpdated: boolean }>,
  store: CursorPresenceStore,
  options: CursorPluginOptions,
): Plugin<DecorationSet> => {
  const getSelection = options.getSelection || ((state) => state.selection);
  const createSelection =
    options.createSelection ||
    ((user) => ({
      class: "loro-selection",
      "data-peer": user,
      style: `background-color: rgba(228, 208, 102, 0.5)`,
    }));
  const createCursor =
    options.createCursor ||
    ((user) => {
      const cursorUserData = store.getAll()[user];
      const cursor = document.createElement("span");
      cursor.classList.add("ProseMirror-loro-cursor");
      cursor.setAttribute(
        "style",
        `border-color: ${cursorUserData?.user?.color ?? user.slice(0, 6)}`,
      );
      const userDiv = document.createElement("div");
      userDiv.setAttribute(
        "style",
        `background-color: ${cursorUserData?.user?.color ?? user.slice(0, 6)}`,
      );
      userDiv.insertBefore(
        document.createTextNode(cursorUserData?.user?.name ?? user.slice(0, 6)),
        null,
      );
      const nonbreakingSpace1 = document.createTextNode("\u2060");
      const nonbreakingSpace2 = document.createTextNode("\u2060");
      cursor.insertBefore(nonbreakingSpace1, null);
      cursor.insertBefore(userDiv, null);
      cursor.insertBefore(nonbreakingSpace2, null);
      return cursor;
    });
  const plugin: Plugin<DecorationSet> = new Plugin<DecorationSet>({
    key: pluginKey,
    state: {
      init(_, state) {
        return createDecorations(
          state,
          store,
          plugin,
          createSelection,
          createCursor,
        );
      },
      apply(tr, prevState, _oldState, newState) {
        const loroState = loroSyncPluginKey.getState(newState);
        const loroCursorState: { presenceUpdated: boolean } =
          tr.getMeta(pluginKey);
        if (
          (loroState && loroState.changedBy !== "local") ||
          (loroCursorState && loroCursorState.presenceUpdated)
        ) {
          return createDecorations(
            newState,
            store,
            plugin,
            createSelection,
            createCursor,
          );
        }

        return prevState.map(tr.mapping, tr.doc);
      },
    },
    props: {
      decorations: (state) => {
        return plugin.getState(state);
      },
    },
    view: (view) => {
      const storeListener = (origin: "local" | "import" | "timeout") => {
        if (origin !== "local") {
          setTimeout(() => {
            if (view.isDestroyed) {
              return;
            }
            let tr = view.state.tr;
            tr.setMeta(pluginKey, {
              presenceUpdated: true,
            });
            view.dispatch(tr);
          }, 0);
        }
      };

      const updateCursorInfo = () => {
        // This will be called whenever the view is updated
        // We may need to optimize it
        const loroState = loroSyncPluginKey.getState(view.state);
        const current = store.getLocal();
        if (loroState?.doc == null) {
          return;
        }

        const pmRootNode = view.state.doc;
        if (view.hasFocus()) {
          const selection = getSelection(view.state);
          const { anchor, focus } = convertPmSelectionToCursors(
            pmRootNode,
            selection,
            loroState,
          );
          if (
            current == null ||
            !cursorEq(current.anchor, anchor) ||
            !cursorEq(current.focus, focus)
          ) {
            store.setLocal({
              user: options.user,
              anchor,
              focus,
            });
          } else {
          }
        } else if (current?.focus != null) {
          store.setLocal({});
        }
      };

      // Listen to presence store changes
      const unsubscribe = store.subscribe(storeListener);
      view.dom.addEventListener("focusin", updateCursorInfo);
      view.dom.addEventListener("focusout", updateCursorInfo);

      return {
        update: updateCursorInfo,
        destroy: () => {
          view.dom.removeEventListener("focusin", updateCursorInfo);
          view.dom.removeEventListener("focusout", updateCursorInfo);
          unsubscribe();
          store.setLocal({});
        },
      };
    },
  });

  return plugin;
};

function createDecorations(
  state: EditorState,
  store: CursorPresenceStore,
  _plugin: Plugin<DecorationSet>,
  createSelection: (user: PeerID) => DecorationAttrs,
  createCursor: (user: PeerID) => Element,
): DecorationSet {
  const all = store.getAll();
  const d: Decoration[] = [];
  const loroState = loroSyncPluginKey.getState(state);
  if (!loroState) {
    return DecorationSet.create(state.doc, []);
  }

  const doc = loroState.doc;
  const thisPeer = doc.peerIdStr;

  for (const [peer, cursor] of Object.entries(all)) {
    if (peer === thisPeer) {
      continue;
    }

    if (!cursor.anchor || !cursor.focus) {
      continue;
    }

    const [focus, focusCursorUpdate] = cursorToAbsolutePosition(
      cursor.focus,
      doc as LoroDocType,
      loroState.mapping,
      loroState.containerId,
    );
    d.push(Decoration.widget(focus, createCursor(peer as PeerID)));
    if (!cursorEq(cursor.anchor, cursor.focus)) {
      const [anchor, anchorCursorUpdate] = cursorToAbsolutePosition(
        cursor.anchor,
        doc as LoroDocType,
        loroState.mapping,
        loroState.containerId,
      );
      d.push(
        Decoration.inline(
          Math.min(anchor, focus),
          Math.max(anchor, focus),
          createSelection(peer as PeerID),
        ),
      );
      if (focusCursorUpdate || anchorCursorUpdate) {
        const existingLocalState = store.getLocal();
        store.setLocal({
          ...(existingLocalState?.user && {
            user: existingLocalState.user,
          }),
          anchor: anchorCursorUpdate || cursor.anchor,
          focus: focusCursorUpdate || cursor.focus,
        });
      }
    } else {
      if (focusCursorUpdate) {
        const existingLocalState = store.getLocal();
        store.setLocal({
          ...(existingLocalState?.user && {
            user: existingLocalState.user,
          }),
          focus: focusCursorUpdate,
          anchor: focusCursorUpdate,
        });
      }
    }
  }

  const decorations = DecorationSet.create(state.doc, d);
  return decorations;
}

export function convertPmSelectionToCursors(
  pmRootNode: Node,
  selection: Selection,
  loroState: LoroSyncPluginState,
) {
  const anchor = absolutePositionToCursor(
    pmRootNode,
    selection.anchor,
    loroState.doc as LoroDocType,
    loroState.mapping,
  );
  const focus =
    selection.head == selection.anchor
      ? anchor
      : absolutePositionToCursor(
          pmRootNode,
          selection.head,
          loroState.doc as LoroDocType,
          loroState.mapping,
        );
  return { anchor, focus };
}

function getByValue(map: Map<ContainerID, Node | Node[]>, searchValue: Node) {
  for (let [key, value] of map.entries()) {
    if (value === searchValue) return key;
  }
}

function absolutePositionToCursor(
  pmRootNode: Node,
  anchor: number,
  doc: LoroDocType,
  mapping: LoroNodeMapping,
): Cursor | undefined {
  const pos = pmRootNode.resolve(anchor);
  const nodeParent = pos.node(pos.depth);
  const offset = pos.parentOffset;

  const loroId =
    WEAK_NODE_TO_LORO_CONTAINER_MAPPING.get(nodeParent) ??
    getByValue(mapping, nodeParent);
  if (!loroId) {
    if (anchor > 1) {
      console.error("Cannot find the loroNode");
    }
    return;
  }

  const loroMap: LoroNode = doc.getMap(loroId as any);
  const children = loroMap.get(CHILDREN_KEY);
  if (children.length == 0) {
    // This is a new line, so we can use the list cursor instead
    return children.getCursor(0);
  }

  let index = offset;
  let childIndex = 0;
  while (index >= 0 && childIndex < children.length) {
    const child = children.get(childIndex);
    childIndex += 1;
    if (child instanceof LoroText) {
      return child.getCursor(index);
    } else {
      if (index == 0) {
        // This happens when user selects an image or a horizontal rule
        if (childIndex < children.length) {
          // Select next text node
          index += 1;
        }
      }

      index -= 1;
    }
  }

  // Selection is not on text
  return undefined;
}

function sizeOfMapped(mapped: Node | Node[] | undefined): number {
  if (mapped == null) {
    return 1;
  }
  return Array.isArray(mapped)
    ? mapped.reduce((sum, node) => sum + node.nodeSize, 0)
    : mapped.nodeSize;
}

/**
 * Where a cursor is in the ProseMirror document that `mapping` describes.
 * `exact` is false when what the cursor was bound to is gone (its character
 * or its whole block was deleted): the position is then Loro's best guess,
 * and `update` is the cursor to use from now on.
 */
export function locateCursor(
  cursor: Cursor,
  doc: LoroDocType,
  mapping: LoroNodeMapping,
  rootId?: ContainerID,
): { pos: number; exact: boolean; update?: Cursor } | null {
  let found: ReturnType<LoroDocType["getCursorPos"]>;
  try {
    found = doc.getCursorPos(cursor);
  } catch {
    return null;
  }
  if (!found) {
    return null;
  }
  const index = found.offset;
  const pos = positionInContainer(
    cursor.containerId(),
    index,
    doc,
    mapping,
    rootId,
  );
  if (pos == null) {
    return null;
  }
  return { pos, exact: found.update === undefined, update: found.update };
}

/**
 * Follows the path of a container down the ProseMirror document. For a text
 * or a list, the position of `index` in it; for a node, the start of its
 * content. Null when the container is not in the document any more.
 */
function positionInContainer(
  containerId: ContainerID,
  index: number,
  doc: LoroDocType,
  mapping: LoroNodeMapping,
  rootId?: ContainerID,
): number | null {
  const root = rootId ? doc.getContainerById(rootId) : doc.getMap(ROOT_DOC_KEY);
  if (!(root instanceof LoroMap)) {
    return null;
  }
  const path = doc.getPathToContainer(containerId);
  const rootPath = doc.getPathToContainer(root.id);
  if (
    path == null ||
    rootPath == null ||
    rootPath.some((step, i) => path[i] !== step)
  ) {
    return null;
  }

  let map: LoroMap = root;
  let node = mapping.get(map.id);
  // Position of the start of the content of `node`.
  let start = 0;
  for (let step = rootPath.length; step < path.length; step += 2) {
    if (node == null || Array.isArray(node) || path[step] !== CHILDREN_KEY) {
      return null;
    }
    const list = map.get(CHILDREN_KEY);
    if (!(list instanceof LoroList)) {
      return null;
    }
    const at = path[step + 1];
    // The cursor is in this list, or in the text or the node at `at`.
    const upTo = typeof at === "number" ? at : index;
    let offset = 0;
    if (node.inlineContent || node.childCount !== list.length) {
      for (let i = 0; i < Math.min(upTo, list.length); i++) {
        const item = list.get(i);
        if (item instanceof LoroText) {
          offset += item.length;
        } else if (isContainer(item)) {
          offset += sizeOfMapped(mapping.get(item.id));
        }
      }
    } else {
      for (let i = 0; i < Math.min(upTo, node.childCount); i++) {
        offset += node.child(i).nodeSize;
      }
    }
    if (typeof at !== "number") {
      return start + offset;
    }
    const target = list.get(at);
    if (target instanceof LoroText) {
      return start + offset + Math.min(index, target.length);
    }
    if (!(target instanceof LoroMap)) {
      return null;
    }
    map = target;
    node = mapping.get(map.id);
    start += offset + 1;
  }
  return node != null ? start : null;
}

export function cursorToAbsolutePosition(
  cursor: Cursor,
  doc: LoroDocType,
  mapping: LoroNodeMapping,
  rootId?: ContainerID,
): [number, Cursor | undefined] {
  const found = locateCursor(cursor, doc, mapping, rootId);
  return found ? [found.pos, found.update] : [1, undefined];
}

export function cursorEq(a?: Cursor | null, b?: Cursor | null) {
  if (!a && !b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }

  const aPos = a.pos();
  const bPos = b.pos();
  return (
    aPos?.peer === bPos?.peer &&
    aPos?.counter === bPos?.counter &&
    a.containerId() === b.containerId()
  );
}
