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
  type Value,
} from "loro-crdt";
import { type Attrs, Mark, Node, Schema } from "prosemirror-model";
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

export type LoroDocType = LoroDoc<{
  doc: LoroMap<LoroNodeContainerType>;
  data: LoroMap;
}>;
export type LoroNode = LoroMap<LoroNodeContainerType>;
export type LoroContainer =
  | LoroChildrenListType
  | LoroMap<LoroNodeContainerType>
  | LoroText
  | LoroTree;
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

  updateLoroMap(
    map,
    node,
    mapping,
    localChangeHint(editorState, mapping, map),
    moved,
  );
  if (isInit) {
    doc.commit({ origin: "sys:init" });
  } else {
    doc.commit({ origin: "loroSyncPlugin" });
  }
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
  private readonly list: LoroChildrenListType;
  /** The indices in the list of the children not shown, in order. */
  private readonly hiddenAt: number[] = [];

  constructor(
    list: LoroList,
    private readonly mapping: LoroNodeMapping,
  ) {
    this.list = list as LoroChildrenListType;
    const hidden = HIDDEN_CHILDREN.get(mapping)?.get(list.id);
    if (hidden == null) {
      return;
    }
    // Found by the ids read from the list, and only read again if they are
    // not in step: the list of a page can be long.
    let ids = CHILD_IDS.get(mapping)?.get(list.id);
    if (ids == null || ids.length !== list.length) {
      ids = this.list.toArray().map((child) => child.id);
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
    const all = this.list.toArray();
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
    for (let end = count; end > 0; ) {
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
    const made = this.list.insertContainer(at, child) as C;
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

    const attributes = getLoroMapAttributes(obj);
    const mappedChildren = createChildrenFromLoro(
      schema,
      getLoroMapChildren(obj),
      mapping,
    );
    try {
      retval = schema.node(type, attributes.toJSON(), mappedChildren);
    } catch (e) {
      // An error occurred while creating the node.
      // This is probably a result of a concurrent action: two people each
      // deleted one of the last two blocks, and the document is left with
      // none. Keep the node, with what the schema requires added to it.
      try {
        retval = type.createAndFill(attributes.toJSON(), mappedChildren);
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
      const node = schema.text(
        delta.insert,
        Object.entries(delta.attributes ?? {}).flatMap(
          ([name, value]) => markFromStyle(schema, name, value) ?? [],
        ),
      );
      // Runs that differ only by marks that are not shown are one run here.
      const last = nodes[nodes.length - 1];
      if (last != null && Mark.sameSet(last.marks, node.marks)) {
        nodes[nodes.length - 1] = schema.text(
          last.text! + node.text!,
          node.marks,
        );
      } else {
        nodes.push(node);
      }
    }
    retval = nodes;
  } else {
    /* v8 ignore next */
    throw new Error("Invalid LoroType");
  }

  if (retval != null) {
    if (!Array.isArray(retval)) {
      WEAK_NODE_TO_LORO_CONTAINER_MAPPING.set(retval, obj.id);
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
  children: LoroChildrenListType,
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
  const all = children.toArray();
  const allIds = all.map((child) => (child as LoroContainer).id);
  lists.set(listId, allIds);
  all.forEach((child, index) =>
    add(createNodeFromLoroObj(schema, child as any, mapping), allIds[index]),
  );
  return done();
}

export function createLoroChild(
  parentList: ChildList,
  pos: number | null,
  nodeOrNodeList: Node | Node[],
  mapping: LoroNodeMapping,
): LoroText | LoroMap {
  return Array.isArray(nodeOrNodeList)
    ? createLoroText(parentList, pos, nodeOrNodeList, mapping)
    : createLoroMap(parentList, pos, nodeOrNodeList, mapping);
}

export function createLoroText(
  parentList: ChildList,
  pos: number | null,
  nodes: Node[],
  mapping: LoroNodeMapping,
): LoroText {
  const index = pos ?? parentList.length;
  const obj = parentList.insertContainer(index, new LoroText()).getAttached()!;

  const delta: Delta<string>[] = nodes.map((node) => ({
    insert: node.text!,
    attributes: nodeMarksToAttributes(node.marks),
  }));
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

  const content = nodes.map((p) => ({
    insert: p.text!,
    attributes: nodeMarksToAttributes(p.marks),
  }));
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

  const content: TextRun[] = nodes.map((p) => ({
    insert: p.text!,
    attributes: nodeMarksToAttributes(p.marks),
  }));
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
    if (length > 0) {
      const patch = attributesPatch(
        schema,
        currentRun.attributes ?? {},
        contentRun.attributes,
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
    if (!(key in wanted) && markFromStyle(schema, key, current[key]) != null) {
      patch = patch ?? {};
      patch[key] = null;
    }
  }
  return patch;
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
      new ChildList(getLoroMapChildren(obj), mapping),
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
  const runs = nodes.map((node) => ({
    insert: node.text!,
    attributes: nodeMarksToAttributes(node.marks),
  }));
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
    if (node.isText) {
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
    new ChildList(getLoroMapChildren(obj), mapping),
  );
  const loroChildLength = loroChildren.length;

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
): LoroMap {
  const index = pos ?? parentList.length;
  const obj = parentList
    .insertContainer(index, new LoroMap())
    .getAttached()! as LoroNode;

  obj.set("nodeName", node.type.name);

  const attrs = getLoroMapAttributes(obj);
  for (const [key, value] of Object.entries(node.attrs)) {
    if (value !== null) {
      attrs.set(key, value);
    }
  }

  const children = new ChildList(getLoroMapChildren(obj), mapping);
  normalizeNodeContent(node).forEach((child, _i) =>
    createLoroChild(children, null, child, mapping),
  );

  WEAK_NODE_TO_LORO_CONTAINER_MAPPING.set(node, obj.id);
  mapping.set(obj.id, node);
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
  mapping.set(obj.id, node);
  WEAK_NODE_TO_LORO_CONTAINER_MAPPING.set(node, obj.id);
  if (previous === node) {
    // This container already equals this very node.
    return;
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
  updateLoroMapChildren(obj, node, mapping, hint, known, moved);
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
  return typeof name === "string" ? schema.nodes[name] ?? null : null;
}

export function getLoroMapAttributes(
  obj: LoroMap,
): LoroMap<{ [key: string]: string }> {
  return obj.getOrCreateContainer(ATTRIBUTES_KEY, new LoroMap());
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

export function getLoroMapChildren(obj: LoroNode): LoroChildrenListType {
  return obj.getOrCreateContainer(CHILDREN_KEY, new LoroList());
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
    if (child.isText) {
      newGaps[newGaps.length - 1].push(child);
    } else {
      newSeps.push(child);
      newGaps.push([]);
      gapStart.push(contentOffset);
    }
  });
  const textOf = (run: Node[]) => run.map((n) => n.text!).join("");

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
          mapping.delete((child as LoroContainer).id);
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

  const loroChildren = new ChildList(getLoroMapChildren(obj), mapping);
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
        if (isContainer(leftLoro)) {
          mapping.delete(leftLoro.id);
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
        if (isContainer(next)) {
          mapping.delete((next as LoroContainer).id);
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

export function clearChangedNodes(
  doc: LoroDocType,
  event: LoroEventBatch,
  mapping: LoroNodeMapping,
) {
  const lists = CHILD_IDS.get(mapping);
  for (const e of event.events) {
    mapping.delete(e.target);
    // A list of children that changed is read again.
    lists?.delete(e.target);
    const obj = doc.getContainerById(e.target);
    if (obj == null) {
      continue;
    }

    let parentObj = obj.parent();
    while (parentObj) {
      mapping.delete(parentObj!.id);
      parentObj = parentObj!.parent();
    }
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
  WEAK_NODE_TO_LORO_CONTAINER_MAPPING.set(node, obj.id);
  if (FILLED_NODES.has(built)) {
    markFilled(node);
  }

  const list = obj.get(CHILDREN_KEY);
  if (!(list instanceof LoroList)) {
    return;
  }
  const children = new ChildList(list, mapping);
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
