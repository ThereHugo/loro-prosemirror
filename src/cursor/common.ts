import {
  type ContainerID,
  Cursor,
  LoroDoc,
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
  ChildList,
  offsetInArrangedRow,
  ownerOf,
  readKids,
  TREE_KEY,
  TreeKids,
  type LoroDocType,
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
      // The colour comes from the other peer. Set as a property, a value
      // that is not a colour is dropped, and nothing else is styled by it.
      // Without one, it is made of the first six digits of the peer id,
      // padded to six: a hex colour.
      const color =
        cursorUserData?.user?.color ?? `#${user.slice(0, 6).padEnd(6, "0")}`;
      const cursor = document.createElement("span");
      cursor.classList.add("ProseMirror-loro-cursor");
      cursor.style.borderColor = color;
      const userDiv = document.createElement("div");
      userDiv.style.backgroundColor = color;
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
          loroSyncPluginKey.getState(state),
          store,
          plugin,
          createSelection,
          createCursor,
        );
      },
      apply(tr, prevState, oldState, newState) {
        // The sync plugin's state as it is after this transaction. When this
        // plugin comes before the sync plugin, the new state does not have
        // it yet: the old one has the same object, which the sync plugin
        // updates in place, and is the one to read where nothing changed.
        const loroState =
          loroSyncPluginKey.getState(newState) ??
          loroSyncPluginKey.getState(oldState);
        const meta: CursorMeta | undefined = tr.getMeta(pluginKey);
        if (
          tr.getMeta(loroSyncPluginKey)?.type === "non-local-updates" ||
          meta?.presenceUpdated
        ) {
          return createDecorations(
            newState,
            loroState,
            store,
            plugin,
            createSelection,
            createCursor,
          );
        }

        const mapped = prevState.map(tr.mapping, tr.doc);
        if (meta?.relocate) {
          const found = createDecorations(
            newState,
            loroState,
            store,
            plugin,
            createSelection,
            createCursor,
          );
          return sameDecorations(mapped, found) ? mapped : found;
        }
        return mapped;
      },
    },
    // Mapping the cursors of the others through a local change is not
    // enough: a block that is moved is deleted and inserted again in
    // ProseMirror, and the cursors in it are dropped, though in Loro they
    // are still in the block. They are found again in Loro once the change
    // is in the Loro document: after the sync plugin's "doc-changed"
    // transaction, whichever of the two plugins comes first. When they are
    // where the mapping put them, the mapped ones stay, and so does their
    // DOM.
    appendTransaction(transactions, _oldState, newState) {
      if (
        !transactions.some(
          (tr) => tr.getMeta(loroSyncPluginKey)?.type === "doc-changed",
        ) ||
        !hasOthers(newState, store)
      ) {
        return null;
      }
      const meta: CursorMeta = { relocate: true };
      return newState.tr
        .setMeta(pluginKey, meta)
        .setMeta("addToHistory", false);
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

      // What this editor last set as the local state. Several editors can
      // share a store, and only the one that has the focus sets it: an
      // editor clears a state only when it is its own.
      let own: Pick<CursorPresenceState, "anchor" | "focus"> | null = null;
      const isOwn = (state?: CursorPresenceState) =>
        own != null &&
        state != null &&
        cursorEq(state.anchor, own.anchor) &&
        cursorEq(state.focus, own.focus);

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
          own = { anchor, focus };
        } else if (current?.focus != null && isOwn(current)) {
          store.setLocal({});
          own = null;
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
          if (isOwn(store.getLocal())) {
            store.setLocal({});
          }
        },
      };
    },
  });

  return plugin;
};

function createDecorations(
  state: EditorState,
  loroState: LoroSyncPluginState | undefined,
  store: CursorPresenceStore,
  _plugin: Plugin<DecorationSet>,
  createSelection: (user: PeerID) => DecorationAttrs,
  createCursor: (user: PeerID) => Element,
): DecorationSet {
  const all = store.getAll();
  const d: Decoration[] = [];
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
    d.push(Decoration.widget(focus, createCursor(peer as PeerID), { peer }));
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
            { peer },
          ),
        );
      }
    }
  }

  const decorations = DecorationSet.create(state.doc, d);
  return decorations;
}

/** The meta of a transaction for the cursor plugin. */
type CursorMeta = { presenceUpdated?: boolean; relocate?: boolean };

