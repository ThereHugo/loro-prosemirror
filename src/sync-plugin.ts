import { simpleDiffString } from "lib0/diff";
import {
  type Cursor,
  type LoroEventBatch,
  type LoroMap,
  LoroTree,
} from "loro-crdt";
import { Fragment, Mark, type Node, Slice } from "prosemirror-model";
import {
  type EditorState,
  Plugin,
  Selection,
  type StateField,
  TextSelection,
  type Transaction,
} from "prosemirror-state";
import type { EditorView } from "prosemirror-view";

import {
  convertPmSelectionToStableCarets,
  locateCursor,
  locateStableCaret,
  type StableCaret,
} from "./cursor/common";
import {
  adoptEditorNodes,
  clearChangedNodes,
  createNodeFromLoroObj,
  type LoroDocType,
  type LoroNodeContainerType,
  type LoroNodeMapping,
  NODE_NAME_KEY,
  type PositionMap,
  ROOT_DOC_KEY,
  safeSetSelection,
  TREE_KEY,
  updateLoroToPmState,
  WEAK_NODE_TO_LORO_CONTAINER_MAPPING,
} from "./lib";
import { type FitsAt, RESCUE_ORIGIN, rescueBlocks } from "./rescue";
import {
  loroSyncPluginKey,
  type LoroSyncPluginProps,
  type LoroSyncPluginState,
} from "./sync-plugin-key";
import {
  changedSpan,
  endOfAddedBlocks,
  endOfChange,
  endOfTextChange,
} from "./redo-caret";
import { configLoroTextStyle } from "./text-style";
import { loroUndoPluginKey } from "./undo-plugin-key";

type PluginTransactionType =
  | {
      type: "doc-changed";
      /** Blocks the change moved: see `movedBlocks`. */
      moved: ReadonlySet<Node>;
      /** Where the change took each position of the document before it. */
      steps: PositionMap;
    }
  | {
      type: "non-local-updates";
    }
  | {
      type: "update-state";
      state: Partial<LoroSyncPluginState>;
    };

export const LoroSyncPlugin = (props: LoroSyncPluginProps): Plugin => {
  return new Plugin({
    key: loroSyncPluginKey,
    props: {
      editable: (state) => {
        const syncState = loroSyncPluginKey.getState(state);
        return syncState?.snapshot == null;
      },
      // What the input method is composing, for `keepComposition`.
      handleDOMEvents: {
        compositionstart: (view) => {
          COMPOSED.set(view, "");
          return false;
        },
        compositionupdate: (view, event) => {
          COMPOSED.set(view, event.data ?? "");
          return false;
        },
        compositionend: (view) => {
          COMPOSED.delete(view);
          return false;
        },
      },
    },
    state: {
      init: (_config, editorState): LoroSyncPluginState => {
        configLoroTextStyle(props.doc, editorState.schema);

        return {
          doc: props.doc,
          mapping: props.mapping ?? new Map(),
          changedBy: "local",
          containerId: props.containerId,
        };
      },
      apply: (tr, state, oldEditorState, newEditorState) => {
        const meta = tr.getMeta(
          loroSyncPluginKey,
        ) as PluginTransactionType | null;
        const undoState = loroUndoPluginKey.getState(oldEditorState);

        if (meta?.type === "non-local-updates") {
          state.changedBy = "import";
        } else {
          state.changedBy = "local";
        }
        switch (meta?.type) {
          case "doc-changed":
            if (!undoState?.isUndoing.current) {
              updateLoroToPmState(
                state.doc as LoroDocType,
                state.mapping,
                newEditorState,
                props.containerId,
                meta.moved,
                meta.steps,
              );
            }
            // The editor and the Loro document agree again.
            rememberSelection(state, newEditorState);
            break;
          case "update-state":
            state = { ...state, ...meta.state };
            // Timed by the document, if it records times (in seconds).
            state.doc.commit({ origin: "sys:init" });
            // The editor now shows what the Loro document holds: tie the
            // editor's nodes to their containers before the "doc-changed"
            // transaction that follows compares the two. What the schema
            // required and Loro does not hold is then not written: opening
            // a page is not a change to it (see `FILLED_NODES`).
            adoptEditorNodes(rootOf(state), newEditorState.doc, state.mapping);
            break;
          case "non-local-updates":
            // The editor now shows what the Loro document holds. The mapping
            // was filled with nodes built from Loro; the editor made its own
            // around what changed. Nothing is written back while undoing, so
            // the mapping is brought to the editor's nodes here.
            adoptEditorNodes(rootOf(state), newEditorState.doc, state.mapping);
            rememberSelection(state, newEditorState);
            break;
          default:
            // The caret moved and nothing else changed. A change of the
            // document is followed by a "doc-changed" transaction instead:
            // until then the Loro document is behind the editor.
            if (tr.selectionSet && !tr.docChanged) {
              rememberSelection(state, newEditorState);
            }
            break;
        }
        return state;
      },
    } as StateField<LoroSyncPluginState>,
    appendTransaction: (transactions, _oldEditorState, newEditorState) => {
      if (transactions.some((tr) => tr.docChanged)) {
        return newEditorState.tr.setMeta(loroSyncPluginKey, {
          type: "doc-changed",
          moved: movedBlocks(transactions),
          steps: positionsThrough(transactions),
        });
      }
      return null;
    },
    view: (view: EditorView) => {
      const timeoutId = setTimeout(() => init(view), 0);
      return {
        // What came in may have left a block under a deleted one with no
        // event at all, so each update looks at what is new.
        update: (view: EditorView) => rescue(view, "new"),
        destroy: () => {
          clearTimeout(timeoutId);
          // ProseMirror destroys the plugin views both when the editor goes
          // and when its plugins change, and in the second case makes new
          // ones whose `init` takes over the subscription. Which of the two
          // it is shows only once it is done: until then the subscription
          // stays, so that no change from Loro is missed.
          setTimeout(() => {
            if (
              view.isDestroyed ||
              loroSyncPluginKey.getState(view.state) == null
            ) {
              SUBSCRIPTIONS.get(view)?.();
              SUBSCRIPTIONS.delete(view);
            }
          }, 0);
        },
      };
    },
  });
};

