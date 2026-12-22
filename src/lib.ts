import { simpleDiffStringWithCursor } from "lib0/diff";
import { equalityDeep } from "lib0/function";
import {
  type ContainerID,
  type Delta,
  isContainer,
  LoroDoc,
  type LoroEventBatch,
  LoroList,
  LoroMap,
  LoroText,
  LoroTree,
  type LoroTreeNode,
  type TreeID,
  type Value,
} from "loro-crdt";
import {
  type Attrs,
  Mark,
  Node,
  type NodeType,
  Schema,
} from "prosemirror-model";
import { type EditorState, TextSelection } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";

export type LoroChildrenListType = LoroList<
  LoroMap<LoroNodeContainerType> | LoroText
>;
export type LoroNodeContainerType = {
  [CHILDREN_KEY]: LoroChildrenListType;
  [ATTRIBUTES_KEY]: LoroMap;
  [NODE_NAME_KEY]: string;
};

/**
 * Where the binding keeps the blocks of a node that holds blocks, when it
 * has to create that place: a plain list (the default), or a Loro tree in
 * which each block is a node. In a tree a block that is moved, indented or
 * wrapped stays the same node, with what someone else is typing in it at that
 * moment. A document that already has one of the two is read and written as
 * it is. The children of a textblock are a plain list in both.
 */
let blockStore: "list" | "tree" = "list";

export function setBlockStore(kind: "list" | "tree"): void {
  blockStore = kind;
}

export function getBlockStore(): "list" | "tree" {
  return blockStore;
}

/**
 * Where the binding writes an inline node that holds nothing, such as a
 * mention or a line break: a container of its own between the LoroTexts of
 * its block (`"map"`, the default), or one character of the block's
 * LoroText (`"text"`), `INLINE_NODE_CHAR`, styled with `INLINE_NODE_KEY`.
 *
 * In a map the node cuts the text in two LoroTexts: inserted inside a text,
 * the text after it moves to a new LoroText, and what someone else is typing
 * there at that moment stays before the node. A mark on the node is not
 * stored. In the text neither happens: the node is one character among the
 * others, with its marks as theirs. Both forms are read whatever is set.
 */
let inlineStore: "map" | "text" = "map";

export function setInlineStore(kind: "map" | "text"): void {
  inlineStore = kind;
}

export function getInlineStore(): "map" | "text" {
  return inlineStore;
}

/** The character that stands for an inline node kept in a LoroText. */
export const INLINE_NODE_CHAR = "￼";
/**
 * The style that makes `INLINE_NODE_CHAR` an inline node: its value is the
 * node's type and attributes, `{ type, attrs }`. Styled `expand: "none"`,
 * so that nothing typed beside the node takes it.
 */
export const INLINE_NODE_KEY = "inlineNode";

/** Whether a node is written as a character of its block's text. */
const inText = (node: Node): boolean =>
  inlineStore === "text" && node.isInline && node.isLeaf && !node.isText;

/** Text, or an inline node kept in the text: one run of a LoroText. */
const isRunPiece = (node: Node): boolean => node.isText || inText(node);

/** A node of a run as a LoroText holds it: its text and its styles. */
function pieceOf(node: Node): {
  insert: string;
  attributes: { [key: string]: Attrs };
} {
  const attributes = nodeMarksToAttributes(node.marks);
  if (node.isText) {
    return { insert: node.text!, attributes };
  }
  attributes[INLINE_NODE_KEY] = { type: node.type.name, attrs: node.attrs };
  return { insert: INLINE_NODE_CHAR, attributes };
}

/** A node of a run as text: its text, or the character of an inline node. */
const insertOf = (node: Node): string =>
  node.isText ? node.text! : INLINE_NODE_CHAR;

/** Whether a node holds blocks: its children are then blocks of their own. */
const holdsBlocks = (of: { inlineContent: boolean; isLeaf: boolean }) =>
  !of.inlineContent && !of.isLeaf;

/** The tree node whose data is the map with this id. */
const treeIdOf = (id: ContainerID): TreeID =>
  id.slice("cid:".length, id.lastIndexOf(":")) as TreeID;

/** The key, in the tables kept per list, of the blocks under a map. */
const kidsIdOf = (owner: ContainerID): ContainerID =>
  `${owner}/blocks` as ContainerID;

/** Where a change took the positions of the document it was made on. */
export type PositionMap = {
  mapResult(pos: number, assoc?: number): { pos: number; deleted: boolean };
};

/**
 * One change being written to a tree, from the editor's document.
 */
type TreeWrite = {
  mapping: LoroNodeMapping;
  /**
   * The positions, before the change, of the blocks of the page as it was,
   * read from the document as it was: see `keepCopies`.
   */
  placesBefore(): Map<ContainerID, number>;
  /** Where the change took each position, when the editor says. */
  steps: PositionMap | undefined;
  /**
   * The blocks of the new document that are the very nodes the mapping had
   * for a container before this change: nothing in them changed. Only the
   * outermost ones, each with the number of places it has in the document:
   * more than one after a copy.
   */
  wanted(): Map<Node, number>;
  /** How many places a block has in the new document, at any depth. */
  placesOf(child: Node): number;
  /**
   * The nodes this change gave a container, or gave to a container that had
   * another node. Such a node met again is the same node used at a second
   * place, not a block that was there.
   */
  fresh: Set<Node>;
  /**
   * The nodes that had a container before this change and whose container
   * this change gave to another node: still blocks that were there, though
   * the mapping no longer says so.
   */
  taken: Set<Node>;
  /**
   * Above zero while a node that has a container elsewhere is written into
   * another one: that is a second place of the node, written whole, and
   * nothing under it takes a block from another parent.
   */
  copying: number;
  /** The containers that already have their place in the new document. */
  placed: Set<ContainerID>;
  /**
   * Blocks to delete once every block that stays has its place. Loro cannot
   * move a deleted node, nor one under a deleted node, back to the page.
   */
  doomed: Map<ContainerID, LoroTree>;
  /** Blocks left alone under their old parent, for another parent to take. */
  leaving: Map<ContainerID, LoroTree>;
  /**
   * The blocks written new, in document order, for a node that had a block
   * elsewhere: see `keepCopies`.
   */
  copies: { node: Node; id: ContainerID; tree: LoroTree }[];
  /**
   * The node each block held that the comparison of its parent deleted in
   * this change: the mapping forgets it at once, and it is still in the tree
   * until the change is written.
   */
  removed: Map<ContainerID, Node>;
};
let WRITE: TreeWrite | null = null;

/**
 * The blocks under each parent of a tree, for each mapping, as last read:
 * reading them makes one object for each. Dropped with the ids in `CHILD_IDS`,
 * by `forgetKids`.
 */
const TREE_KIDS = new WeakMap<
  LoroNodeMapping,
  Map<ContainerID, LoroTreeNode[]>
>();

/** The blocks under `owner` changed: read them again. */
function forgetKids(mapping: LoroNodeMapping, owner: ContainerID): void {
  const id = kidsIdOf(owner);
  CHILD_IDS.get(mapping)?.delete(id);
  TREE_KIDS.get(mapping)?.delete(id);
}

/**
 * The blocks under a block, or under the root, in a Loro tree: what a list
 * of children is for the rest of the binding. Blocks that are to be deleted
 * or that another parent takes are not in it.
 */
export class TreeKids {
  readonly id: ContainerID;
  private view: LoroTreeNode[];

  constructor(
    readonly tree: LoroTree,
    readonly parent: TreeID | undefined,
    private readonly owner: ContainerID,
    hide?: ReadonlySet<ContainerID>,
    private readonly mapping?: LoroNodeMapping,
  ) {
    this.id = kidsIdOf(owner);
    const all = this.raw();
    const none =
      (hide == null || hide.size === 0) &&
      (WRITE == null || (WRITE.doomed.size === 0 && WRITE.leaving.size === 0));
    this.view = none
      ? all.slice()
      : all.filter(
          (node) =>
            !(hide?.has(node.data.id) ?? false) &&
            !(WRITE?.doomed.has(node.data.id) ?? false) &&
            !(WRITE?.leaving.has(node.data.id) ?? false),
        );
  }

  /** Every block under the parent, those not in the view too. */
  raw(): LoroTreeNode[] {
    const kept =
      this.mapping != null ? tableOf(TREE_KIDS, this.mapping) : undefined;
    let all = kept?.get(this.id);
    if (all == null) {
      all =
        this.parent == null
          ? this.tree.roots()
          : (this.tree.getNodeByID(this.parent)?.children() ?? []);
      kept?.set(this.id, all);
    }
    return all;
  }

  private changed(): void {
    if (this.mapping != null) {
      TREE_KIDS.get(this.mapping)?.delete(this.id);
    }
  }

  get length(): number {
    return this.view.length;
  }

  get(index: number): LoroMap<LoroNodeContainerType> | undefined {
    return this.view[index]?.data as LoroMap<LoroNodeContainerType> | undefined;
  }

  toArray(): LoroMap<LoroNodeContainerType>[] {
    return this.view.map((node) => node.data as LoroMap<LoroNodeContainerType>);
  }

  /** The place in the tree of what is inserted at `index` of the view. */
  private treeIndex(index: number): number | undefined {
    if (index < this.view.length) {
      return this.view[index].index();
    }
    const last = this.view[this.view.length - 1];
    const after = last?.index();
    return after == null ? undefined : after + 1;
  }

  insertContainer<C extends LoroMap | LoroText>(index: number, _child: C): C {
    const node = this.tree.createNode(this.parent, this.treeIndex(index));
    this.changed();
    this.view.splice(index, 0, node);
    return node.data as unknown as C;
  }

  /** A block that was elsewhere in the tree comes here, at `index` of the view. */
  adopt(index: number, node: LoroTreeNode): void {
    this.tree.move(node.id, this.parent, this.treeIndex(index));
    this.changed();
    this.view.splice(index, 0, node);
  }

  /** Whether the block `id` is still under this parent: another may have taken it. */
  holds(id: ContainerID): boolean {
    try {
      return this.tree.getNodeByID(treeIdOf(id))?.parent()?.id === this.parent;
    } catch {
      // A block that is deleted.
      return true;
    }
  }

  delete(index: number, count: number): void {
    for (const node of this.view.splice(index, count)) {
      // One that another parent took meanwhile is no longer here.
      let here = true;
      try {
        here = node.parent()?.id === this.parent;
      } catch {
        // A block that is deleted.
      }
      if (!here) {
        this.changed();
        continue;
      }
      if (WRITE != null) {
        WRITE.doomed.set(node.data.id, this.tree);
      } else {
        this.tree.delete(node.id);
        this.changed();
      }
    }
  }
}

/** What holds the children of a node: a list, or the blocks of a tree. */
export type Kids = LoroChildrenListType | TreeKids;

export function isKids(value: unknown): value is Kids {
  return value instanceof LoroList || value instanceof TreeKids;
}

/** The key under which the root keeps the tree of its blocks. */
export const TREE_KEY = "tree";

/**
 * The tree of blocks that `container` is the data of a node of, if any. A
 * tree of blocks is the one that the root node of an editor's document keeps
 * under `TREE_KEY`: a map can also be the data of a node of a tree of the
 * app's own, such as a tree of pages, and its blocks are then not nodes of
 * that tree.
 */
function blockTreeAbove(container: { parent(): unknown }): LoroTree | null {
  const above = container.parent();
  if (!(above instanceof LoroTree)) {
    return null;
  }
  const holder: unknown = above.parent();
  if (!(holder instanceof LoroMap)) {
    return null;
  }
  // The holder is a node of the editor's document: an app can keep a tree
  // of its own under the same key of a map of its own.
  if (typeof holder.get(NODE_NAME_KEY) !== "string") {
    return null;
  }
  const kept: unknown = holder.get(TREE_KEY);
  return kept instanceof LoroTree && kept.id === above.id ? above : null;
}

/**
 * How many random bytes end the fractional index of each block. Without any,
 * blocks that two people put at one place at one time get the same index.
 * Loro cannot put a block between two of one index without moving the second
 * as well, whoever wrote it, to an index that its author may just have given
 * the block after it. Which of those two comes first then goes by which was
 * moved last: the change could turn them around, and so could its undo or
 * its redo.
 *
 * Loro draws the bytes from a generator seeded with the peer id: they differ
 * between people, and are the same each time one peer id makes the same
 * changes. Before loro-crdt 1.19.0 they were the same for everyone.
 *
 * Blocks that have one index already, from before this or from a client
 * without it, keep it, and can still be turned around.
 */
const INDEX_JITTER = 2;

/** `tree`, a tree of blocks, set to give its blocks indexes of their own. */
function spread(tree: LoroTree): LoroTree {
  // Kept by the document, not stored in it: set each time a page is read.
  tree.enableFractionalIndex(INDEX_JITTER);
  return tree;
}

/**
 * The tree that holds the blocks under `obj`, if they are in one: `obj` is
 * the data of a node of that tree, or the map that holds the tree.
 */
function treeUnder(
  obj: LoroMap,
  create: boolean,
): { tree: LoroTree; parent: TreeID | undefined } | null {
  const above = blockTreeAbove(obj);
  if (above != null) {
    return { tree: above, parent: treeIdOf(obj.id) };
  }
  const own: unknown = obj.get(TREE_KEY);
  if (own instanceof LoroTree) {
    // Only the tree of a node of the editor's document: a map of the app's
    // own, as in a block's attributes, can keep a tree under the same key.
    const ours = typeof obj.get(NODE_NAME_KEY) === "string";
    return { tree: ours ? spread(own) : own, parent: undefined };
  }
  // Only for a page with no blocks yet: one that keeps them in lists stays
  // as it is, down to the blocks added to it.
  if (
    create &&
    blockStore === "tree" &&
    !(obj.parent() instanceof LoroList) &&
    !(obj.get(CHILDREN_KEY) instanceof LoroList)
  ) {
    return {
      tree: spread(obj.setContainer(TREE_KEY, new LoroTree())),
      parent: undefined,
    };
  }
  return null;
}

/**
 * The logical parent of a container: for the data of a tree node, the data
 * of the node above it, or the map that holds the tree. Undefined for a
 * block that is deleted.
 */
export function ownerOf(container: {
  id: ContainerID;
  parent(): unknown;
}): LoroContainer | undefined {
  const above = blockTreeAbove(container);
  if (above == null) {
    return container.parent() as LoroContainer | undefined;
  }
  try {
    const id = treeIdOf(container.id);
    if (above.isNodeDeleted(id)) {
      return undefined;
    }
    const up = above.getNodeByID(id)?.parent();
    return (up != null ? up.data : above.parent()) as LoroContainer | undefined;
  } catch {
    return undefined;
  }
}

/** The children of a node's container, read without writing. */
export function readKids(
  obj: unknown,
  blocks: boolean,
  mapping?: LoroNodeMapping,
): Kids | null {
  if (!(obj instanceof LoroMap)) {
    return null;
  }
  const list: unknown = obj.get(CHILDREN_KEY);
  if (list instanceof LoroList) {
    return list as LoroChildrenListType;
  }
  const under = blocks ? treeUnder(obj, false) : null;
  return under != null
    ? new TreeKids(under.tree, under.parent, obj.id, undefined, mapping)
    : null;
}