/** Whether the store holds a cursor of someone else. */
function hasOthers(state: EditorState, store: CursorPresenceStore): boolean {
  const self = loroSyncPluginKey.getState(state)?.doc.peerIdStr;
  return Object.entries(store.getAll()).some(
    ([peer, cursor]) => peer !== self && cursor.focus != null,
  );
}

/** Whether two sets draw the same peers' cursors and selections, at the same places. */
function sameDecorations(a: DecorationSet, b: DecorationSet): boolean {
  const left = a.find();
  const right = b.find();
  return (
    left.length === right.length &&
    left.every(
      (one, i) =>
        one.from === right[i].from &&
        one.to === right[i].to &&
        one.spec.peer === right[i].spec.peer,
    )
  );
}

/**
 * The two ends of a selection as Loro cursors, as presence sends them:
 * undefined for an end the Loro document has no cursor for (an error may be
 * logged). Each end is bound as presence binds a caret: to the character
 * after it where there is one, so what is typed right after the selection's
 * end goes before that cursor. For an empty selection `focus` is `anchor`,
 * the same object: the caller frees each cursor once. The editor and the
 * Loro document must agree when this is called. `locateCursor` finds them
 * again.
 */
export function convertPmSelectionToCursors(
  pmRootNode: Node,
  selection: Selection,
  loroState: LoroSyncPluginState,
): { anchor: Cursor | undefined; focus: Cursor | undefined } {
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

export function stableCaretAt(
  pmRootNode: Node,
  anchor: number,
  doc: LoroDocType,
  mapping: LoroNodeMapping,
  bindTo: "before" | "after" = "before",
): StableCaret {
  const pos = pmRootNode.resolve(anchor);
  const nodeParent = pos.node(pos.depth);

  const loroId = containerOfNodeAt(pos, doc, mapping);
  if (loroId != null && !nodeParent.inlineContent && !nodeParent.isLeaf) {
    const kids = readKids(doc.getContainerById(loroId), true, mapping);
    if (kids instanceof TreeKids) {
      return { cursor: gapCursorAt(pos, loroId, doc, mapping) };
    }
  }
  const children = loroId ? childrenOf(doc.getContainerById(loroId)) : null;
  if (!children) {
    return {};
  }

  return {
    cursor: cursorInChildren(children, nodeParent, pos, mapping, bindTo),
    block:
      nodeParent.inlineContent && pos.parentOffset === 0 ? loroId : undefined,
  };
}

/** The list of children of a node's container, read without writing. */
function childrenOf(container: unknown): LoroList | null {
  const children =
    container instanceof LoroMap ? container.get(CHILDREN_KEY) : null;
  return children instanceof LoroList ? children : null;
}

/** The container a node was last tied to. */
function tiedContainer(
  node: Node,
  mapping: LoroNodeMapping,
): ContainerID | undefined {
  return (
    WEAK_NODE_TO_LORO_CONTAINER_MAPPING.get(node) ?? getByValue(mapping, node)
  );
}

/**
 * The container of the parent of `$pos`, found down its path from the root.
 *
 * A node can be at more than one place in the document as the very same
 * object: ProseMirror's copy-drag keeps whole blocks as they are, and so can
 * a command that duplicates a block. Each place has its own container, and the
 * node itself is tied only to the last one that was written. So at each
 * level, the node's container is taken from its place among the children of
 * its parent's container.
 */
function containerOfNodeAt(
  $pos: ResolvedPos,
  doc: LoroDocType,
  mapping: LoroNodeMapping,
): ContainerID | undefined {
  let id = WEAK_NODE_TO_LORO_CONTAINER_MAPPING.get($pos.node(0));
  if (id == null) {
    return tiedContainer($pos.parent, mapping);
  }
  for (let d = 0; d < $pos.depth && id != null; d++) {
    id = childContainer(id, $pos.node(d), $pos.index(d), doc, mapping);
  }
  return id;
}

/** The container of child `index` of `parent`, whose container is `parentId`. */
function childContainer(
  parentId: ContainerID,
  parent: Node,
  index: number,
  doc: LoroDocType,
  mapping: LoroNodeMapping,
): ContainerID | undefined {
  const child = parent.child(index);
  const list = readKids(
    doc.getContainerById(parentId),
    !parent.inlineContent && !parent.isLeaf,
    mapping,
  );
  // The children the editor shows: without those this schema cannot show.
  const shown = list != null ? new ChildList(list, mapping) : null;
  // Usually each child of a block has the container at the same index.
  if (shown != null && parent.childCount === shown.length) {
    const item = shown.get(index);
    if (item != null && mapping.get(item.id) === child) {
      return item.id;
    }
  }
  // Where the node was completed for the schema: a node at one place is
  // known by its container, if that container is under this parent.
  let copies = 0;
  let before = 0;
  parent.forEach((node, _offset, i) => {
    if (node === child) {
      copies++;
      before += i < index ? 1 : 0;
    }
  });
  const tied = tiedContainer(child, mapping);
  if (
    copies === 1 &&
    tied != null &&
    parentNodeId(doc.getContainerById(tied)) === parentId
  ) {
    return tied;
  }
  // A node at several places: the containers of this parent that hold it are
  // its places, in order.
  for (const item of shown?.toArray() ?? []) {
    if (mapping.get(item.id) === child && before-- === 0) {
      return item.id;
    }
  }
  // Last resort, the container the node was last tied to: a caret bound
  // there is better than none.
  return tied;
}

/** The container of the node that holds the node of `container`. */
function parentNodeId(container: unknown): ContainerID | undefined {
  if (!(container instanceof LoroMap)) {
    return undefined;
  }
  const above = ownerOf(container);
  // In a list of children, which the node above holds; or right under it.
  return above instanceof LoroList
    ? (above.parent()?.id as ContainerID | undefined)
    : above?.id;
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
  // The children the editor shows: those it does not show take no room.
  const shown = new ChildList(children, mapping);
  if (!nodeParent.inlineContent) {
    // Between two blocks.
    return children.getCursor(
      shown.indexInList(Math.min(pos.index(), shown.length)),
    );
  }

  // A block can hold more than one LoroText: text around an inline node, or
  // the texts two people created in the same empty block.
  // Right after an inline node, the caret is bound to the node, on its right
  // side: what someone else types there lands after the caret.
  const afterNode = (i: number): Cursor | undefined =>
    bindTo === "before" && i > 0 && !(shown.get(i - 1) instanceof LoroText)
      ? children.getCursor(shown.indexInList(i - 1), 1)
      : undefined;
  let consumed = 0;
  for (let i = 0; i < shown.length; i++) {
    const child = shown.get(i)!;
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
        return (
          afterNode(i) ??
          (child.length > 0 ? child.getCursor(0, -1) : child.getCursor(0))
        );
      }
      consumed += child.length;
    } else {
      if (pos.parentOffset <= consumed) {
        // This happens when user selects an image or a horizontal rule
        return afterNode(i) ?? children.getCursor(shown.indexInList(i));
      }
      consumed += sizeOfMapped(mapping.get(child.id));
    }
  }

  // This is a new line, or the end of the block: use the list cursor.
  return afterNode(shown.length) ?? children.getCursor(children.length);
}