/** The positions of a document mapped through each transaction in turn. */
function positionsThrough(transactions: readonly Transaction[]): PositionMap {
  return {
    mapResult(pos, assoc) {
      let deleted = false;
      for (const tr of transactions) {
        const result = tr.mapping.mapResult(pos, assoc);
        deleted ||= result.deleted;
        pos = result.pos;
      }
      return { pos, deleted };
    },
  };
}

/**
 * The blocks that a change took out and put back, as the same node objects:
 * the ones that some step removed and some step inserted, in either order.
 * Seen after the change alone, two neighbours that changed places cannot be
 * told apart from the other one having moved. A block that a single step
 * removes and puts back in the same place is counted too: this only says
 * which blocks to give up first when not all can keep their containers
 * (see `keptInOrder`).
 */
function movedBlocks(transactions: readonly Transaction[]): Set<Node> {
  const removed = new Set<Node>();
  const inserted = new Set<Node>();
  const collect = (
    doc: Node,
    from: number,
    to: number,
    into: Set<Node>,
  ): void => {
    doc.nodesBetween(from, to, (node) => {
      if (node.isInline) {
        return false;
      }
      into.add(node);
      return true;
    });
  };
  for (const tr of transactions) {
    tr.steps.forEach((step, index) => {
      const before = tr.docs[index];
      const after = index + 1 < tr.docs.length ? tr.docs[index + 1] : tr.doc;
      step.getMap().forEach((oldStart, oldEnd, newStart, newEnd) => {
        collect(before, oldStart, oldEnd, removed);
        collect(after, newStart, newEnd, inserted);
      });
    });
  }
  const moved = new Set<Node>();
  for (const node of inserted) {
    if (removed.has(node)) {
      moved.add(node);
    }
  }
  return moved;
}

function rootOf(state: LoroSyncPluginState): LoroMap<LoroNodeContainerType> {
  return state.containerId
    ? (state.doc.getContainerById(
        state.containerId,
      ) as LoroMap<LoroNodeContainerType>)
    : (state.doc as LoroDocType).getMap(ROOT_DOC_KEY);
}

function rememberSelection(
  state: LoroSyncPluginState,
  editorState: EditorState,
) {
  try {
    state.localSelection = convertPmSelectionToStableCarets(
      editorState.doc,
      editorState.selection,
      state,
    );
  } catch {
    state.localSelection = null;
  }
}