export type LoroDocType = LoroDoc<{
  doc: LoroMap<LoroNodeContainerType>;
  data: LoroMap;
}>;
export type LoroNode = LoroMap<LoroNodeContainerType>;
export type LoroContainer =
  LoroChildrenListType | LoroMap<LoroNodeContainerType> | LoroText | LoroTree;
export type LoroType = LoroContainer | Value;

// Mapping from a Loro Container ID to a ProseMirror non-text node
// or to the children of a ProseMirror text node.
//
// - For an non-text, it will be a LoroMap mapping to a Node
// - For a text, it will be a LoroText mapping to several Nodes.
//   (PM stores rich text as arrays of text nodes, each one with its marks,
//   and that's why we have some conversion utilities between both)
//
// So ContainerID should always be of a LoroMap or a LoroText.
// Anything else is considered an error.
//
// A PM non-text node, it has attributes and children, which represents as a
// LoroMap with a `"attributes": LoroMap` and a `"children": LoroList` inside
// of it. Both that attributes and children are just part of the parent LoroMap
// structure, which is mapped to an actual node.
//
// See also: https://prosemirror.net/docs/guide/#doc.data_structures
export type LoroNodeMapping = Map<ContainerID, Node | Node[]>;

export const ROOT_DOC_KEY = "doc";
export const ATTRIBUTES_KEY = "attributes";
export const CHILDREN_KEY = "children";
export const NODE_NAME_KEY = "nodeName";
/**
 * Maps PM non-text nodes to their corresponding Loro Container IDs.
 */
export const WEAK_NODE_TO_LORO_CONTAINER_MAPPING = new WeakMap<
  Node,
  ContainerID
>();

/**
 * Write the editor's document to Loro. Content of Loro that the schema cannot
 * show is kept only where `mapping` built it: pass the mapping the editor was
 * built with, not a new one.
 */
export function updateLoroToPmState(
  doc: LoroDocType,
  mapping: LoroNodeMapping,
  editorState: EditorState,
  containerId?: ContainerID,
  /** Blocks the change took from one place and put at another. */
  moved: ReadonlySet<Node> = NOTHING_MOVED,
  /** Where the change took each position of the document before it. */
  steps?: PositionMap,
) {
  const node = editorState.doc;
  const map = containerId
    ? (doc.getContainerById(containerId) as LoroMap<LoroNodeContainerType>)
    : doc.getMap(ROOT_DOC_KEY);

  let isInit = false;
  if (map.get("nodeName") == null) {
    doc.commit();
    isInit = true;
    map.set("nodeName", node.type.name);
  }

  const hint = localChangeHint(editorState, mapping, map);
  if (mapping.get(map.id) !== node && treeUnder(map, true) != null) {
    writeToTree(map, node, mapping, hint, moved, steps);
  } else {
    updateLoroMap(map, node, mapping, hint, moved);
  }
  if (isInit) {
    doc.commit({ origin: "sys:init" });
  } else {
    doc.commit({ origin: "loroSyncPlugin" });
  }
}

/**
 * Every container that a node which had more than one was given: a node can
 * be on the page at several places, as after a copy, with a container at
 * each, and `WEAK_NODE_TO_LORO_CONTAINER_MAPPING` holds only the last.
 */
const OTHER_CONTAINERS = new WeakMap<Node, Set<ContainerID>>();

/** `node` is now what the container `id` holds. */
function rememberContainer(node: Node, id: ContainerID): void {
  const last = WEAK_NODE_TO_LORO_CONTAINER_MAPPING.get(node);
  if (last != null && last !== id) {
    let all = OTHER_CONTAINERS.get(node);
    if (all == null) {
      all = new Set([last]);
      OTHER_CONTAINERS.set(node, all);
    }
    all.add(id);
  }
  WEAK_NODE_TO_LORO_CONTAINER_MAPPING.set(node, id);
}

/**
 * Whether `node` is the very node the mapping has for a live container, and
 * which: the last one it was given if that still holds it, or else another
 * that does and that `skip` does not refuse.
 */
function knownContainer(
  node: Node,
  mapping: LoroNodeMapping,
  skip?: (id: ContainerID) => boolean,
): ContainerID | undefined {
  const id = WEAK_NODE_TO_LORO_CONTAINER_MAPPING.get(node);
  const holds = id != null && mapping.get(id) === node;
  if (holds && !(skip?.(id) ?? false)) {
    return id;
  }
  const others = OTHER_CONTAINERS.get(node);
  if (others != null) {
    for (const other of others) {
      if (mapping.get(other) === node && !(skip?.(other) ?? false)) {
        if (!holds) {
          // The last one it was given holds another node by now.
          WEAK_NODE_TO_LORO_CONTAINER_MAPPING.set(node, other);
        }
        return other;
      }
    }
  }
  return undefined;
}

/**
 * The same, for a container the node had before the change being written:
 * a block that was on the page, and not a node this change wrote already.
 */
function knownBefore(
  node: Node,
  mapping: LoroNodeMapping,
  skip?: (id: ContainerID) => boolean,
): ContainerID | undefined {
  return WRITE != null && WRITE.fresh.has(node)
    ? undefined
    : knownContainer(node, mapping, skip);
}

/**
 * Writes the editor's document to a tree. Blocks that are still on the page
 * as the same nodes keep their tree nodes wherever they went: they are moved,
 * and what is no longer on the page is deleted last.
 */
function writeToTree(
  map: LoroNode,
  node: Node,
  mapping: LoroNodeMapping,
  hint: LocalChangeHint | null,
  moved: ReadonlySet<Node>,
  steps: PositionMap | undefined,
) {
  const page = mapping.get(map.id);
  // Where each block of a node at more than one place was, for `keepCopies`:
  // read now, before the write changes the tree. A fork of the document
  // made later would commit the half of the write done by then.
  const before =
    page != null && !Array.isArray(page) && atSeveralPlaces(page)
      ? blockPositions(map, page, () => false)
      : new Map<ContainerID, number>();
  // Read only by a change that moves a block or wraps one: typing does not.
  let found: Map<Node, number> | null = null;
  // Read only for a node that has more than one block.
  let everywhere: Map<Node, number> | null = null;
  const wanted = () => {
    if (found == null) {
      found = new Map<Node, number>();
      collect(node, found);
    }
    return found;
  };
  const collect = (parent: Node, into: Map<Node, number>) => {
    parent.forEach((child) => {
      if (child.isInline) {
        return;
      }
      if (knownBefore(child, mapping) != null || write.taken.has(child)) {
        into.set(child, (into.get(child) ?? 0) + 1);
      } else if (holdsBlocks(child)) {
        collect(child, into);
      }
    });
  };
  const write: TreeWrite = {
    mapping,
    steps,
    placesBefore: () => before,
    wanted,
    placesOf: (child) => {
      if (everywhere == null) {
        const all = new Map<Node, number>();
        node.descendants((inner) => {
          if (inner.isInline) {
            return false;
          }
          all.set(inner, (all.get(inner) ?? 0) + 1);
          return true;
        });
        everywhere = all;
      }
      return everywhere.get(child) ?? 0;
    },
    fresh: new Set(),
    taken: new Set(),
    copying: 0,
    placed: new Set(),
    doomed: new Map(),
    leaving: new Map(),
    copies: [],
    removed: new Map(),
  };
  WRITE = write;
  try {
    updateLoroMap(map, node, mapping, hint, moved);
  } finally {
    WRITE = null;
    keepCopies(write, map, node, mapping);
    for (const [id, tree] of [...write.leaving, ...write.doomed]) {
      // A block that got its place and that the comparison then removed
      // is no longer on the page: a node that was at two places has two
      // containers, and the one kept is not always the one given a place.
      if (write.placed.has(id) && !write.doomed.has(id)) {
        continue;
      }
      const target = treeIdOf(id);
      mapping.delete(id);
      try {
        const above = tree.getNodeByID(target)?.parent();
        forgetKids(mapping, (above?.data ?? tree.parent()!).id);
        if (!tree.isNodeDeleted(target)) {
          tree.delete(target);
        }
      } catch {
        // Already gone, with a block above it.
      }
    }
  }
}

/** Whether a block node of `page` is at more than one place in it. */
function atSeveralPlaces(page: Node): boolean {
  const seen = new Set<Node>();
  let twice = false;
  page.descendants((child) => {
    if (twice || child.isInline) {
      return false;
    }
    twice = seen.has(child);
    seen.add(child);
    return !twice;
  });
  return twice;
}

/**
 * The position before each block of a page in the editor's document, for a
 * tree whose blocks are those of `page`, leaving out those that `skip`
 * refuses. Where the two differ the blocks below are left out.
 */
function blockPositions(
  map: LoroMap,
  page: Node,
  skip: (id: ContainerID) => boolean,
): Map<ContainerID, number> {
  const out = new Map<ContainerID, number>();
  const { nodes } = page.type.schema;
  const walk = (obj: LoroMap, node: Node, start: number) => {
    if (!holdsBlocks(node)) {
      return;
    }
    const kids = readKids(obj, true);
    if (kids == null) {
      return;
    }
    const shown = (kids.toArray() as unknown[]).filter(
      (child): child is LoroMap =>
        child instanceof LoroMap &&
        !skip(child.id) &&
        nodes[child.get(NODE_NAME_KEY) as string] != null,
    );
    if (shown.length !== node.childCount) {
      return;
    }
    let pos = start;
    node.forEach((child, _offset, index) => {
      out.set(shown[index].id, pos);
      walk(shown[index], child, pos + 1);
      pos += child.nodeSize;
    });
  };
  walk(map, page, 0);
  return out;
}

/**
 * A node that is at several places, as after a copy, is written whole at a
 * place where no block of it was: which of its blocks a place would take
 * cannot be told while the page is written. Once it is, the blocks of such a
 * node that no place kept and that are about to be deleted go to those
 * places instead, in the order they were in, and the blocks written new
 * there are dropped. Both hold the same node, and what someone else is
 * typing in the old one stays with it.
 */
function keepCopies(
  write: TreeWrite,
  map: LoroNode,
  page: Node,
  mapping: LoroNodeMapping,
): void {
  if (write.copies.length === 0) {
    return;
  }
  // About to be deleted, itself or with a block above it.
  const deleting = (id: ContainerID) =>
    write.doomed.has(id) || (write.leaving.has(id) && !write.placed.has(id));
  const going = (node: LoroTreeNode): boolean => {
    for (
      let up: LoroTreeNode | undefined = node;
      up != null;
      up = up.parent()
    ) {
      if (deleting(up.data.id)) {
        return true;
      }
    }
    return false;
  };
  const written = new Set(write.copies.map(({ id }) => id));
  const spare = new Map<
    Node,
    { id: ContainerID; node: LoroTreeNode; at: number[] }[]
  >();
  for (const { node: copied, tree } of write.copies) {
    if (spare.has(copied)) {
      continue;
    }
    const all: { id: ContainerID; node: LoroTreeNode; at: number[] }[] = [];
    const held = [...write.removed]
      .filter(([one, node]) => node === copied && !written.has(one))
      .map(([one]) => one);
    for (const id of new Set([
      ...containersOf(copied, mapping, (one) => written.has(one)),
      ...held,
    ])) {
      try {
        const target = treeIdOf(id);
        const node = tree.getNodeByID(target);
        if (node != null && !tree.isNodeDeleted(target) && going(node)) {
          all.push({ id, node, at: placeInTree(node) });
        }
      } catch {
        // Not a block of this tree, or gone with a block above it.
      }
    }
    spare.set(copied, all);
  }
  for (const all of spare.values()) {
    all.sort((a, b) => beforeInTree(a.at, b.at));
  }
  // Whether a block is deleted, or under one that is.
  const deleted = (tree: LoroTree, node: LoroTreeNode): boolean => {
    try {
      for (
        let up: LoroTreeNode | undefined = node;
        up != null;
        up = up.parent()
      ) {
        if (tree.isNodeDeleted(up.id)) {
          return true;
        }
      }
      return false;
    } catch {
      return true;
    }
  };
  // A spare block inside another one goes with it when that one is given a
  // place: it is given one of its own only after, if it is still spare.
  const spares = new Set<ContainerID>();
  for (const all of spare.values()) {
    for (const one of all) {
      spares.add(one.id);
    }
  }
  const outer = (node: LoroTreeNode): boolean => {
    for (let up = node.parent(); up != null; up = up.parent()) {
      if (spares.has(up.data.id)) {
        return false;
      }
    }
    return true;
  };
  // Which old block goes to which place, by where the change took the
  // places of the node: the block of a place goes where that place now is.
  // Needed only when the node has more than one block or place to match.
  const chosen = new Map<ContainerID, ContainerID>();
  const records = new Map<Node, number>();
  for (const { node } of write.copies) {
    records.set(node, (records.get(node) ?? 0) + 1);
  }
  const steps = write.steps;
  if (
    steps != null &&
    [...spare].some(
      ([node, all]) =>
        all.length > 0 && (all.length > 1 || (records.get(node) ?? 0) > 1),
    )
  ) {
    const was = write.placesBefore();
    const now = blockPositions(map, page, deleting);
    const taken = new Set<ContainerID>();
    for (const { node, id } of write.copies) {
      const at = now.get(id);
      if (at == null) {
        continue;
      }
      const match = spare.get(node)?.find((old) => {
        const from = was.get(old.id);
        if (from == null || taken.has(old.id)) {
          return false;
        }
        const to = steps.mapResult(from, 1);
        return !to.deleted && to.pos === at;
      });
      if (match != null) {
        chosen.set(id, match.id);
        taken.add(match.id);
      }
    }
  }
  const mine = (id: ContainerID) => (old: { id: ContainerID }) =>
    chosen.get(id) === old.id;
  const free = (old: { id: ContainerID }) =>
    ![...chosen.values()].includes(old.id);
  const done = new Set<ContainerID>();
  const passes: ((
    old: { id: ContainerID; node: LoroTreeNode },
    id: ContainerID,
  ) => boolean)[] = [
    (old, id) => mine(id)(old) && outer(old.node),
    (old) => free(old) && outer(old.node),
    (old, id) => mine(id)(old),
    (old) => free(old),
  ];
  for (const pass of passes) {
    for (const { node, id, tree } of write.copies) {
      const all = spare.get(node);
      if (done.has(id) || all == null || all.length === 0) {
        continue;
      }
      try {
        const target = tree.getNodeByID(treeIdOf(id));
        // Not one inside a block that was itself given an old one.
        if (target == null || deleted(tree, target)) {
          continue;
        }
        // Nor an old one that came back with a block above it.
        const at = all.findIndex(
          (old) => !deleted(tree, old.node) && going(old.node) && pass(old, id),
        );
        if (at < 0) {
          continue;
        }
        const [old] = all.splice(at, 1);
        const from = old.node.parent();
        const to = target.parent();
        old.node.moveBefore(target);
        done.add(id);
        forgetKids(mapping, (from?.data ?? tree.parent()!).id);
        forgetKids(mapping, (to?.data ?? tree.parent()!).id);
        forgetInside(target.data, mapping);
        tree.delete(target.id);
        write.doomed.delete(old.id);
        write.leaving.delete(old.id);
        write.placed.add(old.id);
        mapping.set(old.id, node);
        rememberContainer(node, old.id);
      } catch {
        // A block that cannot go there, as one that would be under itself.
      }
    }
  }
}

