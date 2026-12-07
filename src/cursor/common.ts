import {
  type ContainerID,
  Cursor,
  isContainer,
  LoroList,
  LoroMap,
  LoroText,
  type PeerID,
} from "loro-crdt";
import { Node, type ResolvedPos } from "prosemirror-model";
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
  isFillerNode,
} from "../lib";
import {
  loroSyncPluginKey,
  type LoroSyncPluginState,
} from "../sync-plugin-key";

export type CursorUser = { name: string; color: string };

/**
 * A caret in a form that survives changes made by others. At the very start
 * of a textblock it is tied to the block, and stays at its start whatever is
 * inserted there. Anywhere else it is a Loro cursor.
 */
export type StableCaret = { cursor?: Cursor; block?: ContainerID };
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
        if (view.isDestroyed) {
          return;
        }
        const loroState = loroSyncPluginKey.getState(view.state);
        const current = localInTurn(store);
        if (loroState?.doc == null) {
          return;
        }

        let next: CursorPresenceState | null = null;
        if (view.hasFocus()) {
          const selection = getSelection(view.state);
          const { anchor, focus } = convertPmSelectionToCursors(
            view.state.doc,
            selection,
            loroState,
          );
          if (
            current == null ||
            !cursorEq(current.anchor, anchor) ||
            !cursorEq(current.focus, focus)
          ) {
            next = { user: options.user, anchor, focus };
          }
        } else if (current?.focus != null) {
          next = {};
        }
        if (next != null) {
          setLocalInTurn(store, next);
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
          setLocalInTurn(store, {});
        },
      };
    },
  });

  return plugin;
};

// loro-crdt's ephemeral store orders the states of a peer by the millisecond
// they were set in, and of two set in the same one a receiver keeps the
// first. So a store is given at most one state per millisecond, and the
// latest that was asked for when one had to wait. This is kept for the store
// and not for the editor: the empty state an editor leaves when it is
// destroyed waits its turn like any other.
type Turn = {
  wroteAt: number;
  waiting?: CursorPresenceState;
  timer?: ReturnType<typeof setTimeout>;
};
const TURNS = new WeakMap<CursorPresenceStore, Turn>();

function setLocalInTurn(
  store: CursorPresenceStore,
  state: CursorPresenceState,
): void {
  const turn = TURNS.get(store) ?? { wroteAt: 0 };
  TURNS.set(store, turn);
  if (turn.timer == null && Date.now() > turn.wroteAt) {
    store.setLocal(state);
    turn.wroteAt = Date.now();
    return;
  }
  turn.waiting = state;
  const write = () => {
    if (Date.now() <= turn.wroteAt) {
      turn.timer = setTimeout(write, 1);
      return;
    }
    turn.timer = undefined;
    const waiting = turn.waiting;
    turn.waiting = undefined;
    if (waiting != null) {
      store.setLocal(waiting);
      turn.wroteAt = Date.now();
    }
  };
  turn.timer ??= setTimeout(write, 1);
}