/**
 * The subscription to the Loro document behind each editor view. It belongs
 * to the view, which stays the same when its state or its plugins change:
 * the state that made a subscription may not be the one the view has when
 * it is time to end it.
 */
const SUBSCRIPTIONS = new WeakMap<EditorView, () => void>();

// This is called when the plugin's state is associated with an editor view
function init(view: EditorView) {
  if (view.isDestroyed) {
    return;
  }

  const state = loroSyncPluginKey.getState(view.state) as LoroSyncPluginState;

  let docSubscription: () => void;
  SUBSCRIPTIONS.get(view)?.();

  if (state.containerId) {
    docSubscription = state
      .doc!.getContainerById(state.containerId)!
      .subscribe((event) => {
        updateNodeOnLoroEvent(view, event);
      });
  } else {
    docSubscription = state.doc.subscribe((event) =>
      updateNodeOnLoroEvent(view, event),
    );
  }
  SUBSCRIPTIONS.set(view, docSubscription);

  const innerDoc = rootOf(state);

  const mapping: LoroNodeMapping = new Map();
  if (innerDoc.size === 0) {
    // Empty doc
    const tr = view.state.tr.delete(0, view.state.doc.content.size);
    tr.setMeta(loroSyncPluginKey, {
      type: "update-state",
      state: { mapping, docSubscription, snapshot: null },
    });
    view.dispatch(tr);
  } else {
    const schema = view.state.schema;
    // Create node from loro object
    const node = createNodeFromLoroObj(schema, innerDoc, mapping);
    const tr = view.state.tr.replace(
      0,
      view.state.doc.content.size,
      new Slice(Fragment.from(node), 0, 0),
    );
    tr.setMeta(loroSyncPluginKey, {
      type: "update-state",
      state: { mapping, docSubscription, snapshot: null },
    });
    view.dispatch(tr);
  }
  OPENED.add(view);
  rescue(view, "all");
}

/** The children a change touched: [from, oldTo) before it, [from, newTo) after. */
type ChangedRange = { from: number; oldTo: number; newTo: number };

/**
 * Adds to `tr` the smallest replacement that turns the content of `old` into
 * the content of `next`, where `start` is the position at which that content
 * starts. Nodes that did not change are the same objects on both sides,
 * because `next` was built with the mapping. Returns the range of children
 * that changed, at the depth where the change is.
 */
function replaceChanged(
  tr: Transaction,
  old: Node,
  next: Node,
  start: number,
): ChangedRange | null {
  let first = 0;
  let from = start;
  while (
    first < old.childCount &&
    first < next.childCount &&
    old.child(first) === next.child(first)
  ) {
    from += old.child(first).nodeSize;
    first++;
  }
  let oldEnd = old.childCount;
  let newEnd = next.childCount;
  let tail = 0;
  while (
    oldEnd > first &&
    newEnd > first &&
    old.child(oldEnd - 1) === next.child(newEnd - 1)
  ) {
    tail += old.child(oldEnd - 1).nodeSize;
    oldEnd--;
    newEnd--;
  }
  if (first === oldEnd && first === newEnd) {
    return null;
  }

  if (oldEnd - first === 1 && newEnd - first === 1) {
    // One child changed.
    const was = old.child(first);
    const now = next.child(first);
    if (was.isTextblock && was.sameMarkup(now)) {
      // Only its text did: replace only that text. The caret of someone who
      // is typing in this block, the decorations and the composition in
      // progress then stay where they are.
      const span = changedSpan(was.content, now.content);
      if (span == null) {
        return null;
      }
      tr.replace(
        from + 1 + span.start,
        from + 1 + span.was,
        now.slice(span.start, span.now),
      );
      return { from, oldTo: from + was.nodeSize, newTo: from + now.nodeSize };
    }
    if (
      !was.isLeaf &&
      !was.inlineContent &&
      !now.inlineContent &&
      was.sameMarkup(now)
    ) {
      // A node that holds blocks, such as a list: only what changed in it.
      return replaceChanged(tr, was, now, from + 1);
    }
  }

  const changed: Node[] = [];
  for (let i = first; i < newEnd; i++) {
    changed.push(next.child(i));
  }
  const oldTo = start + old.content.size - tail;
  tr.replaceWith(from, oldTo, Fragment.from(changed));
  return { from, oldTo, newTo: start + next.content.size - tail };
}