/** The comparison deletes a child: the mapping forgets it. */
function forgetDeleted(id: ContainerID, mapping: LoroNodeMapping): void {
  const was = mapping.get(id);
  if (WRITE != null && was != null && !Array.isArray(was)) {
    WRITE.removed.set(id, was);
  }
  mapping.delete(id);
}

/** Whether this change deleted a block that held `node`. */
const removedHolding = (node: Node): boolean => {
  if (WRITE == null || WRITE.removed.size === 0) {
    return false;
  }
  for (const held of WRITE.removed.values()) {
    if (held === node) {
      return true;
    }
  }
  return false;
};

/**
 * Every container the mapping has for `node` that `skip` does not refuse,
 * the one it was last given first.
 */
function containersOf(
  node: Node,
  mapping: LoroNodeMapping,
  skip: (id: ContainerID) => boolean,
): ContainerID[] {
  const out: ContainerID[] = [];
  const last = WEAK_NODE_TO_LORO_CONTAINER_MAPPING.get(node);
  for (const id of [
    ...(last != null ? [last] : []),
    ...(OTHER_CONTAINERS.get(node) ?? []),
  ]) {
    if (!out.includes(id) && mapping.get(id) === node && !skip(id)) {
      out.push(id);
    }
  }
  return out;
}

/** The indices of a tree node and of each node above it, from the top. */
function placeInTree(node: LoroTreeNode): number[] {
  const out: number[] = [];
  for (let at: LoroTreeNode | undefined = node; at != null; at = at.parent()) {
    out.unshift(at.index() ?? 0);
  }
  return out;
}

const beforeInTree = (a: number[], b: number[]): number => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) {
      return a[i] - b[i];
    }
  }
  return a.length - b.length;
};

/** The tree node of a block that the change left as it is, if it can go under a new parent. */
function adoptable(
  child: Node,
  tree: LoroTree,
  parent: TreeID | undefined,
): LoroTreeNode | null {
  if (WRITE == null) {
    return null;
  }
  if (WRITE.copying > 0) {
    return null;
  }
  const write = WRITE;
  // Not a block that is deleted: what was read of the blocks under a deleted
  // one is still in the mapping.
  const gone = (one: ContainerID): boolean => {
    try {
      const target = treeIdOf(one);
      return tree.getNodeByID(target) == null || tree.isNodeDeleted(target);
    } catch {
      return true;
    }
  };
  const skip = (one: ContainerID) =>
    write.placed.has(one) || write.doomed.has(one) || gone(one);
  const id = knownBefore(child, write.mapping, skip);
  if (id == null) {
    return null;
  }
  try {
    const target = treeIdOf(id);
    const node = tree.getNodeByID(target);
    if (node == null || tree.isNodeDeleted(target)) {
      return null;
    }
    const above = node.parent();
    if (above?.id === parent) {
      return node;
    }
    // A node that is on the page twice, as after a copy-drag, is two blocks:
    // the one that was there stays under its parent or goes, and the others
    // are written new. Which of them a parent other than its own would take
    // cannot be told here; `keepCopies` gives them the blocks no place kept.
    if (write.wanted().get(child) !== 1) {
      return null;
    }
    // Nor when it is still where it was, inside a block that did not change
    // and so was not looked into: that is a second place too.
    for (let up = node.parent(); up != null; up = up.parent()) {
      const known = write.mapping.get(up.data.id);
      if (known != null && !Array.isArray(known) && write.wanted().has(known)) {
        return null;
      }
    }
    return node;
  } catch {
    return null;
  }
}

/**
 * Before the blocks under a parent are compared with those of its node: the
 * blocks of the node that the change left as they are come under this parent,
 * in the order the node has them, by moves in the tree. Returns the blocks
 * to leave alone because another parent takes them, and whether anything was
 * moved.
 */
function arrangeBlocks(
  kids: TreeKids,
  owner: ContainerID,
  node: Node,
  mapping: LoroNodeMapping,
  moved: ReadonlySet<Node>,
  /** The node this parent was last known to equal, block for block. */
  previous: Node | undefined,
): { hide: Set<ContainerID>; touched: boolean } {
  const hide = new Set<ContainerID>();
  if (WRITE == null) {
    return { hide, touched: false };
  }
  if (previous != null && previous.childCount === kids.length) {
    // Nothing to arrange when the blocks that changed are all new nodes and
    // none of those they replace is still on the page: typing, Enter, a
    // deletion. Found without reading the tree.
    const was = previous.childCount;
    const now = node.childCount;
    let left = 0;
    while (
      left < was &&
      left < now &&
      previous.child(left) === node.child(left)
    ) {
      left++;
    }
    let right = 0;
    while (
      left + right < was &&
      left + right < now &&
      previous.child(was - right - 1) === node.child(now - right - 1)
    ) {
      right++;
    }
    let needed = false;
    for (let i = left; i < now - right && !needed; i++) {
      needed = knownBefore(node.child(i), mapping) != null;
    }
    if (!needed && was - right > left) {
      const wanted = WRITE.wanted();
      for (let i = left; i < was - right && !needed; i++) {
        needed = wanted.has(previous.child(i));
      }
    }
    if (!needed) {
      return { hide, touched: false };
    }
  }
  const { tree, parent } = kids;
  const raw = kids.raw();
  const rawIndex = new Map<ContainerID, number>();
  raw.forEach((child, i) => rawIndex.set(child.data.id, i));
  // The blocks already under this parent, by the node each one is. A node
  // that is here more than once, as after a copy, has a block for each of
  // its places: they are given to its places in order. `adoptable` goes by
  // the one container a node remembers, which is only the last of them.
  const own = new Map<Node, LoroTreeNode[]>();
  for (const child of raw) {
    const id = child.data.id;
    const known = mapping.get(id);
    if (
      known != null &&
      !Array.isArray(known) &&
      !WRITE.placed.has(id) &&
      !WRITE.doomed.has(id)
    ) {
      const blocks = own.get(known);
      if (blocks == null) {
        own.set(known, [child]);
      } else {
        blocks.push(child);
      }
    }
  }
  // Of the blocks of a node that is here more than once, the one a place
  // had before is the one it keeps: the places at the start and at the end
  // that the change left as they were, found against the node this parent
  // was last known to equal.
  const kept = new Map<number, LoroTreeNode>();
  if (previous != null && previous.childCount === kids.length) {
    const byId = new Map<ContainerID, LoroTreeNode>();
    raw.forEach((child) => byId.set(child.data.id, child));
    const was = previous.childCount;
    const now = node.childCount;
    const keep = (k: number, at: number) => {
      const child = node.child(k);
      const blocks = own.get(child);
      const id = kids.get(at)?.id;
      const block = id != null ? byId.get(id) : undefined;
      const index =
        block != null && blocks != null ? blocks.indexOf(block) : -1;
      if (index >= 0) {
        blocks!.splice(index, 1);
        kept.set(k, block!);
        // At once, so that no other place of the node takes it.
        WRITE!.placed.add(block!.data.id);
      }
    };
    let left = 0;
    while (
      left < was &&
      left < now &&
      previous.child(left) === node.child(left)
    ) {
      keep(left, left);
      left++;
    }
    for (
      let right = 0;
      left + right < was &&
      left + right < now &&
      previous.child(was - right - 1) === node.child(now - right - 1);
      right++
    ) {
      keep(now - right - 1, was - right - 1);
    }
  }
  // A node with more blocks than places, as when one of its copies was
  // changed: its other places keep theirs, so this one is not left for
  // another parent to take, and is compared here with what replaced it.
  const write = WRITE;
  const surplus = (known: Node): boolean => {
    const live = containersOf(known, mapping, (one) => {
      if (write.doomed.has(one)) {
        return true;
      }
      try {
        const target = treeIdOf(one);
        return tree.getNodeByID(target) == null || tree.isNodeDeleted(target);
      } catch {
        return true;
      }
    });
    return live.length > 1 && write.placesOf(known) < live.length;
  };
  const desired = new Set<Node>();
  const here: { k: number; node: LoroTreeNode; child: Node }[] = [];
  node.forEach((child, _offset, k) => {
    desired.add(child);
    const found =
      kept.get(k) ?? own.get(child)?.shift() ?? adoptable(child, tree, parent);
    if (found != null) {
      WRITE!.placed.add(found.data.id);
      WRITE!.leaving.delete(found.data.id);
      here.push({ k, node: found, child });
    }
  });
  for (const child of raw) {
    const id = child.data.id;
    const known = mapping.get(id);
    if (
      known != null &&
      !Array.isArray(known) &&
      !desired.has(known) &&
      WRITE.wanted().has(known) &&
      !WRITE.placed.has(id) &&
      !WRITE.doomed.has(id) &&
      !surplus(known)
    ) {
      hide.add(id);
      WRITE.leaving.set(id, tree);
    }
  }

  // Those already under this parent that need no move: the longest series
  // in order, giving up a block the change moved before one it did not.
  const pairs: [number, number][] = [];
  for (const entry of here) {
    const at = rawIndex.get(entry.node.data.id);
    if (at !== undefined) {
      pairs.push([at, entry.k]);
    }
  }
  const anyMoved = pairs.some(([, k]) => moved.has(node.child(k)));
  const stay = new Set(
    (anyMoved
      ? heaviestInOrder(pairs, (k) =>
          moved.has(node.child(k)) ? 1 : pairs.length + 1,
        )
      : longestInOrder(pairs)
    ).map(([, k]) => k),
  );

  let touched = hide.size > 0;
  // The blocks under this parent as they will be compared with the node,
  // kept in step with the moves. Those between two placed ones that have no
  // place yet are what the comparison gives to the nodes between the two:
  // a block that comes here goes past as many of them as there are such
  // nodes before it, so that each still meets its node and is changed where
  // it is, with what someone else may be adding to it.
  const placedHere = new Set(here.map((entry) => entry.node.data.id));
  const shown = raw.filter(
    (child) => !hide.has(child.data.id) && !WRITE!.doomed.has(child.data.id),
  );
  const indexOf = (node: LoroTreeNode) =>
    shown.findIndex((other) => other.data.id === node.data.id);
  here.forEach((entry, i) => {
    if (stay.has(entry.k)) {
      return;
    }
    const before = i > 0 ? here[i - 1] : null;
    const after = here.slice(i + 1).find((other) => stay.has(other.k)) ?? null;
    const from = entry.node.parent();
    forgetKids(mapping, (from?.data ?? tree.parent()!).id);
    const was = indexOf(entry.node);
    if (was >= 0) {
      shown.splice(was, 1);
    }
    let at = before != null ? indexOf(before.node) : -1;
    let until = after != null ? indexOf(after.node) : -1;
    if (before != null && at >= 0) {
      let gap = entry.k - before.k - 1;
      while (
        gap > 0 &&
        at + 1 < shown.length &&
        !placedHere.has(shown[at + 1].data.id)
      ) {
        at++;
        gap--;
      }
      entry.node.moveAfter(shown[at]);
      shown.splice(at + 1, 0, entry.node);
    } else if (after != null && until >= 0) {
      let gap = after.k - entry.k - 1;
      while (
        gap > 0 &&
        until - 1 >= 0 &&
        !placedHere.has(shown[until - 1].data.id)
      ) {
        until--;
        gap--;
      }
      entry.node.moveBefore(shown[until]);
      shown.splice(until, 0, entry.node);
    } else {
      // No block of this parent to go by: at the place it has in the node.
      const to = Math.min(entry.k, shown.length);
      const index =
        to < shown.length
          ? shown[to].index()
          : shown.length > 0
            ? (shown[shown.length - 1].index() ?? 0) + 1
            : undefined;
      tree.move(entry.node.id, parent, index);
      shown.splice(to, 0, entry.node);
    }
    touched = true;
  });
  if (touched) {
    forgetKids(mapping, owner);
  }
  return { hide, touched };
}

/**
 * Where the local user just made a change, for the text diff: the textblock
 * that holds the caret and the offset in it at which the change starts.
 */
type LocalChangeHint = { parent: Node; offset: number };

const NOTHING_MOVED: ReadonlySet<Node> = new Set();

function localChangeHint(
  editorState: EditorState,
  mapping: LoroNodeMapping,
  map: LoroNode,
): LocalChangeHint | null {
  const previous = mapping.get(map.id);
  const { selection } = editorState;
  if (!selection.empty || previous == null || Array.isArray(previous)) {
    return null;
  }
  // After typing, the caret is behind what was typed.
  const grown = editorState.doc.content.size - previous.content.size;
  return {
    parent: selection.$head.parent,
    offset: selection.$head.parentOffset - Math.max(grown, 0),
  };
}

/**
 * The ids of the children in each list of children, as last read from Loro,
 * for each mapping. Reading the list of a page of thousands of blocks costs
 * more than everything else done for a change that someone else made, so it
 * is read once and then kept in step: by the write path when it adds or
 * removes a child, and by `clearChangedNodes` when Loro reports a change of
 * the list.
 */
const CHILD_IDS = new WeakMap<
  LoroNodeMapping,
  Map<ContainerID, ContainerID[]>
>();

/** The table of a mapping in one of the tables kept per mapping and per list. */
function tableOf<V>(
  tables: WeakMap<LoroNodeMapping, Map<ContainerID, V>>,
  mapping: LoroNodeMapping,
): Map<ContainerID, V> {
  let table = tables.get(mapping);
  if (table == null) {
    table = new Map();
    tables.set(mapping, table);
  }
  return table;
}

/**
 * The children of each list of children, for each mapping, that build to
 * nothing with this schema: a block or an inline node of a type it does not
 * have, because someone on another version of the app added it, or one it
 * cannot complete. The editor does not show them. The write path and the
 * cursors read the list through a `ChildList`, without them, so that whoever
 * cannot see them never deletes them. Kept in step by
 * `createChildrenFromLoro`, which builds every such child again each time it
 * builds the list. Not kept with the ids in `CHILD_IDS`: those are dropped
 * when Loro reports a change of the list, and these must hold until the list
 * is built again.
 */
const HIDDEN_CHILDREN = new WeakMap<
  LoroNodeMapping,
  Map<ContainerID, Set<ContainerID>>
>();

/**
 * A list of children as the editor shows it: without the children that build
 * to nothing. Its indices are those of the children shown. What is inserted
 * at an index goes right before the child shown there, or at the end: a child
 * the editor does not show stays right after the one it followed. Changes
 * made through it keep the ids in `CHILD_IDS` in step.
 */
export class ChildList {
  private readonly list: Kids;
  /** The indices in the list of the children not shown, in order. */
  private readonly hiddenAt: number[] = [];

  constructor(
    list: LoroList | Kids,
    private readonly mapping: LoroNodeMapping,
  ) {
    this.list = list as Kids;
    const hidden = HIDDEN_CHILDREN.get(mapping)?.get(list.id);
    if (hidden == null) {
      return;
    }
    // Found by the ids read from the list, and only read again if they are
    // not in step: the list of a page can be long.
    let ids = CHILD_IDS.get(mapping)?.get(list.id);
    if (ids == null || ids.length !== list.length) {
      ids = (this.list.toArray() as LoroContainer[]).map((child) => child.id);
      tableOf(CHILD_IDS, mapping).set(list.id, ids);
    }
    ids.forEach((id, index) => {
      if (hidden.has(id)) {
        this.hiddenAt.push(index);
      }
    });
  }