/** The local state of a store, or the one that is waiting to be set. */
function localInTurn(
  store: CursorPresenceStore,
): CursorPresenceState | undefined {
  return TURNS.get(store)?.waiting ?? store.getLocal();
}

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

    // A cursor can be ahead of the document: bound to text, or to a block,
    // that has not arrived here yet. It is drawn once it can be found, and
    // nowhere until then. A cursor bound to a character that was deleted is
    // drawn where that character was. Its owner sends a new one when their
    // editor learns of the deletion: nothing is written to the store here,
    // where the local state is this editor's own cursor.
    const focus = locateCursor(
      cursor.focus,
      doc as LoroDocType,
      loroState.mapping,
      loroState.containerId,
    )?.pos;
    if (focus == null) {
      continue;
    }
    d.push(Decoration.widget(focus, createCursor(peer as PeerID)));
    if (!cursorEq(cursor.anchor, cursor.focus)) {
      const anchor = locateCursor(
        cursor.anchor,
        doc as LoroDocType,
        loroState.mapping,
        loroState.containerId,
      )?.pos;
      if (anchor != null) {
        d.push(
          Decoration.inline(
            Math.min(anchor, focus),
            Math.max(anchor, focus),
            createSelection(peer as PeerID),
          ),
        );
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

/**
 * The selection as carets that survive changes made by others. The editor and
 * the Loro document must agree when this is called: the offsets are those of
 * the ProseMirror document, looked up in the Loro document.
 */
export function convertPmSelectionToStableCarets(
  pmRootNode: Node,
  selection: Selection,
  loroState: LoroSyncPluginState,
): { anchor: StableCaret; focus: StableCaret } {
  const anchor = stableCaretAt(
    pmRootNode,
    selection.anchor,
    loroState.doc as LoroDocType,
    loroState.mapping,
  );
  const focus =
    selection.head == selection.anchor
      ? anchor
      : stableCaretAt(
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
  // Bound as upstream binds it, to the character after the caret. This
  // cursor is sent to other people, who may run upstream's code, and handed
  // to Loro's UndoManager, which moves the cursors it keeps by the index of
  // their character: bound to the character before the caret, a cursor would
  // be carried into what someone else inserts right before that character.
  const caret = stableCaretAt(pmRootNode, anchor, doc, mapping, "after");
  if (
    caret.cursor == null &&
    caret.block == null &&
    anchor > 1 &&
    !isFillerNode(pmRootNode.resolve(anchor).parent)
  ) {
    console.error("Cannot find the loroNode");
  }
  return caret.cursor;
}

function stableCaretAt(
  pmRootNode: Node,
  anchor: number,
  doc: LoroDocType,
  mapping: LoroNodeMapping,
  bindTo: "before" | "after" = "before",
): StableCaret {
  const pos = pmRootNode.resolve(anchor);
  const nodeParent = pos.node(pos.depth);

  const loroId =
    WEAK_NODE_TO_LORO_CONTAINER_MAPPING.get(nodeParent) ??
    getByValue(mapping, nodeParent);
  if (!loroId) {
    return {};
  }

  const loroMap = doc.getContainerById(loroId);
  const children =
    loroMap instanceof LoroMap ? loroMap.get(CHILDREN_KEY) : null;
  if (!(children instanceof LoroList)) {
    return {};
  }

  return {
    cursor: cursorInChildren(children, nodeParent, pos, mapping, bindTo),
    block:
      nodeParent.inlineContent && pos.parentOffset === 0 ? loroId : undefined,
  };
}

function sizeOfMapped(mapped: Node | Node[] | undefined): number {
  if (mapped == null) {
    return 1;
  }
  return Array.isArray(mapped)
    ? mapped.reduce((sum, node) => sum + node.nodeSize, 0)
    : mapped.nodeSize;
}

function cursorInChildren(
  children: LoroList,
  nodeParent: Node,
  pos: ResolvedPos,
  mapping: LoroNodeMapping,
  bindTo: "before" | "after",
): Cursor | undefined {
  if (!nodeParent.inlineContent) {
    // Between two blocks.
    return children.getCursor(Math.min(pos.index(), children.length));
  }

  // A block can hold more than one LoroText: text around an inline node, or
  // the texts two people created in the same empty block.
  let consumed = 0;
  for (let i = 0; i < children.length; i++) {
    const child = children.get(i);
    if (child instanceof LoroText) {
      const inside = pos.parentOffset - consumed;
      if (inside <= child.length) {
        if (bindTo === "after") {
          return child.getCursor(inside);
        }
        if (inside > 0) {
          // Bound to the character on the left of the caret, on its right
          // side. What someone else inserts at this very place then lands
          // after the caret. Bound to the character on the right, as a
          // default cursor is, the caret would be carried after it, into the
          // middle of what the two are typing.
          // A character can be two code units long: bind to its start.
          const before = child.charAt(inside - 1).length || 1;
          return child.getCursor(Math.max(inside - before, 0), 1);
        }
        return child.length > 0 ? child.getCursor(0, -1) : child.getCursor(0);
      }
      consumed += child.length;
    } else if (isContainer(child)) {
      if (pos.parentOffset <= consumed) {
        // This happens when user selects an image or a horizontal rule
        return children.getCursor(i);
      }
      consumed += sizeOfMapped(mapping.get(child.id));
    }
  }

  // This is a new line, or the end of the block: use the list cursor.
  return children.getCursor(children.length);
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
  // The offset is that of the character the cursor is bound to. Bound to its
  // right side, the caret is one character further.
  const bound = (found.update ?? cursor).pos() !== undefined;
  let index = found.offset;
  if (bound && found.side === 1) {
    const container = doc.getContainerById(cursor.containerId());
    index +=
      container instanceof LoroText && found.offset < container.length
        ? container.charAt(found.offset).length || 1
        : 1;
  }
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

/** Where a stable caret is in the document that `mapping` describes. */
export function locateStableCaret(
  caret: StableCaret,
  doc: LoroDocType,
  mapping: LoroNodeMapping,
  rootId?: ContainerID,
): { pos: number; exact: boolean } | null {
  if (caret.block != null) {
    const start = positionInContainer(caret.block, 0, doc, mapping, rootId);
    if (start != null) {
      return { pos: start, exact: true };
    }
  }
  return caret.cursor ? locateCursor(caret.cursor, doc, mapping, rootId) : null;
}

/**
 * Follows the path of a container down the ProseMirror document. For a text
 * or a list, the position of `index` in it; for a node, the start of its
 * content. Null when the container is not in the document any more.
 */
export function positionInContainer(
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