/**
 * Where a position inside changed blocks is afterwards, when Loro cannot say.
 *
 * A block is one container and Loro cannot move text from one container to
 * another. So when someone else presses Enter before the caret, or joins the
 * caret's block to the one above, the text around the caret is deleted in one
 * block and inserted again in another, and the cursor that was bound to it has
 * nothing left to point at.
 *
 * This is a guess from the text alone. Taking the changed blocks as one
 * string, a caret in the part that is the same before and after keeps its
 * place in that part. A caret inside the part that differs gets no answer.
 */
function sameTextPlace(
  before: Node,
  after: Node,
  range: ChangedRange,
  pos: number,
): number | null {
  if (pos < range.from || pos > range.oldTo) {
    return null;
  }
  const was = inlineBetween(before, range.from, range.oldTo);
  const now = inlineBetween(after, range.from, range.newTo);
  const upTo = inlineBetween(before, range.from, pos);
  if (was == null || now == null || upTo == null) {
    return null;
  }
  let left = upTo.length;
  if (was !== now) {
    const most = Math.min(was.length, now.length);
    let head = 0;
    while (head < most && was.charCodeAt(head) === now.charCodeAt(head)) {
      head++;
    }
    let tail = 0;
    while (
      tail < most - head &&
      was.charCodeAt(was.length - 1 - tail) ===
        now.charCodeAt(now.length - 1 - tail)
    ) {
      tail++;
    }
    if (left >= was.length - tail) {
      left += now.length - was.length;
    } else if (left > head) {
      return null;
    }
  }
  const atStart = before.resolve(pos).parentOffset === 0;
  let found: number | null = null;
  let last: number | null = null;
  after.nodesBetween(range.from, range.newTo, (node, at) => {
    if (found != null) {
      return false;
    }
    if (!node.isTextblock) {
      return true;
    }
    // One position for each character and each inline node, as in
    // `inlineBetween`.
    const size = node.content.size;
    // At a boundary, the start of a block stays the start of a block.
    if (left < size || (left === size && !atStart)) {
      found = at + 1 + left;
    } else {
      left -= size;
    }
    last = at + 1 + size;
    return false;
  });
  return found ?? last;
}

/**
 * The inline content of the textblocks between two positions, as one string
 * with one character for each position: the text, and a placeholder for each
 * inline node. Null when an inline node takes more than one position.
 */
function inlineBetween(doc: Node, from: number, to: number): string | null {
  let out: string | null = "";
  doc.nodesBetween(from, to, (node, at) => {
    if (out == null) {
      return false;
    }
    if (!node.isTextblock) {
      return true;
    }
    let start = at + 1;
    node.forEach((child) => {
      const end = start + child.nodeSize;
      if (out == null) {
        return;
      }
      if (child.isText) {
        out += child.text!.slice(
          Math.max(from, start) - start,
          Math.max(Math.min(to, end), start) - start,
        );
      } else if (child.nodeSize !== 1) {
        out = null;
      } else if (start >= from && end <= to) {
        out += "\ufffc";
      }
      start = end;
    });
    return false;
  });
  return out;
}

function updateNodeOnLoroEvent(view: EditorView, event: LoroEventBatch) {
  showLoroEvent(view, event);
  if (event.by === "import") {
    rescue(view, "new");
  }
}

/** Editors whose document is shown, and those putting blocks back. */
const OPENED = new WeakSet<EditorView>();
const RESCUING = new WeakSet<EditorView>();

/**
 * Puts back the blocks left under a block someone else deleted (see
 * `rescueBlocks`), in an editor that can be edited: with `"new"`, what the
 * operations since its last look left there; with `"all"`, on opening, those
 * of the whole page, as the two changes may have met before any editor was
 * open on it.
 */