  get length(): number {
    return this.list.length - this.hiddenAt.length;
  }

  /** Whether the child `id` is still in this list: see `TreeKids.holds`. */
  holds(id: ContainerID): boolean {
    return !(this.list instanceof TreeKids) || this.list.holds(id);
  }

  /** The index in the list of what is at `index` here, or is inserted there. */
  indexInList(index: number): number {
    let at = index;
    for (const hidden of this.hiddenAt) {
      if (hidden > at) {
        break;
      }
      at++;
    }
    return at;
  }

  /** The index here of what is at, or is inserted at, `index` in the list. */
  indexInView(index: number): number {
    let before = 0;
    while (before < this.hiddenAt.length && this.hiddenAt[before] < index) {
      before++;
    }
    return index - before;
  }

  /** Undefined past the end: the index in the list is past its end too. */
  get(index: number): LoroMap<LoroNodeContainerType> | LoroText | undefined {
    return this.list.get(this.indexInList(index));
  }

  toArray(): (LoroMap<LoroNodeContainerType> | LoroText)[] {
    const all = this.list.toArray() as (
      LoroMap<LoroNodeContainerType> | LoroText
    )[];
    if (this.hiddenAt.length === 0) {
      return all;
    }
    const hidden = new Set(this.hiddenAt);
    return all.filter((_, index) => !hidden.has(index));
  }

  delete(index: number, count: number): void {
    const at = Array.from({ length: count }, (_, k) =>
      this.indexInList(index + k),
    );
    // From the end, one deletion for each run of children that follow one
    // another in the list: a single one when none is hidden.
    for (let end = count; end > 0;) {
      let start = end - 1;
      while (start > 0 && at[start - 1] === at[start] - 1) {
        start--;
      }
      this.list.delete(at[start], end - start);
      this.spliced(at[start], end - start);
      this.shiftHidden(at[start], start - end);
      end = start;
    }
  }

  insertContainer<C extends LoroMap | LoroText>(index: number, child: C): C {
    const at = this.indexInList(index);
    const made = (
      this.list as { insertContainer(at: number, child: C): C }
    ).insertContainer(at, child);
    this.spliced(at, 0, [made.id]);
    this.shiftHidden(at, 1);
    return made;
  }

  /** Keep the ids read from the list in step with a change made here. */
  private spliced(at: number, removed: number, added: ContainerID[] = []) {
    CHILD_IDS.get(this.mapping)
      ?.get(this.list.id)
      ?.splice(at, removed, ...added);
  }

  /** Children were added or removed at `at`. */
  private shiftHidden(at: number, by: number): void {
    for (let k = 0; k < this.hiddenAt.length; k++) {
      if (this.hiddenAt[k] >= at) {
        this.hiddenAt[k] += by;
      }
    }
  }
}

/**
 * Nodes that hold more than their Loro container does: Loro had content that
 * the schema refuses (two people each deleted one of the last two blocks, and
 * the page is left with none), and what the schema requires was added.
 *
 * Every editor adds the same, so everyone sees the same page. Nothing is
 * written to Loro for it: each person who received the change would write a
 * filler of their own. It is written when someone changes the node, and until
 * then its children are not taken as the children Loro has.
 */
const FILLED_NODES = new WeakSet<Node>();
/** What was added to them: nodes that no Loro container backs yet. */
const FILLER_NODES = new WeakSet<Node>();

/** A node was completed for the schema: note what no container backs. */
function markFilled(node: Node) {
  FILLED_NODES.add(node);
  node.descendants((child) => {
    if (!WEAK_NODE_TO_LORO_CONTAINER_MAPPING.has(child)) {
      FILLER_NODES.add(child);
    }
  });
}

/** Whether a node was added for the schema and is not in Loro yet. */
export function isFillerNode(node: Node): boolean {
  return FILLER_NODES.has(node);
}

export function createNodeFromLoroObj(
  schema: Schema,
  obj: LoroNode,
  mapping: LoroNodeMapping,
): Node;
export function createNodeFromLoroObj(
  schema: Schema,
  obj: LoroText,
  mapping: LoroNodeMapping,
): Node[];
export function createNodeFromLoroObj(
  schema: Schema,
  obj: LoroNode | LoroText,
  mapping: LoroNodeMapping,
): Node | Node[] | null {
  let retval: Node | Node[] | null = mapping.get(obj.id) ?? null;
  if (retval != null) {
    return retval;
  }

  if (obj instanceof LoroMap) {
    const nodeName = obj.get("nodeName");
    if (nodeName == null || typeof nodeName !== "string") {
      throw new Error("Invalid nodeName");
    }

    const type = schema.nodes[nodeName];
    if (type == null) {
      // A type this schema does not have, from another version of the app.
      // It is not shown, and kept in Loro: see `HIDDEN_CHILDREN`.
      return null;
    }

    const attributes = readAttributes(getLoroMapAttributes(obj), type);
    let mappedChildren = createChildrenFromLoro(
      schema,
      getLoroMapChildren(obj, holdsBlocks(type), undefined, mapping),
      mapping,
    );
    if (type.spec.tableRole === "table") {
      mappedChildren = arrangeRows(schema, obj, mappedChildren, mapping);
    }
    try {
      retval = schema.node(type, attributes, mappedChildren);
    } catch (e) {
      // An error occurred while creating the node.
      // This is probably a result of a concurrent action: two people each
      // deleted one of the last two blocks, and the document is left with
      // none. Keep the node, with what the schema requires added to it.
      try {
        retval = type.createAndFill(attributes, mappedChildren);
      } catch {
        // Not even then, such as without an attribute the type requires.
        retval = null;
      }
      if (retval == null) {
        console.error(e);
      } else {
        markFilled(retval);
      }
    }
  } else if (obj instanceof LoroText) {
    const nodes: Node[] = [];
    for (const delta of obj.toDelta()) {
      if (!delta.insert) {
        continue;
      }
      // The text is shown whatever its marks. A mark this schema does not
      // have is not, and is kept in Loro: see `attributesPatch`.
      // In the schema's order, as `Mark.sameSet` compares them.
      const marks = Mark.setFrom(
        Object.entries(delta.attributes ?? {}).flatMap(
          ([name, value]) => markFromStyle(schema, name, value) ?? [],
        ),
      );
      const pushText = (text: string) => {
        if (text === "") {
          return;
        }
        // Runs that differ only by marks that are not shown are one run here.
        const last = nodes[nodes.length - 1];
        if (last?.isText && Mark.sameSet(last.marks, marks)) {
          nodes[nodes.length - 1] = schema.text(last.text! + text, marks);
        } else {
          nodes.push(schema.text(text, marks));
        }
      };
      // One node for every character of the run: nodes are immutable.
      const inline = delta.insert.includes(INLINE_NODE_CHAR)
        ? inlineNodeOf(schema, delta.attributes?.[INLINE_NODE_KEY], marks)
        : null;
      if (inline == null) {
        pushText(delta.insert);
        continue;
      }
      // Each of its `INLINE_NODE_CHAR` is one node; any other character is
      // text, though it carries the style.
      let from = 0;
      for (let i = 0; i < delta.insert.length; i++) {
        if (delta.insert[i] === INLINE_NODE_CHAR) {
          pushText(delta.insert.slice(from, i));
          nodes.push(inline);
          from = i + 1;
        }
      }
      pushText(delta.insert.slice(from));
    }
    retval = nodes;
  } else {
    /* v8 ignore next */
    throw new Error("Invalid LoroType");
  }

  if (retval != null) {
    if (!Array.isArray(retval)) {
      rememberContainer(retval, obj.id);
    }
    mapping.set(obj.id, retval);
  } else {
    mapping.delete(obj.id);
  }

  return retval;
}

/** The nodes for a list of children, reading from Loro only what is not known. */
function createChildrenFromLoro(
  schema: Schema,
  children: Kids,
  mapping: LoroNodeMapping,
): Node[] {
  const lists = tableOf(CHILD_IDS, mapping);
  const listId = children.id;
  const ids = lists.get(listId);
  const nodes: Node[] = [];
  let hidden: Set<ContainerID> | null = null;
  const add = (built: Node | Node[] | null, id: ContainerID) => {
    if (Array.isArray(built)) {
      nodes.push(...built);
    } else if (built != null) {
      nodes.push(built);
    } else {
      (hidden ??= new Set()).add(id);
    }
  };
  // Every child that is not known is built here, so that what is hidden is
  // known again with each build of the list.
  const done = () => {
    if (hidden != null) {
      tableOf(HIDDEN_CHILDREN, mapping).set(listId, hidden);
    } else {
      HIDDEN_CHILDREN.get(mapping)?.delete(listId);
    }
    return nodes;
  };
  if (ids != null && ids.length === children.length) {
    let inStep = true;
    for (let index = 0; index < ids.length && inStep; index++) {
      const known = mapping.get(ids[index]);
      if (known != null) {
        add(known, ids[index]);
        continue;
      }
      const child = children.get(index) as LoroContainer | undefined;
      if (child == null || child.id !== ids[index]) {
        // Not the list that was read: read it again.
        inStep = false;
        break;
      }
      add(createNodeFromLoroObj(schema, child as any, mapping), child.id);
    }
    if (inStep) {
      return done();
    }
    nodes.length = 0;
    hidden = null;
  }
  const all = children.toArray() as LoroContainer[];
  const allIds = all.map((child) => child.id);
  lists.set(listId, allIds);
  all.forEach((child, index) =>
    add(createNodeFromLoroObj(schema, child as any, mapping), allIds[index]),
  );
  return done();
}

// Tables. A table holds rows, and its first row is its header: a row of
// header cells, each of which says its column by `TABLE_COLUMN_ATTR`, an id
// of its own. Every other row is drawn in the header's order: for each
// column, the first cell of the row that names it, or an empty cell where
// the row has none (made by someone who did not have the column yet), which
// is written only once someone changes it; then, after the last column, the
// cells that name no column of the header, or one that an earlier cell of
// the row already took, in the row's order. The order of the cells inside a
// row is never read, and never written: moving a column moves its header
// cell alone. The roles are those of prosemirror-tables, in each type's
// spec, `tableRole`: "table", "row", "header_cell", "cell".

/** The attribute by which a header cell is a column, and a cell names one. */
export const TABLE_COLUMN_ATTR = "column";

/** Whether `node` is a row drawn in its header's order: a row of cells, not of header cells. */
export function isArrangedRow(node: Node): boolean {
  return (
    node.type.spec.tableRole === "row" &&
    node.firstChild != null &&
    node.firstChild.type.spec.tableRole !== "header_cell"
  );
}

/** The rows of a table, each after the header in the header's order. */
function arrangeRows(
  schema: Schema,
  table: LoroNode,
  rows: Node[],
  mapping: LoroNodeMapping,
): Node[] {
  const header = rows[0];
  if (
    header == null ||
    header.type.spec.tableRole !== "row" ||
    (header.firstChild != null &&
      header.firstChild.type.spec.tableRole !== "header_cell")
  ) {
    return rows;
  }
  const kids = readKids(table, true, mapping);
  const shown = kids == null ? [] : new ChildList(kids, mapping).toArray();
  const cellType = Object.values(schema.nodes).find(
    (type) => type.spec.tableRole === "cell",
  );
  if (shown.length !== rows.length || cellType == null) {
    return rows;
  }
  const columns: unknown[] = [];
  header.forEach((cell) => columns.push(cell.attrs[TABLE_COLUMN_ATTR]));
  return rows.map((row, index) =>
    index === 0 || !(shown[index] instanceof LoroMap)
      ? row
      : arrangeRow(
          schema,
          shown[index] as LoroNode,
          row,
          columns,
          cellType,
          mapping,
        ),
  );
}

/**
 * A row in its header's order, `columns`, from its cells in the row's order:
 * `row` itself when it is drawn so already.
 */
function arrangeRow(
  schema: Schema,
  obj: LoroNode,
  row: Node,
  columns: unknown[],
  cellType: NodeType,
  mapping: LoroNodeMapping,
): Node {
  const kids = readKids(obj, true, mapping);
  const cells: Node[] = [];
  for (const child of kids == null
    ? []
    : new ChildList(kids, mapping).toArray()) {
    if (child instanceof LoroMap) {
      const built = createNodeFromLoroObj(schema, child as LoroNode, mapping);
      if (built != null) {
        cells.push(built);
      }
    }
  }
  // The cells of each column, in the row's order.
  const byColumn = Map.groupBy(
    cells.filter((cell) => cell.attrs[TABLE_COLUMN_ATTR] != null),
    (cell) => cell.attrs[TABLE_COLUMN_ATTR] as unknown,
  );
  // The empty cells drawn before, kept as the same nodes.
  const empty = Map.groupBy(
    row.children.filter((cell) => FILLER_NODES.has(cell)),
    (cell) => cell.attrs[TABLE_COLUMN_ATTR] as unknown,
  );
  const taken = new Set<Node>();
  const out: Node[] = [];
  for (const column of columns) {
    const cell = column == null ? undefined : byColumn.get(column)?.shift();
    if (cell != null) {
      taken.add(cell);
      out.push(cell);
      continue;
    }
    let filler = empty.get(column)?.shift();
    if (filler == null) {
      filler =
        cellType.createAndFill({ [TABLE_COLUMN_ATTR]: column }) ??
        cellType.create({ [TABLE_COLUMN_ATTR]: column });
      FILLER_NODES.add(filler);
    }
    out.push(filler);
  }
  for (const cell of cells) {
    if (!taken.has(cell)) {
      out.push(cell);
    }
  }
  if (
    out.length === row.childCount &&
    out.every((cell, index) => cell === row.child(index))
  ) {
    return row;
  }
  const arranged = row.type.create(row.attrs, out, row.marks);
  rememberContainer(arranged, obj.id);
  mapping.set(obj.id, arranged);
  return arranged;
}

/**
 * Writes the cells of a row drawn in its header's order (`isArrangedRow`):
 * a cell that the change left as it is keeps its container, by identity; a
 * cell changed takes the container of the cell of its column that it was,
 * in order; an empty cell drawn and never changed is not written; a new one
 * goes after the row's last; a cell gone is deleted. No cell is moved.
 */