/**
 * Where a cursor is in the ProseMirror document that `mapping` describes.
 * `exact` is false when what the cursor was bound to is gone (its character
 * or its whole block was deleted): the position is then Loro's best guess.
 * `rootId` is the container the editor is bound to (the plugin state's
 * `containerId`), as the plugins pass it; without it, the document's root map
 * (the plugin's default binding). The position is in the document the
 * binding last wrote, which may be ahead of a given state: check it against
 * that state's size. A node the editor filled in where Loro has none (a
 * paragraph after a heading that starts a list item) takes no room in the
 * count: a position after it, in the same parent, is short by its size.
 */
export function locateCursor(
  cursor: Cursor,
  doc: LoroDocType,
  mapping: LoroNodeMapping,
  rootId?: ContainerID,
): { pos: number; exact: boolean } | null {
  const between = locateGapCursor(cursor, doc, mapping, rootId);
  if (between !== undefined) {
    return between == null ? null : { pos: between, exact: true };
  }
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
  return { pos, exact: found.update === undefined };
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
  if ((root as LoroMap<Record<string, unknown>>).get(TREE_KEY) != null) {
    return positionInTree(containerId, index, doc, mapping, root);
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
    const list = childrenOf(map);
    if (!list) {
      return null;
    }
    const at = path[step + 1];
    // The cursor is in this list, or in the text or the node at `at`. The
    // children the editor does not show take no room.
    const shown = new ChildList(list, mapping);
    const upTo = shown.indexInView(typeof at === "number" ? at : index);
    let offset = 0;
    const held = typeof at === "number" ? list.get(at) : undefined;
    const inRow =
      held instanceof LoroMap
        ? offsetInArrangedRow(node, held.id, mapping)
        : undefined;
    if (inRow !== undefined) {
      // A row drawn in its header's order: its cells are not in Loro's.
      offset = inRow;
    } else if (node.inlineContent || node.childCount !== shown.length) {
      const end = Math.min(upTo, shown.length);
      for (let i = 0; i < end; i++) {
        const item = shown.get(i);
        if (item instanceof LoroText) {
          offset += item.length;
        } else if (item != null) {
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

/** The size of the first `upTo` children that a node's container shows. */
function offsetOf(
  node: Node,
  shown: ChildList,
  items: (LoroMap | LoroText)[],
  upTo: number,
  mapping: LoroNodeMapping,
): number {
  let offset = 0;
  if (node.inlineContent || node.childCount !== shown.length) {
    for (let i = 0; i < Math.min(upTo, items.length); i++) {
      const item = items[i];
      offset +=
        item instanceof LoroText
          ? item.length
          : sizeOfMapped(mapping.get(item.id));
    }
  } else {
    for (let i = 0; i < Math.min(upTo, node.childCount); i++) {
      offset += node.child(i).nodeSize;
    }
  }
  return offset;
}

/**
 * `positionInContainer` for a document whose blocks are in a tree. The path
 * that Loro gives for a container says nothing of the blocks above it, so it
 * is found from the container up to the root, then followed down. With
 * `inBlocks`, the container is a node's and `index` is a place among the
 * blocks under it, as Loro has them: the position between two blocks.
 */
function positionInTree(
  containerId: ContainerID,
  index: number,
  doc: LoroDocType,
  mapping: LoroNodeMapping,
  root: LoroMap,
  inBlocks = false,
): number | null {
  type Step = LoroMap | LoroText | LoroList;
  const chain: Step[] = [];
  let at = doc.getContainerById(containerId) as Step | undefined;
  while (at != null && at.id !== root.id) {
    chain.unshift(at);
    at = ownerOf(at) as Step | undefined;
  }
  if (at == null) {
    return null;
  }

  let map: LoroMap = root;
  let node = mapping.get(map.id);
  let start = 0;
  for (let step = 0; step < chain.length; step++) {
    if (node == null || Array.isArray(node)) {
      return null;
    }
    let target: Step = chain[step];
    const kids = readKids(map, !node.inlineContent && !node.isLeaf, mapping);
    if (kids == null) {
      return null;
    }
    const shown = new ChildList(kids, mapping);
    const items = shown.toArray();
    let upTo: number;
    if (target instanceof LoroList) {
      if (step === chain.length - 1) {
        // The cursor is in the list itself.
        upTo = shown.indexInView(index);
        target = map;
      } else {
        target = chain[++step];
        upTo = items.findIndex((item) => item.id === target.id);
      }
    } else {
      upTo = items.findIndex((item) => item.id === target.id);
    }
    if (upTo < 0) {
      return null;
    }
    // A row drawn in its header's order: its cells are not in Loro's.
    const offset =
      (target instanceof LoroMap && target !== map
        ? offsetInArrangedRow(node, target.id, mapping)
        : undefined) ?? offsetOf(node, shown, items, upTo, mapping);
    if (target === map) {
      return start + offset;
    }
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
  if (node == null || Array.isArray(node)) {
    return null;
  }
  if (!inBlocks) {
    return start;
  }
  const kids = readKids(map, !node.inlineContent && !node.isLeaf, mapping);
  if (!(kids instanceof TreeKids)) {
    return null;
  }
  const shown = new ChildList(kids, mapping);
  const upTo = shown.indexInView(Math.min(index, kids.length));
  return start + offsetOf(node, shown, shown.toArray(), upTo, mapping);
}

// A place between two blocks of a tree. Loro has no cursor for a place in a
// tree, so it is said by the block next to it: before the block that follows
// it, after the last block of a parent, or at the start of a parent with no
// block. It travels as a Loro `Cursor`, as other carets do, through the
// stores of presence and Loro's UndoManager: one bound to a list that no
// document has, whose name says the place. Such a cursor is read here and
// never given to `getCursorPos`, which would create that list.
const GAP = "loro-prosemirror:gap:";
type GapSide = "before" | "after" | "start";
type Gap = { block: ContainerID; side: GapSide };

/**
 * Makes the cursors of `gapCursor`: never synced, nor written to. Made when
 * first used and not when this module is loaded: an application may start
 * Loro's WASM after it loads the module, and a document built before that
 * throws.
 */
let gapLists: LoroDoc | undefined;
let gapCount = 0;

function gapCursor(block: ContainerID, side: GapSide): Cursor | undefined {
  // Each place names a list of its own: start again now and then, so that
  // they do not pile up.
  if (gapLists == null || ++gapCount > 1000) {
    gapLists = new LoroDoc();
    gapCount = 0;
  }
  return gapLists
    .getList(`${GAP}${side}:${block}`)
    .getCursor(0, side === "after" ? 1 : -1);
}

/** The place between blocks that a cursor of `gapCursor` says, if it is one. */
export function readGap(cursor: Cursor): Gap | null {
  const id = cursor.containerId();
  const head = `cid:root-${GAP}`;
  if (!id.startsWith(head) || !id.endsWith(":List")) {
    return null;
  }
  const rest = id.slice(head.length, -":List".length);
  const colon = rest.indexOf(":");
  const side = rest.slice(0, colon);
  if (side !== "before" && side !== "after" && side !== "start") {
    return null;
  }
  return { block: rest.slice(colon + 1) as ContainerID, side };
}

/** Where a place between blocks is, or null when its block is gone. */
function locateGap(
  gap: Gap,
  doc: LoroDocType,
  mapping: LoroNodeMapping,
  rootId?: ContainerID,
): number | null {
  const root = rootId ? doc.getContainerById(rootId) : doc.getMap(ROOT_DOC_KEY);
  if (!(root instanceof LoroMap)) {
    return null;
  }
  let block: unknown;
  try {
    block = doc.getContainerById(gap.block);
  } catch {
    return null;
  }
  if (!(block instanceof LoroMap)) {
    return null;
  }
  if (gap.side === "start") {
    return positionInTree(block.id, 0, doc, mapping, root, true);
  }
  const owner = ownerOf(block);
  if (!(owner instanceof LoroMap)) {
    return null;
  }
  const kids = readKids(owner, true, mapping);
  if (!(kids instanceof TreeKids)) {
    return null;
  }
  const index = kids.toArray().findIndex((one) => one.id === block.id);
  if (index < 0) {
    return null;
  }
  return positionInTree(
    owner.id,
    index + (gap.side === "after" ? 1 : 0),
    doc,
    mapping,
    root,
    true,
  );
}

/**
 * The place between the blocks of a tree that `pos` is at: `pos` is not in
 * a textblock, and `parentId` is the container of its parent.
 */
function gapCursorAt(
  pos: ResolvedPos,
  parentId: ContainerID,
  doc: LoroDocType,
  mapping: LoroNodeMapping,
): Cursor | undefined {
  const parent = pos.parent;
  const index = pos.index();
  if (index < parent.childCount) {
    const next = childContainer(parentId, parent, index, doc, mapping);
    return next != null ? gapCursor(next, "before") : undefined;
  }
  if (index > 0) {
    const last = childContainer(parentId, parent, index - 1, doc, mapping);
    return last != null ? gapCursor(last, "after") : undefined;
  }
  return gapCursor(parentId, "start");
}

/** The position right after a block of a tree, or null when it is gone. */
export function positionAfterBlock(
  block: ContainerID,
  doc: LoroDocType,
  mapping: LoroNodeMapping,
  rootId?: ContainerID,
): number | null {
  return locateGap({ block, side: "after" }, doc, mapping, rootId);
}

/** The position of a place between blocks, for a document of `rootId`. */
export function locateGapCursor(
  cursor: Cursor,
  doc: LoroDocType,
  mapping: LoroNodeMapping,
  rootId?: ContainerID,
): number | null | undefined {
  const gap = readGap(cursor);
  return gap == null ? undefined : locateGap(gap, doc, mapping, rootId);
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