function rescue(view: EditorView, look: "new" | "all") {
  // `editable` is false for a snapshot; a stand-in for a view may not say.
  if (
    !OPENED.has(view) ||
    RESCUING.has(view) ||
    view.isDestroyed ||
    (view as { editable?: boolean }).editable === false
  ) {
    return;
  }
  const state = loroSyncPluginKey.getState(view.state);
  if (state == null) {
    return;
  }
  const tree: unknown = (rootOf(state) as LoroMap).get(TREE_KEY);
  if (!(tree instanceof LoroTree)) {
    return;
  }
  const { schema } = view.state;
  const fits: FitsAt = (place, block) => {
    const type = schema.nodes[block.data.get(NODE_NAME_KEY) as string];
    if (type == null) {
      // A type of another version of the app: its own editor will tell.
      return true;
    }
    const host =
      place.parent == null
        ? view.state.doc
        : state.mapping.get(tree.getNodeByID(place.parent)!.data.id);
    if (host == null || Array.isArray(host)) {
      return false;
    }
    const at = Math.min(place.index, host.childCount);
    return host.canReplaceWith(at, at, type);
  };
  // The commit shows the moves in the editor, which updates it again.
  RESCUING.add(view);
  try {
    if (rescueBlocks(state.doc, tree, look, fits)) {
      // Timed by the document, if it records times (in seconds).
      state.doc.commit({ origin: RESCUE_ORIGIN });
    }
  } finally {
    RESCUING.delete(view);
  }
}

function showLoroEvent(view: EditorView, event: LoroEventBatch) {
  if (view.isDestroyed) {
    return;
  }

  const state = loroSyncPluginKey.getState(view.state);
  if (state == null) {
    // The sync plugin was taken out of this editor.
    return;
  }
  state.changedBy = event.by;
  if (
    event.by === "local" &&
    event.origin !== "undo" &&
    event.origin !== RESCUE_ORIGIN
  ) {
    return;
  }

  const mapping = state.mapping;
  const root = rootOf(state);
  clearChangedNodes(state.doc as LoroDocType, event, mapping);
  const node = createNodeFromLoroObj(
    view.state.schema,
    root,
    mapping,
  ) as Node | null;
  if (node == null) {
    // What Loro holds cannot be shown with this schema. Leave the editor as
    // it is: replacing its content with nothing would then be written back.
    return;
  }

  const editorState = view.state;
  let tr = editorState.tr;
  let range = replaceChanged(tr, editorState.doc, node, 0);
  if (!tr.doc.eq(node)) {
    // It could not be said as a small replacement: replace everything.
    tr = editorState.tr.replaceWith(
      0,
      editorState.doc.content.size,
      node.content,
    );
    range = {
      from: 0,
      oldTo: editorState.doc.content.size,
      newTo: tr.doc.content.size,
    };
  }
  if (!tr.docChanged) {
    adoptEditorNodes(root, editorState.doc, mapping);
    return;
  }

  // Put the selection where its text went, in the same transaction. The
  // carets were taken before this change reached the Loro document. Taken
  // now, from the offsets of the editor, they would point at other
  // characters: the Loro document already holds the change.
  const selection = editorState.selection;
  const remembered = state.localSelection;
  if (selection instanceof TextSelection && remembered) {
    const place = (caret: StableCaret, was: number): number | null => {
      const found = locateStableCaret(
        caret,
        state.doc as LoroDocType,
        mapping,
        root.id,
      );
      if (found?.exact) {
        return found.pos;
      }
      // What the caret was bound to is gone. If the blocks around it were
      // only cut differently, it keeps its place in their text.
      const guess = range
        ? sameTextPlace(editorState.doc, tr.doc, range, was)
        : null;
      return guess ?? found?.pos ?? null;
    };
    const anchor = place(remembered.anchor, selection.anchor);
    const head = selection.empty
      ? anchor
      : place(remembered.focus, selection.head);
    const size = tr.doc.content.size;
    if (anchor != null && head != null && anchor <= size && head <= size) {
      tr.setSelection(
        TextSelection.between(tr.doc.resolve(anchor), tr.doc.resolve(head)),
      );
    }
  }

  if (event.by === "local") {
    // An undo or a redo of this editor. After an undo the undo plugin puts
    // the selection back where it was before the change. A redo has no such
    // place to go back to: what it writes is new to the Loro document.
    const redoing = loroUndoPluginKey.getState(editorState)?.redoing.current;
    if (redoing) {
      const doc = state.doc as LoroDocType;
      let end = endOfTextChange(event, doc, mapping, root.id);
      if (end == null) {
        const added = endOfAddedBlocks(event, doc, mapping, root.id);
        const endFor = (caret: number) =>
          endOfChange(editorState.doc, tr.doc, caret, added);
        // By where the caret was before the change, when the redo step
        // told, and by the caret as it is now otherwise. The second is kept
        // for the undo plugin: the undo manager may have redone another
        // step than the one that told.
        redoing.otherwise = endFor(editorState.selection.head);
        end = redoing.caret == null ? redoing.otherwise : endFor(redoing.caret);
      }
      if (end != null && end >= 0 && end <= tr.doc.content.size) {
        tr.setSelection(Selection.near(tr.doc.resolve(end), -1));
      }
    }
  } else if (
    editorState.storedMarks &&
    editorState.selection.empty &&
    tr.selection.empty
  ) {
    // The marks switched on or off at the caret, for what is typed next. A
    // transaction that changes the document drops them. What someone else
    // did is no reason to, as long as the caret is still in the block it was
    // in: marks are not carried to another block when that one is deleted.
    // The block is known by its container. The range this transaction
    // replaces says nothing: it can start at the caret, or hold the caret's
    // block, when neither was changed.
    const block = WEAK_NODE_TO_LORO_CONTAINER_MAPPING.get(
      editorState.selection.$head.parent,
    );
    // `node` is the same document as `tr.doc`, made of the nodes that are
    // tied to their containers.
    const now = WEAK_NODE_TO_LORO_CONTAINER_MAPPING.get(
      node.resolve(tr.selection.head).parent,
    );
    if (block != null && block === now) {
      tr.setStoredMarks(editorState.storedMarks);
    }
  }

  tr.setMeta("addToHistory", false);
  tr.setMeta(loroSyncPluginKey, {
    type: "non-local-updates",
  });
  const kept = view.composing
    ? keepComposition(view, editorState.doc, tr)
    : undefined;
  view.dispatch(tr);
  if (kept) {
    settleComposition(view, kept);
  }
}