function updateRowCells(
  obj: LoroNode,
  node: Node,
  mapping: LoroNodeMapping,
  hint: LocalChangeHint | null,
  moved: ReadonlySet<Node>,
): void {
  const list = new ChildList(
    getLoroMapChildren(obj, true, undefined, mapping),
    mapping,
  );
  const free = new Map<ContainerID, LoroNode>();
  for (const child of list.toArray()) {
    if (child instanceof LoroMap) {
      free.set(child.id, child as LoroNode);
    }
  }
  const paired: (LoroNode | undefined)[] = [];
  node.forEach((cell, _offset, index) => {
    const id = knownBefore(cell, mapping, (one) => !free.has(one));
    if (id != null) {
      paired[index] = free.get(id);
      free.delete(id);
    }
  });
  // A column none is stored as no attribute, and drawn as null: both null here.
  const byColumn = Map.groupBy(
    free.values(),
    (child): unknown =>
      getLoroMapAttributes(child).get(TABLE_COLUMN_ATTR) ?? null,
  );
  node.forEach((cell, _offset, index) => {
    if (paired[index] != null || FILLER_NODES.has(cell)) {
      return;
    }
    const found = byColumn.get(cell.attrs[TABLE_COLUMN_ATTR] ?? null)?.shift();
    if (found != null) {
      paired[index] = found;
      free.delete(found.id);
    }
  });
  node.forEach((cell, _offset, index) => {
    const own = paired[index];
    if (own != null) {
      WRITE?.placed.add(own.id);
      updateLoroMap(own, cell, mapping, hint, moved);
    } else if (!FILLER_NODES.has(cell)) {
      createLoroChild(list, null, cell, mapping);
    }
  });
  for (const gone of free.values()) {
    const index = list.toArray().findIndex((child) => child.id === gone.id);
    if (index >= 0) {
      forgetDeleted(gone.id, mapping);
      list.delete(index, 1);
    }
  }
}

/**
 * Where the child of `node` that the container `id` holds starts in its
 * content, for a row drawn in its header's order, whose cells are not in
 * the order of their containers. Undefined for any other node, or when no
 * child is that container's.
 */
export function offsetInArrangedRow(
  node: Node,
  id: ContainerID,
  mapping: LoroNodeMapping,
): number | undefined {
  if (!isArrangedRow(node)) {
    return undefined;
  }
  const held = mapping.get(id);
  let found: number | undefined;
  node.forEach((cell, offset) => {
    if (found === undefined && cell === held) {
      found = offset;
    }
  });
  return found;
}

export function createLoroChild(
  parentList: ChildList,
  pos: number | null,
  nodeOrNodeList: Node | Node[],
  mapping: LoroNodeMapping,
  /** In a tree: whether blocks under it may be taken from where they were. */
  adopt = true,
): LoroText | LoroMap {
  return Array.isArray(nodeOrNodeList)
    ? createLoroText(parentList, pos, nodeOrNodeList, mapping)
    : createLoroMap(parentList, pos, nodeOrNodeList, mapping, adopt);
}

export function createLoroText(
  parentList: ChildList,
  pos: number | null,
  nodes: Node[],
  mapping: LoroNodeMapping,
): LoroText {
  const index = pos ?? parentList.length;
  const obj = parentList.insertContainer(index, new LoroText()).getAttached()!;

  const delta: Delta<string>[] = nodes.map(pieceOf);
  obj.applyDelta(delta);

  mapping.set(obj.id, nodes);
  return obj;
}

/**
 * The one replaced range that turns `before` into `after`.
 *
 * Several answers can exist: typing "a" inside "aaa" is an insert at any of
 * four places. They give the same string but not the same operation, and under
 * concurrent editing the operation decides where someone else's text ends up.
 * `near` is the offset at which the local user made the change; the answer
 * that starts there wins. Without it the leftmost answer is returned.
 */
const diffText = (before: string, after: string, near: number | null = null) =>
  simpleDiffStringWithCursor(before, after, near ?? before.length);

export function updateLoroText(
  obj: LoroText,
  nodes: Node[],
  mapping: LoroNodeMapping,
  near: number | null = null,
) {
  mapping.set(obj.id, nodes);

  const content = nodes.map(pieceOf);
  const { insert, remove, index } = diffText(
    obj.toString(),
    content.map((c) => c.insert).join(""),
    near,
  );
  if (remove > 0) {
    obj.delete(index, remove);
  }
  if (insert.length) {
    obj.insert(index, insert);
  }

  // Only apply marks over the ranges where the LoroText still disagrees with
  // ProseMirror. Loro records every mark/unmark op it is asked to apply, even
  // ones that don't change the visible styles (they still carry meaning under
  // concurrent editing), so re-asserting the marks of the whole text on every
  // change would emit style ops on every keystroke. After the text diff above,
  // inserts already inherit the styles configured by `configLoroTextStyle`, so
  // typing, deleting, and plain pastes need no style ops at all.
  const styles =
    nodes.length > 0
      ? diffTextStyles(nodes[0].type.schema, obj.toDelta(), content)
      : null;
  if (styles != null) {
    obj.applyDelta(styles);
  }
}

type TextRun = { insert: string; attributes: { [key: string]: Attrs } };

/** The part of `content` between two offsets of its text. */
function sliceTextRuns(content: TextRun[], from: number, to: number) {
  const out: TextRun[] = [];
  let start = 0;
  for (const run of content) {
    const end = start + run.insert.length;
    const a = Math.max(from, start);
    const b = Math.min(to, end);
    if (b > a) {
      out.push({
        insert: run.insert.slice(a - start, b - start),
        attributes: run.attributes,
      });
    }
    start = end;
  }
  return out;
}

/**
 * Make the LoroTexts that back one run of ProseMirror text read like that run.
 *
 * Usually there is one. There are several when two people each started typing
 * in the same empty block at the same moment: a block without text has no
 * LoroText, so each of them created one. And when an inline node between two
 * texts is removed. They are all kept and never merged, because the author of
 * each may still be typing into theirs.
 */
function updateLoroTexts(
  texts: LoroText[],
  nodes: Node[],
  mapping: LoroNodeMapping,
  near: number | null = null,
) {
  if (texts.length === 1) {
    if (!eqLoroTextsNodes(texts, nodes)) {
      updateLoroText(texts[0], nodes, mapping, near);
    } else {
      mapping.set(texts[0].id, nodes);
    }
    return;
  }

  const content: TextRun[] = nodes.map(pieceOf);
  const before = texts.map((text) => text.toString());
  const { index, remove, insert } = diffText(
    before.join(""),
    content.map((c) => c.insert).join(""),
    near,
  );
  let start = 0;
  let inserted = insert === "";
  texts.forEach((text, i) => {
    const length = before[i].length;
    const from = Math.max(index, start);
    const to = Math.min(index + remove, start + length);
    const removed = Math.max(0, to - from);
    // Within one text the removal comes first, so its offsets still hold.
    if (removed > 0) {
      text.delete(from - start, removed);
    }
    if (!inserted && (index <= start + length || i === texts.length - 1)) {
      const at = Math.max(0, Math.min(index - start, length - removed));
      text.insert(at, insert);
      inserted = true;
    }
    start += length;
  });

  // The texts now read like the run. Restyle each over its own part of it.
  let offset = 0;
  for (const text of texts) {
    const length = text.length;
    const styles = diffTextStyles(
      nodes[0].type.schema,
      text.toDelta(),
      sliceTextRuns(content, offset, offset + length),
    );
    if (styles != null) {
      text.applyDelta(styles);
    }
    offset += length;
    // Each text is read again on the next build: no node belongs to one alone.
    mapping.delete(text.id);
  }
}

/** Empty the texts and keep them: their authors may still be typing in them. */
function clearLoroTexts(texts: LoroText[], mapping: LoroNodeMapping) {
  for (const text of texts) {
    if (text.length > 0) {
      text.delete(0, text.length);
    }
    mapping.set(text.id, []);
  }
}

/**
 * The styles `wanted` with an inline node's attributes merged over the ones
 * stored for the same type: an attribute this schema does not have, which
 * another version of the app wrote, is kept, as a map's is (`storedAttrs`).
 */
function withStoredAttrs(
  current: { [key: string]: unknown } | undefined,
  wanted: { [key: string]: Attrs },
): { [key: string]: Attrs } {
  const want = wanted[INLINE_NODE_KEY];
  const have = valueToAttrs(current?.[INLINE_NODE_KEY] as Value);
  const kept = valueToAttrs(have?.attrs as Value);
  // Only for the same node: one with other values of the attributes this
  // schema has may be another, whose character the text diff took.
  const wantAttrs = want?.attrs as Attrs | undefined;
  if (
    want == null ||
    wantAttrs == null ||
    kept == null ||
    otherNode(current, wanted) ||
    Object.keys(wantAttrs).some(
      (key) =>
        key in kept &&
        !equalityDeep(kept[key] as Value, wantAttrs[key] as Value),
    )
  ) {
    return wanted;
  }
  return {
    ...wanted,
    [INLINE_NODE_KEY]: {
      type: want.type,
      attrs: { ...kept, ...(want.attrs as Attrs) },
    },
  };
}

/**
 * Whether the inline node `wanted` names is of another type than the one
 * stored in `current`: the text's diff sees one character for both, so the
 * character is replaced, not restyled, and what someone else does to the old
 * node at the same moment (a deletion, a mark) stays with it. A node of the
 * same type with other attributes is the node changed, as a map's is.
 */
function otherNode(
  current: { [key: string]: unknown } | undefined,
  wanted: { [key: string]: Attrs },
): boolean {
  const want = wanted[INLINE_NODE_KEY];
  const have = valueToAttrs(current?.[INLINE_NODE_KEY] as Value);
  return (
    want != null && typeof have?.type === "string" && have.type !== want.type
  );
}

/**
 * Computes the minimal delta that restyles `current` (what the LoroText
 * holds) as `content` (what ProseMirror wants). The text of both sides must
 * already be equal. Returns null when the styles already agree everywhere.
 */
function diffTextStyles(
  schema: Schema,
  current: Delta<string>[],
  content: TextRun[],
): Delta<string>[] | null {
  const styles: Delta<string>[] = [];
  let i = 0;
  let iUsed = 0;
  let j = 0;
  let jUsed = 0;
  while (i < current.length && j < content.length) {
    const currentRun = current[i];
    const contentRun = content[j];
    if (currentRun.insert == null) {
      i += 1;
      continue;
    }

    const length = Math.min(
      currentRun.insert.length - iUsed,
      contentRun.insert.length - jUsed,
    );
    if (length > 0 && otherNode(currentRun.attributes, contentRun.attributes)) {
      for (let k = 0; k < length; k++) {
        styles.push(
          { delete: 1 },
          { insert: INLINE_NODE_CHAR, attributes: contentRun.attributes },
        );
      }
    } else if (length > 0) {
      const patch = attributesPatch(
        schema,
        currentRun.attributes ?? {},
        withStoredAttrs(currentRun.attributes, contentRun.attributes),
      );
      styles.push(
        patch != null
          ? { retain: length, attributes: patch }
          : { retain: length },
      );
    }

    iUsed += length;
    if (iUsed === currentRun.insert.length) {
      i += 1;
      iUsed = 0;
    }
    jUsed += length;
    if (jUsed === contentRun.insert.length) {
      j += 1;
      jUsed = 0;
    }
  }

  while (styles.length > 0 && styles[styles.length - 1].attributes == null) {
    styles.pop();
  }
  return styles.length > 0 ? styles : null;
}

/**
 * Computes the attribute changes that turn `current` into `wanted`, or null
 * if they are already equal.
 */
function attributesPatch(
  schema: Schema,
  current: { [key: string]: Value | Attrs },
  wanted: { [key: string]: Attrs },
): { [key: string]: Attrs | null } | null {
  let patch: { [key: string]: Attrs | null } | null = null;
  for (const [key, attrs] of Object.entries(wanted)) {
    if (!equalityDeep(current[key], attrs)) {
      patch = patch ?? {};
      patch[key] = attrs;
    }
  }
  // A style this schema cannot show is left as it is: nobody who cannot see
  // it removes it.
  for (const key of Object.keys(current)) {
    const mark =
      key in wanted ? null : markFromStyle(schema, key, current[key]);
    if (mark == null || excludedOnNode(schema, wanted, mark)) {
      continue;
    }
    patch = patch ?? {};
    patch[key] = null;
  }
  return patch;
}

/**
 * Whether `mark` is left out of an inline node only because a mark it has
 * excludes it (two people's at once, `inlineNodeOf`): it is kept in Loro,
 * as it is on a text, rather than removed by whoever writes the node.
 */
function excludedOnNode(
  schema: Schema,
  wanted: { [key: string]: Attrs },
  mark: Mark,
): boolean {
  return (
    wanted[INLINE_NODE_KEY] != null &&
    Object.keys(wanted).some(
      (key) =>
        key !== mark.type.name &&
        schema.marks[key]?.excludes(mark.type) === true,
    )
  );
}

function nodeMarksToAttributes(marks: readonly Mark[]): {
  [key: string]: Attrs;
} {
  const pattrs: { [key: string]: Attrs } = {};
  for (const mark of marks) {
    pattrs[mark.type.name] = mark.attrs;
  }
  return pattrs;
}

/**
 * The inline node that `INLINE_NODE_CHAR` stands for under the style `value`
 * of `INLINE_NODE_KEY`, or null when this schema cannot show it: it has no
 * inline node of that type that holds nothing (another version of the app
 * wrote it), or the node refuses those attributes or marks. The character is
 * then shown as text, and its style is kept in Loro.
 */
function inlineNodeOf(
  schema: Schema,
  value: unknown,
  marks: readonly Mark[],
): Node | null {
  const stored = valueToAttrs(value as Value);
  const type =
    typeof stored?.type === "string" ? schema.nodes[stored.type] : undefined;
  if (type == null || !type.isInline || !type.isLeaf || type.isText) {
    return null;
  }
  try {
    // Marks that exclude one another (two people's at once) keep the one
    // the set keeps, as a text's do, rather than hide the node.
    const set = marks.reduce<readonly Mark[]>(
      (kept, mark) => mark.addToSet(kept),
      Mark.none,
    );
    const node = type.create(valueToAttrs(stored!.attrs as Value), null, set);
    node.check();
    return node;
  } catch {
    return null;
  }
}

/**
 * The mark a style of a LoroText stands for, or null when this schema cannot
 * show it: it has no mark of that name, because another version of the app
 * wrote it, or the value does not make a mark of it.
 */
function markFromStyle(
  schema: Schema,
  name: string,
  value: Value | Attrs | null | undefined,
): Mark | null {
  const type = schema.marks[name];
  if (type == null || value == null) {
    return null;
  }
  try {
    return type.create(valueToAttrs(value));
  } catch {
    return null;
  }
}

function valueToAttrs(value: Value | Attrs | null | undefined): Attrs | null {
  if (
    value != null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !(value instanceof Uint8Array)
  ) {
    return value as Attrs;
  }
  return null;
}

// TODO: extract code about equality into a single file
/**
 * Whether the loro object is equal to the node.
 */
function eqLoroObjNode(
  obj: LoroType,
  node: Node | Node[],
  mapping: LoroNodeMapping,
): boolean {
  if (obj instanceof LoroMap) {
    if (Array.isArray(node) || !eqNodeName(obj, node)) {
      return false;
    }

    const loroChildren = groupLoroChildren(
      new ChildList(
        getLoroMapChildren(obj, holdsBlocks(node), undefined, mapping),
        mapping,
      ),
    );
    const normalizedContent = normalizeNodeContent(node);
    return (
      loroChildren.length === normalizedContent.length &&
      eqAttrs(storedAttrs(obj, node), node.attrs) &&
      normalizedContent.every((childNode, i) => {
        const loroChild = loroChildren[i];
        if (!("texts" in loroChild)) {
          return eqLoroObjNode(loroChild.node, childNode, mapping);
        }
        return (
          Array.isArray(childNode) &&
          eqLoroTextsNodes(loroChild.texts, childNode)
        );
      })
    );
  }

  return (
    obj instanceof LoroText &&
    Array.isArray(node) &&
    eqLoroTextsNodes([obj], node)
  );
}