/** The text an input method is composing in each view, while it does. */
const COMPOSED = new WeakMap<EditorView, string>();

/** What `keepComposition` reads of ProseMirror's view, which it does not export. */
type ViewInternals = {
  domObserver?: { stopped: (f: () => void) => void };
};

/** The view's description of a DOM node, which ProseMirror does not export. */
type DescribedNode = {
  pmViewDesc?: { node?: Node | null; nodeDOM?: unknown };
};

/**
 * Makes `edit` (from lib0's `simpleDiffString`) to `text`, the node an
 * input method composes in, unseen by the view:
 * inserted first, then deleted, so that a range's start at the end of what
 * is deleted goes to the deletion's start, after what was inserted, and the
 * composition never takes in the other's text.
 */
function rewrite(
  view: EditorView,
  text: Text,
  edit: { index: number; remove: number; insert: string },
) {
  const write = () => {
    text.insertData(edit.index, edit.insert);
    text.deleteData(edit.index + edit.insert.length, edit.remove);
  };
  const observer = (view as unknown as ViewInternals).domObserver;
  if (observer) {
    observer.stopped(write);
  } else {
    write();
  }
}

/**
 * After the transaction is drawn: the node written by `keepComposition` is
 * kept by the view when one of its pieces matches its old text, and a
 * boundary of a decoration (the other's caret) can put what was written in
 * a piece of its own, drawn apart. The node then shows that text twice: its
 * text is set back to the one the view holds for it, whatever document the
 * view ended on (the description is of the one it drew). The description is
 * on the text node, or on a decoration's element around it.
 */
function settleComposition(view: EditorView, text: Text) {
  let dom: (globalThis.Node & DescribedNode) | null = text;
  while (dom && !dom.pmViewDesc && dom !== view.dom) {
    dom = dom.parentNode;
  }
  const desc = dom?.pmViewDesc;
  const node = desc?.nodeDOM === text ? desc.node : undefined;
  if (node?.isText && node.text !== text.nodeValue && node.text != null) {
    rewrite(view, text, simpleDiffString(text.nodeValue ?? "", node.text));
  }
}

/**
 * While the person composes with an input method, a change of someone else
 * in the text node being composed in would be drawn by ProseMirror by
 * setting that node's whole text, which ends the composition in the
 * browser: what was composed so far stays as text, and the input method
 * starts again after it, so that it is written twice. The change is made to
 * that text node in place here instead, before the transaction is
 * dispatched, by inserting and deleting only what changed: the browser's
 * composition, a range in that node, follows it as ranges follow edits. The
 * view then finds the node already showing its new text and leaves it, as
 * it leaves a node being composed in when its text is found in the block.
 *
 * Only when the node shows exactly what the editor held, so that no change
 * of the person's own is waiting to be read from it, and the change keeps
 * it one run of text with the same marks. And not when someone else's
 * change comes at the composition's start, in it or across it: a range takes
 * in what is inserted at its start, so the input method would replace that
 * text with its own. Otherwise the composition ends as it did before.
 */