/**
 * The children of a Loro node as ProseMirror has them: the LoroTexts that
 * follow one another are one run of text, and texts that hold nothing are not
 * there at all.
 */
function groupLoroChildren(
  children: ChildList,
): ({ node: LoroType } | { texts: LoroText[] })[] {
  const out: ({ node: LoroType } | { texts: LoroText[] })[] = [];
  let texts: LoroText[] | null = null;
  for (const child of children.toArray()) {
    if (child instanceof LoroText) {
      if (child.length === 0) {
        continue;
      }
      if (texts == null) {
        texts = [];
        out.push({ texts });
      }
      texts.push(child);
    } else {
      texts = null;
      out.push({ node: child });
    }
  }
  return out;
}

/**
 * Whether LoroTexts, read one after the other, equal a run of text, in the
 * marks this schema can show.
 */
function eqLoroTextsNodes(texts: LoroText[], nodes: Node[]): boolean {
  const total = texts.reduce((sum, text) => sum + text.length, 0);
  if (total !== sizeOfChild(nodes)) {
    return false;
  }
  if (nodes.length === 0) {
    return true;
  }
  const schema = nodes[0].type.schema;
  let offset = 0;
  const runs = nodes.map(pieceOf);
  for (const text of texts) {
    const part = sliceTextRuns(runs, offset, offset + text.length);
    const delta = text.toDelta();
    if (
      delta.map((d) => d.insert ?? "").join("") !==
        part.map((p) => p.insert).join("") ||
      diffTextStyles(schema, delta, part) != null
    ) {
      return false;
    }
    offset += text.length;
  }
  return true;
}

/**
 * The attributes of `node` as its Loro node stores them. Another version of
 * the app may have written more, which this one does not see.
 */
function storedAttrs(obj: LoroMap, node: Node): Attrs {
  const attrs = getLoroMapAttributes(obj);
  return Object.fromEntries(
    Object.keys(node.attrs).map((key) => [key, attrs.get(key) ?? null]),
  );
}

function eqAttrs(attrs1: Attrs, attrs2: Attrs) {
  const keys = Object.keys(attrs1).filter((key) => attrs1[key] !== null);
  let eq =
    keys.length ===
    Object.keys(attrs2).filter((key) => attrs2[key] !== null).length;
  for (let i = 0; eq && i < keys.length; i++) {
    const key = keys[i];
    const l = attrs1[key];
    const r = attrs2[key];
    eq =
      l === r ||
      (typeof l === "object" &&
        l !== null &&
        typeof r === "object" &&
        r !== null &&
        eqAttrs(l, r));
  }
  return eq;
}

function eqNodeName(obj: LoroMap, node: Node | Node[]): boolean {
  return !Array.isArray(node) && obj.get("nodeName") === node.type.name;
}

/**
 * Checks if two nodes (or arrays of nodes) are equal.
 * - If both are the same object, returns true.
 * - If both are single nodes, uses their .eq() method.
 * - If both are arrays, checks that they have the same length and each corresponding node is equal.
 */
function eqMappedNode(
  mapped: Node | Node[] | undefined,
  node: Node | Node[] | undefined,
): boolean {
  // If both are the same reference, they are equal
  if (mapped === node) {
    return true;
  }

  // If both are single nodes (not arrays), compare using .eq()
  if (!Array.isArray(mapped) && !Array.isArray(node) && node) {
    return mapped?.eq(node) ?? false;
  }

  // If both are arrays, check length and each element
  if (Array.isArray(mapped) && Array.isArray(node)) {
    if (mapped.length !== node.length) {
      return false;
    }
    for (let i = 0; i < mapped.length; i++) {
      if (!node[i].eq(mapped[i])) {
        return false;
      }
    }
    return true;
  }

  // Otherwise, not equal
  return false;
}

function normalizeNodeContent(node: Node): (Node | Node[])[] {
  const res: (Node | Node[])[] = [];
  let textNodes: Node[] | null = null;

  node.content.forEach((node, _offset, _i) => {
    if (isRunPiece(node)) {
      if (textNodes == null) {
        textNodes = [];
        res.push(textNodes);
      }
      textNodes.push(node);
    } else {
      res.push(node);
      textNodes = null;
    }
  });

  return res;
}

function computeChildEqualityFactor(
  obj: LoroNode,
  node: Node,
  mapping: LoroNodeMapping,
): {
  factor: number;
  foundMappedChild: boolean;
} {
  // As ProseMirror has them: an empty LoroText is no child of the node, and
  // the LoroTexts of one run of text are one child.
  const loroChildren = groupLoroChildren(
    new ChildList(
      getLoroMapChildren(obj, holdsBlocks(node), undefined, mapping),
      mapping,
    ),
  );
  const loroChildLength = loroChildren.length;

  // A row drawn in its header's order: its cells are not in Loro's order,
  // so they count by the containers they are, not by their places.
  if (isArrangedRow(node)) {
    const ids = new Set<ContainerID>();
    for (const child of loroChildren) {
      if ("node" in child && isContainer(child.node)) ids.add(child.node.id);
    }
    let same = 0;
    node.forEach((cell) => {
      const id = knownContainer(cell, mapping);
      if (id != null && ids.has(id)) same++;
    });
    return { factor: same, foundMappedChild: same > 0 };
  }

  const nodeChildren = normalizeNodeContent(node);
  const nodeChildLength = nodeChildren.length;

  const minLength = Math.min(loroChildLength, nodeChildLength);
  let left = 0;
  let right = 0;

  // "same" when the mapping has that very child of the node for the child of
  // Loro, "equal" when the two only read alike.
  const compare = (
    loroChild: (typeof loroChildren)[number],
    nodeChild: Node | Node[],
  ): "same" | "equal" | null => {
    if ("texts" in loroChild && loroChild.texts.length > 1) {
      return Array.isArray(nodeChild) &&
        eqLoroTextsNodes(loroChild.texts, nodeChild)
        ? "equal"
        : null;
    }
    const child = "texts" in loroChild ? loroChild.texts[0] : loroChild.node;
    if (isContainer(child) && eqMappedNode(mapping.get(child.id), nodeChild)) {
      return "same"; // good match!
    }
    return eqLoroObjNode(child, nodeChild, mapping) ? "equal" : null;
  };

  let foundMappedChild = false;
  for (; left < minLength; left++) {
    const found = compare(loroChildren[left], nodeChildren[left]);
    if (found == null) {
      break;
    }
    foundMappedChild ||= found === "same";
  }
  for (; left + right < minLength; right++) {
    const found = compare(
      loroChildren[loroChildLength - right - 1],
      nodeChildren[nodeChildLength - right - 1],
    );
    if (found == null) {
      break;
    }
    foundMappedChild ||= found === "same";
  }
  return {
    factor: left + right,
    foundMappedChild,
  };
}

export function createLoroMap(
  parentList: ChildList,
  pos: number | null,
  node: Node,
  mapping: LoroNodeMapping,
  adopt = true,
): LoroMap {
  // A node that already has its container somewhere is on the page a second
  // time: the copy is written whole, and takes nothing from the first.
  const elsewhere =
    knownContainer(node, mapping) != null ||
    (WRITE?.taken.has(node) ?? false) ||
    removedHolding(node);
  adopt &&= !elsewhere;
  const index = pos ?? parentList.length;
  const obj = parentList
    .insertContainer(index, new LoroMap())
    .getAttached()! as LoroNode;

  if (elsewhere && WRITE != null) {
    // Before the blocks under it: a block comes before those it holds.
    const tree = blockTreeAbove(obj);
    if (tree != null) {
      WRITE.copies.push({ node, id: obj.id, tree });
    }
  }
  obj.set("nodeName", node.type.name);

  const attrs = getLoroMapAttributes(obj);
  for (const [key, value] of Object.entries(node.attrs)) {
    if (value !== null) {
      attrs.set(key, value);
    }
  }

  const kids = getLoroMapChildren(obj, holdsBlocks(node), undefined, mapping);
  const children = new ChildList(kids, mapping);
  const arranged = isArrangedRow(node);
  normalizeNodeContent(node).forEach((child, _i) => {
    // An empty cell drawn for a column the row has no cell for: not written.
    if (arranged && !Array.isArray(child) && FILLER_NODES.has(child)) {
      return;
    }
    if (adopt && kids instanceof TreeKids && !Array.isArray(child)) {
      // A block the change left as it is, wrapped in this new one.
      const found = adoptable(child, kids.tree, kids.parent);
      if (found != null) {
        WRITE!.placed.add(found.data.id);
        WRITE!.leaving.delete(found.data.id);
        const from = found.parent();
        forgetKids(mapping, (from?.data ?? kids.tree.parent()!).id);
        forgetKids(mapping, obj.id);
        kids.adopt(kids.length, found);
        return;
      }
    }
    createLoroChild(children, null, child, mapping, adopt);
  });

  rememberContainer(node, obj.id);
  mapping.set(obj.id, node);
  WRITE?.fresh.add(node);
  return obj;
}

export function updateLoroMap(
  obj: LoroNode,
  node: Node,
  mapping: LoroNodeMapping,
  hint: LocalChangeHint | null = null,
  moved: ReadonlySet<Node> = NOTHING_MOVED,
) {
  const previous = mapping.get(obj.id);
  // In a tree: a node that has a container elsewhere, or had one that this
  // change gave away, is here a second time.
  const copy =
    WRITE != null &&
    previous !== node &&
    (WRITE.taken.has(node) ||
      (knownBefore(node, mapping) ?? obj.id) !== obj.id);
  mapping.set(obj.id, node);
  rememberContainer(node, obj.id);
  if (previous === node) {
    // This container already equals this very node.
    return;
  }
  if (WRITE != null) {
    WRITE.fresh.add(node);
    if (previous != null && !Array.isArray(previous)) {
      WRITE.taken.add(previous);
    }
  }
  // The children of a node that was completed for the schema are not those
  // of its container: compare with what Loro has.
  const known =
    previous == null || Array.isArray(previous) || FILLED_NODES.has(previous)
      ? undefined
      : previous;

  if (!eqNodeName(obj, node)) {
    // The container stays, with its children, when the type of a block
    // changes, so that what someone else is typing in it at the same moment
    // is kept. See `keepsContainerOnRename` for when this is done. The
    // attributes of the old type that the new one does not have go.
    const attrs = getLoroMapAttributes(obj);
    const from = storedNodeType(obj, node.type.schema);
    for (const key of Object.keys(from?.spec.attrs ?? {})) {
      if (!(key in node.attrs)) {
        attrs.delete(key);
      }
    }
    obj.set(NODE_NAME_KEY, node.type.name);
  }

  updateLoroMapAttributes(obj, node, mapping);
  if (!copy) {
    updateLoroMapChildren(obj, node, mapping, hint, known, moved);
    return;
  }
  const write = WRITE!;
  write.copying++;
  try {
    updateLoroMapChildren(obj, node, mapping, hint, known, moved);
  } finally {
    write.copying--;
  }
}

/**
 * Whether a Loro node can become `node`, of another type, in place. Only
 * between textblocks that take the same content and the same marks: whatever
 * someone else puts into the container at the same moment then fits the new
 * type as well.
 */
function keepsContainerOnRename(obj: LoroMap, node: Node): boolean {
  const type = storedNodeType(obj, node.type.schema);
  return (
    type != null &&
    type.isTextblock &&
    node.type.isTextblock &&
    type.spec.content === node.type.spec.content &&
    type.spec.marks === node.type.spec.marks
  );
}

/** The type a Loro node has in `schema`, if `schema` has it. */
function storedNodeType(obj: LoroMap, schema: Schema) {
  const name = obj.get(NODE_NAME_KEY);
  return typeof name === "string" ? (schema.nodes[name] ?? null) : null;
}

export function getLoroMapAttributes(
  obj: LoroMap,
): LoroMap<{ [key: string]: string }> {
  return obj.getOrCreateContainer(ATTRIBUTES_KEY, new LoroMap());
}

/**
 * The attributes of a node of `type` its Loro map holds, read one key at a
 * time: only those the schema has, as `schema.node` takes no others. A
 * container under one of them (which this binding never writes, though
 * another version of an app may) is read whole, as `toJSON()` would, so
 * that its value is shown and written back.
 *
 * Not with the map's `toJSON()`: once a document's state passes 1 MiB, Loro
 * reads the whole document for each call (loro-dev/loro#1434), and a page
 * read block by block would take time in the square of its size.
 */
function readAttributes(attrs: LoroMap, type: NodeType): Attrs {
  return Object.fromEntries(
    Object.keys(type.spec.attrs ?? {}).flatMap((key) => {
      const value: unknown = attrs.get(key);
      if (value === undefined) {
        return [];
      }
      return [[key, isContainer(value) ? value.toJSON() : value]];
    }),
  );
}

/**
 * Writes the attributes of `node` to its Loro node. Only the attributes the
 * schema has for its type are written: another version of the app may have
 * more, kept in Loro, and this one does not see them.
 */
export function updateLoroMapAttributes(
  obj: LoroMap,
  node: Node,
  _mapping: LoroNodeMapping,
): void {
  const attrs = getLoroMapAttributes(obj);

  for (const [key, value] of Object.entries(node.attrs)) {
    if (value !== null) {
      if (!equalityDeep(attrs.get(key), value)) {
        attrs.set(key, value);
      }
    } else {
      attrs.delete(key);
    }
  }
}

export function getLoroMapChildren(
  obj: LoroNode,
  /** Whether the node holds blocks: they can then be in a tree. */
  blocks = false,
  /** Blocks of a tree to leave out: see `arrangeBlocks`. */
  hide?: ReadonlySet<ContainerID>,
  /** The mapping that keeps what is read of a tree. */
  mapping?: LoroNodeMapping,
): Kids {
  const existing: unknown = obj.get(CHILDREN_KEY);
  if (existing instanceof LoroList) {
    return existing as LoroChildrenListType;
  }
  const under = blocks ? treeUnder(obj, true) : null;
  if (under != null) {
    return new TreeKids(under.tree, under.parent, obj.id, hide, mapping);
  }
  return obj.getOrCreateContainer(
    CHILDREN_KEY,
    new LoroList(),
  ) as LoroChildrenListType;
}

/** Whether `mapped` is the very node, or the very text nodes, given. */
function isMappedNode(
  mapped: Node | Node[] | undefined,
  node: Node | Node[] | undefined,
): boolean {
  if (mapped === node) {
    return mapped !== undefined;
  }
  return (
    Array.isArray(mapped) &&
    Array.isArray(node) &&
    mapped.length === node.length &&
    mapped.every((text, i) => text === node[i])
  );
}

function sizeOfChild(child: Node | Node[]): number {
  return Array.isArray(child)
    ? child.reduce((sum, text) => sum + text.nodeSize, 0)
    : child.nodeSize;
}

/**
 * The children of a textblock: text, and inline nodes such as a mention or an
 * image.
 *
 * Both sides are read as text cut by inline nodes. Loro has one or more
 * LoroTexts between two inline nodes (or none, where there is no text yet),
 * ProseMirror has one run of text there (or none). The inline nodes are
 * matched first, by identity and then by content, from both ends. Then each
 * stretch of text is written into the LoroTexts that already hold it, so that
 * adding or removing an inline node does not move the text around it to
 * another LoroText, where someone else's caret and typing would not follow.
 *
 * A LoroText is never deleted here, only emptied: someone else may be typing
 * in it at the same moment.
 */
function updateInlineChildren(
  obj: LoroNode,
  node: Node,
  mapping: LoroNodeMapping,
  hint: LocalChangeHint | null,
): void {
  const loroChildren = new ChildList(getLoroMapChildren(obj), mapping);

  // Loro: the LoroTexts before each inline node, then those after the last.
  const oldGaps: LoroText[][] = [[]];
  const oldSeps: { child: LoroType; index: number }[] = [];
  loroChildren.toArray().forEach((child, index) => {
    if (child instanceof LoroText) {
      oldGaps[oldGaps.length - 1].push(child);
    } else {
      oldSeps.push({ child, index });
      oldGaps.push([]);
    }
  });

  // ProseMirror: the same, with the offset at which each run of text starts.
  const newGaps: Node[][] = [[]];
  const gapStart: number[] = [0];
  const newSeps: Node[] = [];
  let contentOffset = 0;
  node.forEach((child) => {
    contentOffset += child.nodeSize;
    if (isRunPiece(child)) {
      newGaps[newGaps.length - 1].push(child);
    } else {
      newSeps.push(child);
      newGaps.push([]);
      gapStart.push(contentOffset);
    }
  });
  const textOf = (run: Node[]) => run.map(insertOf).join("");

  const oldCount = oldSeps.length;
  const newCount = newSeps.length;
  const minCount = Math.min(oldCount, newCount);
  const isSame = (sep: { child: LoroType }, child: Node) =>
    sep.child instanceof LoroMap && mapping.get(sep.child.id) === child;
  const isEqual = (sep: { child: LoroType }, child: Node) => {
    if (
      !(sep.child instanceof LoroMap) ||
      !(
        eqMappedNode(mapping.get(sep.child.id), child) ||
        eqLoroObjNode(sep.child, child, mapping)
      )
    ) {
      return false;
    }
    updateLoroMap(sep.child as LoroNode, child, mapping, hint);
    return true;
  };
  let left = 0;
  let right = 0;
  while (left < minCount && isSame(oldSeps[left], newSeps[left])) {
    left++;
  }
  while (
    left + right < minCount &&
    isSame(oldSeps[oldCount - right - 1], newSeps[newCount - right - 1])
  ) {
    right++;
  }
  while (left + right < minCount && isEqual(oldSeps[left], newSeps[left])) {
    left++;
  }
  while (
    left + right < minCount &&
    isEqual(oldSeps[oldCount - right - 1], newSeps[newCount - right - 1])
  ) {
    right++;
  }

  // Where the local change starts, as an offset in the text of a run.
  const nearIn = (gap: number): number | null => {
    if (hint == null || hint.parent !== node) {
      return null;
    }
    const inside = hint.offset - gapStart[gap];
    return inside >= 0 && inside <= textOf(newGaps[gap]).length ? inside : null;
  };
  const syncGap = (
    texts: LoroText[],
    run: Node[],
    at: number,
    near: number | null,
  ) => {
    if (texts.length > 0) {
      if (run.length > 0) {
        updateLoroTexts(texts, run, mapping, near);
      } else {
        clearLoroTexts(texts, mapping);
      }
    } else if (run.length > 0) {
      createLoroText(loroChildren, at, run, mapping);
    }
  };

  // From the end to the start, so that the indices on the left still hold.

  // The text after each inline node that stays, at the end.
  for (let i = 0; i < right; i++) {
    syncGap(
      oldGaps[oldCount - i],
      newGaps[newCount - i],
      oldSeps[oldCount - i - 1].index + 1,
      nearIn(newCount - i),
    );
  }

  // Between the inline nodes that stay: the ones removed, the ones added, and
  // the text around them.
  const removed = oldSeps.slice(left, oldCount - right);
  const added = newSeps.slice(left, newCount - right);
  const regionStart = left > 0 ? oldSeps[left - 1].index + 1 : 0;
  const regionEnd =
    right > 0 ? oldSeps[oldCount - right].index : loroChildren.length;
  if (
    removed.length === added.length &&
    removed.every(
      (sep, i) =>
        sep.child instanceof LoroMap && eqNodeName(sep.child, added[i]),
    )
  ) {
    // The same inline nodes, changed in place (or none at all: plain typing).
    for (let j = added.length; j >= 0; j--) {
      syncGap(
        oldGaps[left + j],
        newGaps[left + j],
        j < removed.length ? removed[j].index : regionEnd,
        nearIn(left + j),
      );
      if (j > 0) {
        updateLoroMap(
          removed[j - 1].child as LoroNode,
          added[j - 1],
          mapping,
          hint,
        );
      }
    }
  } else {
    for (let j = removed.length - 1; j >= 0; j--) {
      // Inline nodes that follow one another go in one deletion.
      let count = 1;
      while (j > 0 && removed[j - 1].index === removed[j].index - 1) {
        j--;
        count++;
      }
      for (let k = 0; k < count; k++) {
        const child = removed[j + k].child;
        if (isContainer(child)) {
          forgetDeleted((child as LoroContainer).id, mapping);
        }
      }
      loroChildren.delete(removed[j].index, count);
    }
    // The LoroTexts that were around the removed nodes now follow one another.
    const texts = oldGaps.slice(left, oldCount - right + 1).flat();
    const runs = newGaps.slice(left, newCount - right + 1);
    const before = texts.map((text) => text.toString());
    const runTexts = runs.map(textOf);
    // Where each run starts in the new text of the region.
    const runStart: number[] = [];
    let total = 0;
    for (const text of runTexts) {
      runStart.push(total);
      total += text.length;
    }
    let near: number | null = null;
    if (hint != null && hint.parent === node) {
      for (let j = 0; j < runs.length && near == null; j++) {
        const start = gapStart[left + j];
        if (hint.offset < start) {
          near = runStart[j];
        } else if (hint.offset <= start + runTexts[j].length) {
          near = runStart[j] + hint.offset - start;
        }
      }
    }
    // Where an offset of the old text is in the new one.
    const diff = diffText(before.join(""), runTexts.join(""), near);
    const moved = (offset: number): number =>
      offset <= diff.index
        ? offset
        : offset >= diff.index + diff.remove
          ? offset + diff.insert.length - diff.remove
          : diff.index;
    // Each LoroText goes to the run in which its text starts.
    const runOf: number[] = [];
    let start = 0;
    let run = 0;
    for (const text of before) {
      const at = moved(start);
      while (
        run < runs.length - 1 &&
        at >= runStart[run] + runTexts[run].length
      ) {
        run++;
      }
      runOf.push(run);
      start += text.length;
    }
    for (let j = runs.length - 1; j >= 0; j--) {
      const first = runOf.findIndex((r) => r >= j);
      const from = first < 0 ? texts.length : first;
      const mine = texts.filter((_, i) => runOf[i] === j);
      const inside = near == null ? null : near - runStart[j];
      syncGap(
        mine,
        runs[j],
        regionStart + from,
        inside != null && inside >= 0 && inside <= runTexts[j].length
          ? inside
          : null,
      );
      if (j > 0) {
        createLoroChild(
          loroChildren,
          regionStart + from,
          added[j - 1],
          mapping,
        );
      }
    }
  }

  // The text before each inline node that stays, at the start.
  for (let i = left - 1; i >= 0; i--) {
    syncGap(oldGaps[i], newGaps[i], oldSeps[i].index, nearIn(i));
  }
}

export function updateLoroMapChildren(
  obj: LoroNode,
  node: Node,
  mapping: LoroNodeMapping,
  hint: LocalChangeHint | null = null,
  /** The node this container was last known to equal, if any. */
  previous?: Node,
  /** Blocks the change moved: see `movedBlocks`. */
  moved: ReadonlySet<Node> = NOTHING_MOVED,
): void {
  if (node.inlineContent) {
    updateInlineChildren(obj, node, mapping, hint);
    return;
  }
  if (isArrangedRow(node)) {
    updateRowCells(obj, node, mapping, hint, moved);
    return;
  }

  let kids = getLoroMapChildren(obj, true, undefined, mapping);
  if (kids instanceof TreeKids) {
    const arranged = arrangeBlocks(
      kids,
      obj.id,
      node,
      mapping,
      moved,
      previous != null && !previous.inlineContent ? previous : undefined,
    );
    if (arranged.touched) {
      // The blocks under this parent are no longer those of `previous`.
      previous = undefined;
      kids = getLoroMapChildren(obj, true, arranged.hide, mapping);
    }
  }
  const loroChildren = new ChildList(kids, mapping);
  const loroChildLength = loroChildren.length;

  const nodeChildren = normalizeNodeContent(node);
  const nodeChildLength = nodeChildren.length;

  const minLength = Math.min(nodeChildLength, loroChildLength);
  let left = 0;
  let right = 0;

  // A node that holds blocks, such as the document itself, and that was last
  // known to equal `previous`, child for child. Its unchanged children are
  // then found by comparing ProseMirror nodes, and only the changed ones are
  // read from Loro: a keystroke does not cost a read of every block.
  const known =
    previous != null &&
    !previous.inlineContent &&
    previous.childCount === loroChildLength
      ? previous
      : null;

  // Whether the child of Loro at `loroIndex` is known to be this very node.
  const isSame = (loroIndex: number, child: Node | Node[]): boolean => {
    if (known != null) {
      return known.child(loroIndex) === child;
    }
    const loroChild = loroChildren.get(loroIndex);
    return (
      loroChild != null &&
      (!isContainer(loroChild) ||
        isMappedNode(mapping.get(loroChild.id), child))
    );
  };

  // The node that the child of Loro at `loroIndex` was last known to be.
  const nodeAt = (loroIndex: number): Node | undefined => {
    if (known != null) {
      return known.child(loroIndex);
    }
    const loroChild = loroChildren.get(loroIndex);
    const mapped = isContainer(loroChild)
      ? mapping.get(loroChild.id)
      : undefined;
    return Array.isArray(mapped) ? undefined : mapped;
  };

  // The blocks of the node as it is now, by identity.
  const present = new Set(
    nodeChildren.filter((child): child is Node => !Array.isArray(child)),
  );

  // Whether it has the content of this node. If so, the node takes its place
  // in the mapping, with everything under it. Not when the node is a block
  // the change moved, nor when the block that had this container is still on
  // the page somewhere: a moved block keeps or loses its own container, and
  // a block it passes keeps its own, even when both are empty paragraphs.
  const isEqual = (loroIndex: number, child: Node | Node[]): boolean => {
    if (!Array.isArray(child) && moved.has(child)) {
      return false;
    }
    if (known != null && !known.child(loroIndex).eq(child as Node)) {
      return false;
    }
    const loroChild = loroChildren.get(loroIndex);
    if (loroChild == null || !isContainer(loroChild)) {
      return loroChild != null;
    }
    const was = nodeAt(loroIndex);
    if (was != null && was !== child && present.has(was)) {
      return false;
    }
    // Nor when this node was given a block of its own, in a tree: it keeps
    // that one, and does not take another that happens to hold the same.
    if (WRITE != null && !Array.isArray(child)) {
      const write = WRITE;
      const own = knownBefore(child, mapping, (id) => !write.placed.has(id));
      if (own != null && own !== loroChild.id) {
        return false;
      }
    }
    if (
      known == null &&
      !eqMappedNode(mapping.get(loroChild.id), child) &&
      !eqLoroObjNode(loroChild, child, mapping)
    ) {
      return false;
    }
    if (Array.isArray(child)) {
      mapping.set(loroChild.id, child);
    } else {
      updateLoroMap(loroChild as LoroNode, child, mapping, hint, moved);
    }
    return true;
  };

  // First by identity: the children this change did not touch. Two children
  // with the same content, such as two empty paragraphs, are two different
  // children, each with its own container that someone else may be typing
  // in. Only identity tells which of them is still there.
  for (; left < minLength; left++) {
    if (!isSame(left, nodeChildren[left])) {
      break;
    }
  }
  for (; right + left < minLength; right++) {
    if (
      !isSame(
        loroChildLength - right - 1,
        nodeChildren[nodeChildLength - right - 1],
      )
    ) {
      break;
    }
  }
  // Then by content, only among the children the change did touch: after
  // Enter at the start or the end of a block, ProseMirror has the text of
  // that block in a new node, and the block keeps its container.
  for (; right + left < minLength; left++) {
    if (!isEqual(left, nodeChildren[left])) {
      break;
    }
  }
  for (; right + left < minLength; right++) {
    if (
      !isEqual(
        loroChildLength - right - 1,
        nodeChildren[nodeChildLength - right - 1],
      )
    ) {
      break;
    }
  }

  // What is left differs. Among it, the children that are still there but
  // at another place keep their container: when a block is moved, its
  // neighbours are not written again with one another's text, which would
  // put what someone else is typing in one of them into the wrong block.
  // Loro cannot move a container in a list, so the moved block itself is
  // deleted and created again. Which block that is, the change says: a block
  // it moved is given up before one it did not, so that when two neighbours
  // change places it is the one that moved which is written again.
  const loroStop = loroChildLength - right;
  const nodeStop = nodeChildLength - right;
  const kept: [number, number][] =
    loroStop - left > 1 || nodeStop - left > 1
      ? keptInOrder(left, loroStop, nodeStop, nodeChildren, nodeAt, moved)
      : [];

  // The children of what is left that do not keep their container: each is
  // created again at its place. The container one of them had is not given
  // to another child, or what someone else is typing in the first would end
  // up in the second.
  const stays = new Set(kept.map(([, at]) => nodeChildren[at]));
  const recreated = new Set(
    nodeChildren.slice(left, nodeStop).filter((child) => !stays.has(child)),
  );
  const freeFor = (loroChild: LoroMap, child: Node | Node[]): boolean => {
    const was = mapping.get(loroChild.id);
    return was == null || was === child || !recreated.has(was);
  };

  // Walk one stretch of both sides together: the children of Loro from
  // `loroLeft` and those of the node from `nodeLeft`, leaving alone the last
  // `loroRight` and `nodeRight` of each.
  const walk = (
    loroLeft: number,
    nodeLeft: number,
    loroRight: number,
    nodeRight: number,
  ): void => {
    const loroEnd = () => loroChildren.length - loroRight;
    const nodeEnd = () => nodeChildLength - nodeRight;
    // Offset of `nodeChildren[nodeLeft]` in the content of `node`.
    let offset = 0;
    if (hint != null && hint.parent === node) {
      for (let i = 0; i < nodeLeft; i++) {
        offset += sizeOfChild(nodeChildren[i]);
      }
    }

    while (loroLeft < loroEnd() && nodeLeft < nodeEnd()) {
      const leftLoro = loroChildren.get(loroLeft);
      const leftNode = nodeChildren[nodeLeft];

      if (leftLoro instanceof LoroText) {
        // Every LoroText up to the next node backs the same run of text.
        const texts = [leftLoro];
        while (loroLeft + texts.length < loroEnd()) {
          const next = loroChildren.get(loroLeft + texts.length);
          if (!(next instanceof LoroText)) {
            break;
          }
          texts.push(next);
        }
        if (Array.isArray(leftNode)) {
          updateLoroTexts(
            texts,
            leftNode,
            mapping,
            hint != null && hint.parent === node ? hint.offset - offset : null,
          );
          offset += sizeOfChild(leftNode);
          nodeLeft += 1;
        } else {
          // No text here in ProseMirror any more.
          clearLoroTexts(texts, mapping);
        }
        loroLeft += texts.length;
        continue;
      }

      if (Array.isArray(leftNode)) {
        // Text where Loro has none yet.
        createLoroText(loroChildren, loroLeft, leftNode, mapping);
        offset += sizeOfChild(leftNode);
        loroLeft += 1;
        nodeLeft += 1;
        continue;
      }

      const rightLoro = loroChildren.get(loroEnd() - 1);
      const rightNode = nodeChildren[nodeEnd() - 1];

      let updateLeft =
        leftLoro instanceof LoroMap &&
        eqNodeName(leftLoro, leftNode) &&
        freeFor(leftLoro, leftNode);
      let updateRight =
        rightLoro instanceof LoroMap &&
        eqNodeName(rightLoro, rightNode) &&
        freeFor(rightLoro, rightNode);

      if (updateLeft && updateRight) {
        // decide which which element to update
        const leftEquality = computeChildEqualityFactor(
          leftLoro as LoroNode,
          leftNode as Node,
          mapping,
        );
        const rightEquality = computeChildEqualityFactor(
          rightLoro as LoroNode,
          rightNode as Node,
          mapping,
        );

        if (leftEquality.foundMappedChild && !rightEquality.foundMappedChild) {
          updateRight = false;
        } else if (
          rightEquality.foundMappedChild &&
          !leftEquality.foundMappedChild
        ) {
          updateLeft = false;
        } else if (leftEquality.factor < rightEquality.factor) {
          updateLeft = false;
        } else {
          updateRight = false;
        }
      }

      if (updateLeft) {
        updateLoroMap(leftLoro as LoroNode, leftNode, mapping, hint, moved);
        offset += leftNode.nodeSize;
        loroLeft += 1;
        nodeLeft += 1;
      } else if (updateRight) {
        updateLoroMap(
          rightLoro as LoroNode,
          rightNode as Node,
          mapping,
          hint,
          moved,
        );
        loroRight += 1;
        nodeRight += 1;
      } else if (
        leftLoro instanceof LoroMap &&
        freeFor(leftLoro, leftNode) &&
        keepsContainerOnRename(leftLoro, leftNode)
      ) {
        // The same block, turned into another type.
        updateLoroMap(leftLoro as LoroNode, leftNode, mapping, hint, moved);
        offset += leftNode.nodeSize;
        loroLeft += 1;
        nodeLeft += 1;
      } else {
        // recreate the element at left
        if (isContainer(leftLoro) && loroChildren.holds(leftLoro.id)) {
          forgetDeleted(leftLoro.id, mapping);
        }
        // The new one first: a child the editor does not show that follows
        // the old one then stays after the new one.
        createLoroChild(loroChildren, loroLeft, leftNode, mapping);
        loroChildren.delete(loroLeft + 1, 1);
        offset += leftNode.nodeSize;
        loroLeft += 1;
        nodeLeft += 1;
      }
    }

    // What Loro still has and ProseMirror does not. A LoroText is emptied and
    // kept, so that concurrent edits to the same LoroText are not lost with it.
    while (loroLeft < loroEnd()) {
      const child = loroChildren.get(loroLeft);
      if (child instanceof LoroText) {
        clearLoroTexts([child], mapping);
        loroLeft += 1;
        continue;
      }
      // Everything up to the next LoroText goes in one deletion.
      let count = 0;
      while (loroLeft + count < loroEnd()) {
        const next = loroChildren.get(loroLeft + count);
        if (next instanceof LoroText) {
          break;
        }
        // One that another parent took meanwhile keeps its node.
        if (
          isContainer(next) &&
          loroChildren.holds((next as LoroContainer).id)
        ) {
          forgetDeleted((next as LoroContainer).id, mapping);
        }
        count += 1;
      }
      loroChildren.delete(loroLeft, count);
    }

    // What ProseMirror has and Loro does not yet.
    for (; nodeLeft < nodeEnd(); nodeLeft++) {
      createLoroChild(loroChildren, loroLeft, nodeChildren[nodeLeft], mapping);
      loroLeft += 1;
    }
  };

  // The stretches between the children that stay, from left to right. What
  // is on the right of a stretch is counted from the end, which the changes
  // made on its left do not move.
  let nodeFrom = left;
  let loroDone = loroChildLength - left;
  for (const [loroIndex, nodeIndex] of kept) {
    walk(
      loroChildren.length - loroDone,
      nodeFrom,
      loroChildLength - loroIndex,
      nodeChildLength - nodeIndex,
    );
    loroDone = loroChildLength - loroIndex - 1;
    nodeFrom = nodeIndex + 1;
  }
  walk(loroChildren.length - loroDone, nodeFrom, right, right);
}