function keepComposition(
  view: EditorView,
  before: Node,
  tr: Transaction,
): Text | undefined {
  const selection = (view.root as Document).getSelection?.();
  const text = selection?.focusNode;
  if (
    text == null ||
    text.nodeType !== 3 ||
    !view.dom.contains(text) ||
    !tr.docChanged
  ) {
    return;
  }
  let start: number;
  try {
    start = view.posAtDOM(text, 0);
  } catch {
    return;
  }
  const shown = text.nodeValue ?? "";
  const end = start + shown.length;
  const composed = COMPOSED.get(view);
  if (composed == null) {
    return;
  }
  const caret = selection!.focusOffset;
  const offset =
    shown.slice(caret - composed.length, caret) === composed
      ? caret - composed.length
      : shown.lastIndexOf(composed, caret);
  if (offset < 0) {
    return;
  }
  // Nothing of someone else's may come at the composition's start or in it,
  // nor take any of it away.
  const composing = start + offset;
  const first = tr.mapping.mapResult(composing, -1);
  const last = tr.mapping.mapResult(composing + composed.length, -1);
  if (
    first.pos !== tr.mapping.mapResult(composing, 1).pos ||
    first.deletedAcross ||
    last.deletedAcross ||
    last.pos - first.pos !== composed.length
  ) {
    return;
  }
  const $start = before.resolve(start);
  if (
    !$start.parent.isTextblock ||
    end > $start.end() ||
    before.textBetween(start, end) !== shown
  ) {
    return;
  }
  const marks = before.nodeAt(start)?.marks ?? [];
  const from = tr.mapping.mapResult(start, -1);
  const to = tr.mapping.mapResult(end, 1);
  if (from.deletedAcross || to.deletedAcross || to.pos < from.pos) {
    return;
  }
  const $from = tr.doc.resolve(from.pos);
  if (!$from.parent.isTextblock || to.pos > $from.end()) {
    return;
  }
  let sameRun = true;
  tr.doc.nodesBetween(from.pos, to.pos, (node) => {
    if (node.isInline && (!node.isText || !Mark.sameSet(node.marks, marks))) {
      sameRun = false;
    }
    return !node.isInline;
  });
  const now = tr.doc.textBetween(from.pos, to.pos);
  if (!sameRun || now === shown) {
    return;
  }
  // The edit is placed by comparing the texts, which can put it elsewhere
  // than where it was made when characters repeat: checked again here.
  const edit = simpleDiffString(shown, now);
  const editEnd = edit.index + edit.remove;
  const composedEnd = offset + composed.length;
  if (edit.index === offset || (edit.index < composedEnd && editEnd > offset)) {
    return;
  }
  // And where the composition then is in the node must be where the
  // transaction puts it: repeated text can make the diff jump over it.
  const moved =
    editEnd <= offset ? offset + edit.insert.length - edit.remove : offset;
  if (from.pos + moved !== first.pos) {
    return;
  }
  rewrite(view, text as Text, edit);
  return text as Text;
}

/**
 * Update ProseMirror selection based on the given Loro cursors.
 */
export function syncCursorsToPmSelection(
  view: EditorView,
  anchor: Cursor,
  focus?: Cursor,
) {
  if (view.isDestroyed) {
    return;
  }

  const state = loroSyncPluginKey.getState(view.state);
  if (!state) {
    return;
  }

  const { doc, mapping } = state;
  const anchorPos = locateCursor(
    anchor,
    doc as LoroDocType,
    mapping,
    state.containerId,
  )?.pos;
  if (anchorPos == null) {
    // What the cursor was bound to is gone, with the block it was in. The
    // selection stays where the change that removed it has put it.
    return;
  }
  const focusPos =
    focus &&
    locateCursor(focus, doc as LoroDocType, mapping, state.containerId)?.pos;

  // If the cursors are synced faster than the document, then the cursors might
  // be out of bounds. Thus, we need to check if the cursors are out of bounds.
  safeSetSelection(view, anchorPos, focusPos);
}