/**
 * The children that a change left as they are but not where they were, as
 * pairs of [index in Loro, index in the node], both increasing: the longest
 * such series, so that as few containers as possible are created again.
 * When the change moved some of them (`moved`, see `movedBlocks`), the
 * series that keeps the most of the others, so that a moved block is the
 * one created again rather than a neighbour it passed.
 */
function keptInOrder(
  from: number,
  loroStop: number,
  nodeStop: number,
  nodeChildren: (Node | Node[])[],
  nodeAt: (loroIndex: number) => Node | undefined,
  moved: ReadonlySet<Node>,
): [number, number][] {
  const loroIndexOf = new Map<Node, number>();
  for (let i = from; i < loroStop; i++) {
    const known = nodeAt(i);
    if (known != null) {
      loroIndexOf.set(known, i);
    }
  }
  if (loroIndexOf.size === 0) {
    return [];
  }
  // The children that are in both, in node order, with their Loro index.
  const pairs: [number, number][] = [];
  for (let k = from; k < nodeStop; k++) {
    const child = nodeChildren[k];
    const loroIndex = Array.isArray(child) ? undefined : loroIndexOf.get(child);
    if (loroIndex !== undefined) {
      pairs.push([loroIndex, k]);
    }
  }
  const anyMoved = pairs.some(([, k]) => moved.has(nodeChildren[k] as Node));
  return anyMoved
    ? heaviestInOrder(pairs, (k) =>
        // One block the change did not move outweighs all those it did.
        moved.has(nodeChildren[k] as Node) ? 1 : pairs.length + 1,
      )
    : longestInOrder(pairs);
}

/** The longest series of `pairs` whose first numbers increase. */
function longestInOrder(pairs: [number, number][]): [number, number][] {
  const tails: number[] = [];
  const before: number[] = new Array(pairs.length).fill(-1);
  pairs.forEach(([loroIndex], at) => {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (pairs[tails[middle]][0] < loroIndex) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    before[at] = low > 0 ? tails[low - 1] : -1;
    tails[low] = at;
  });
  const series: [number, number][] = [];
  for (
    let at = tails.length > 0 ? tails[tails.length - 1] : -1;
    at >= 0;
    at = before[at]
  ) {
    series.unshift(pairs[at]);
  }
  return series;
}

/**
 * The series of `pairs` whose first numbers increase and whose weights, by
 * second number, add up to the most.
 */
function heaviestInOrder(
  pairs: [number, number][],
  weightOf: (second: number) => number,
): [number, number][] {
  // Ranks of the first numbers, from 1, for a Fenwick tree of the best
  // series ending at or below each rank.
  const ranks = new Map<number, number>();
  [...pairs]
    .map(([first]) => first)
    .sort((x, y) => x - y)
    .forEach((first, i) => ranks.set(first, i + 1));
  const size = pairs.length;
  const bestWeight: number[] = new Array(size + 1).fill(0);
  const bestAt: number[] = new Array(size + 1).fill(-1);
  const total: number[] = new Array(size).fill(0);
  const before: number[] = new Array(size).fill(-1);
  pairs.forEach(([first, second], at) => {
    const rank = ranks.get(first) ?? 1;
    // The best series that ends below this rank.
    let weight = 0;
    let from = -1;
    for (let i = rank - 1; i > 0; i -= i & -i) {
      if (bestWeight[i] > weight) {
        weight = bestWeight[i];
        from = bestAt[i];
      }
    }
    total[at] = weight + weightOf(second);
    before[at] = from;
    for (let i = rank; i <= size; i += i & -i) {
      if (total[at] > bestWeight[i]) {
        bestWeight[i] = total[at];
        bestAt[i] = at;
      }
    }
  });
  let end = -1;
  for (let at = 0; at < size; at++) {
    if (end < 0 || total[at] > total[end]) {
      end = at;
    }
  }
  const series: [number, number][] = [];
  for (let at = end; at >= 0; at = before[at]) {
    series.unshift(pairs[at]);
  }
  return series;
}

/** Forget what was read of everything a container holds. */
function forgetInside(container: unknown, mapping: LoroNodeMapping): void {
  if (container instanceof LoroText) {
    mapping.delete(container.id);
    return;
  }
  if (container instanceof LoroList) {
    mapping.delete(container.id);
    CHILD_IDS.get(mapping)?.delete(container.id);
    for (const child of container.toArray()) {
      if (isContainer(child)) {
        forgetInside(child, mapping);
      }
    }
    return;
  }
  if (!(container instanceof LoroMap)) {
    return;
  }
  mapping.delete(container.id);
  forgetKids(mapping, container.id);
  for (const value of container.values()) {
    if (isContainer(value) && !(value instanceof LoroTree)) {
      forgetInside(value, mapping);
    }
  }
  // In a tree of blocks: the blocks under it too.
  const under = treeUnder(container as LoroMap, false);
  const nodes =
    under == null
      ? []
      : under.parent == null
        ? under.tree.roots()
        : (under.tree.getNodeByID(under.parent)?.children() ?? []);
  for (const node of nodes) {
    forgetInside(node.data, mapping);
  }
}

export function clearChangedNodes(
  doc: LoroDocType,
  event: LoroEventBatch,
  mapping: LoroNodeMapping,
) {
  const lists = CHILD_IDS.get(mapping);
  const clearAbove = (obj: LoroContainer | undefined) => {
    let parentObj = obj != null ? ownerOf(obj) : undefined;
    while (parentObj) {
      mapping.delete(parentObj.id);
      parentObj = ownerOf(parentObj);
    }
  };
  for (const e of event.events) {
    mapping.delete(e.target);
    // A list of children that changed is read again.
    lists?.delete(e.target);
    const obj = doc.getContainerById(e.target) as LoroContainer | undefined;
    if (obj == null) {
      continue;
    }
    clearAbove(obj);
    if (e.diff.type !== "tree" || !(obj instanceof LoroTree)) {
      continue;
    }
    // The blocks under each parent that gained or lost one are read again.
    const holder = obj.parent();
    const changed = (parent: TreeID | undefined) => {
      const data = parent != null ? obj.getNodeByID(parent)?.data : holder;
      if (data == null) {
        return;
      }
      mapping.delete(data.id);
      forgetKids(mapping, data.id);
      clearAbove(data as LoroContainer);
    };
    for (const item of e.diff.diff) {
      // A block that is deleted and comes back in one batch, because someone
      // else still holds it, is reported as created again, and nothing says
      // which of its blocks left meanwhile: what is under it is read again.
      const own = `cid:${item.target}:Map` as ContainerID;
      forgetKids(mapping, own);
      if (item.action === "create") {
        mapping.delete(own);
        // One that comes back was read before, and what changed in it while
        // it was deleted was not reported: all of it is read again.
        forgetInside(obj.getNodeByID(item.target)?.data, mapping);
        changed(item.parent);
      } else if (item.action === "delete") {
        mapping.delete(own);
        changed(item.oldParent);
      } else {
        // One that comes from under a deleted block, as `rescueBlocks`
        // moves it, comes back as well.
        if (item.oldParent != null && deletedNode(obj, item.oldParent)) {
          mapping.delete(own);
          forgetInside(obj.getNodeByID(item.target)?.data, mapping);
        }
        changed(item.parent);
        changed(item.oldParent);
      }
    }
  }
}

function deletedNode(tree: LoroTree, id: TreeID): boolean {
  try {
    return tree.isNodeDeleted(id);
  } catch {
    return false;
  }
}

/**
 * Call with the node the editor holds for `obj` once a change that came from
 * Loro is in the editor. The editor's nodes are the ones the mapping has,
 * except where the change was applied as a smaller replacement: there the
 * editor made copies of its own. The mapping takes the editor's copies, so
 * that an untouched node is known by its identity on the next local change.
 */
export function adoptEditorNodes(
  obj: LoroNode,
  node: Node,
  mapping: LoroNodeMapping,
): void {
  const built = mapping.get(obj.id);
  if (
    built == null ||
    built === node ||
    Array.isArray(built) ||
    !built.eq(node)
  ) {
    // Already the editor's node, or not the node that was built from Loro.
    return;
  }
  mapping.set(obj.id, node);
  rememberContainer(node, obj.id);
  if (FILLED_NODES.has(built)) {
    markFilled(node);
  }

  const list = readKids(obj, holdsBlocks(node), mapping);
  if (list == null) {
    return;
  }
  const children = new ChildList(list, mapping);
  if (isArrangedRow(built)) {
    // Its cells are not in the order of their containers: each is found by
    // the cell it is a copy of, and an empty cell drawn stays one.
    const cells = children.toArray();
    built.forEach((cell, _offset, i) => {
      const copy = node.child(i);
      if (copy === cell) {
        return;
      }
      if (FILLER_NODES.has(cell)) {
        FILLER_NODES.add(copy);
        return;
      }
      const id = knownContainer(cell, mapping);
      const own = cells.find((child) => child.id === id);
      if (own instanceof LoroMap) {
        adoptEditorNodes(own as LoroNode, copy, mapping);
      }
    });
    return;
  }
  const nodeChildren = normalizeNodeContent(node);
  if (children.length !== nodeChildren.length) {
    return;
  }
  const builtChildren = normalizeNodeContent(built);
  nodeChildren.forEach((child, i) => {
    if (child === builtChildren[i]) {
      return;
    }
    const loroChild = children.get(i);
    if (Array.isArray(child)) {
      if (loroChild instanceof LoroText) {
        mapping.set(loroChild.id, child);
      }
    } else if (loroChild instanceof LoroMap) {
      adoptEditorNodes(loroChild as LoroNode, child, mapping);
    }
  });
}

/**
 * Set a text selection between the given anchor and head positions. This
 * function will ignore out-of-bounds positions, and find a valid selection near
 * the given positions.
 */
export function safeSetSelection(
  view: EditorView,
  anchor: number,
  head?: number,
): void {
  const doc = view.state.doc;
  const docSize = doc.content.size;
  if (
    anchor < 0 ||
    anchor > docSize ||
    (head != null && (head < 0 || head > docSize))
  ) {
    return;
  }

  const $anchor = doc.resolve(anchor);
  const $head = head != null ? doc.resolve(head) : undefined;

  const selection = TextSelection.between($anchor, $head || $anchor);
  view.dispatch(view.state.tr.setSelection(selection));
}
