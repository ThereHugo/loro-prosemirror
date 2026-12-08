import type { ContainerID, Cursor, LoroEventBatch, LoroMap } from "loro-crdt";
import { Fragment, type Node, Slice } from "prosemirror-model";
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
  positionInContainer,
  type StableCaret,
} from "./cursor/common";
import {
  adoptEditorNodes,
  clearChangedNodes,
  createNodeFromLoroObj,
  type LoroDocType,
  type LoroNodeContainerType,
  type LoroNodeMapping,
  ROOT_DOC_KEY,
  safeSetSelection,
  updateLoroToPmState,
  WEAK_NODE_TO_LORO_CONTAINER_MAPPING,
} from "./lib";
import {
  loroSyncPluginKey,
  type LoroSyncPluginProps,
  type LoroSyncPluginState,
} from "./sync-plugin-key";
import { configLoroTextStyle } from "./text-style";
import { loroUndoPluginKey } from "./undo-plugin-key";

type PluginTransactionType =
  | {
      type: "doc-changed";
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
              );
            }
            // The editor and the Loro document agree again.
            rememberSelection(state, newEditorState);
            break;
          case "update-state":
            state = { ...state, ...meta.state };
            state.doc.commit({
              origin: "sys:init",
              timestamp: Date.now(),
            });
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
        });
      }
      return null;
    },
    view: (view: EditorView) => {
      const timeoutId = setTimeout(() => init(view), 0);
      return {
        update: (_view: EditorView, _prevState: EditorState) => {},
        destroy: () => {
          clearTimeout(timeoutId);
        },
      };
    },
  });
};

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

// This is called when the plugin's state is associated with an editor view
function init(view: EditorView) {
  if (view.isDestroyed) {
    return;
  }

  const state = loroSyncPluginKey.getState(view.state) as LoroSyncPluginState;

  let docSubscription = state.docSubscription;

  docSubscription?.();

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
  if (view.isDestroyed) {
    return;
  }

  const state = loroSyncPluginKey.getState(view.state) as LoroSyncPluginState;
  state.changedBy = event.by;
  if (event.by === "local" && event.origin !== "undo") {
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
    if (
      anchor != null &&
      head != null &&
      anchor >= 0 &&
      head >= 0 &&
      anchor <= size &&
      head <= size
    ) {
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
  view.dispatch(tr);
}

/**
 * What changed between two fragments: [start, was) of `a` became
 * [start, now) of `b`. The two ends are found from the back: where they come
 * before `start`, the change is next to content like itself, can be read in
 * more than one way, and is given here as the reading that is furthest back.
 * It can be slid towards the front by up to `overlap`. Null when nothing
 * changed.
 */
function changedSpan(
  a: Fragment,
  b: Fragment,
): { start: number; was: number; now: number; overlap: number } | null {
  const start = a.findDiffStart(b);
  const end = a.findDiffEnd(b);
  if (start == null || end == null) {
    return null;
  }
  const overlap = Math.max(0, start - Math.min(end.a, end.b));
  return { start, was: end.a + overlap, now: end.b + overlap, overlap };
}

/**
 * The index after the last item a delta wrote, or removed when `removals`
 * count. Null when it did neither.
 */
function endOfDelta(
  delta: { retain?: number; insert?: { length: number } }[],
  removals: boolean,
): number | null {
  let index = 0;
  let last: number | null = null;
  for (const change of delta) {
    if (change.retain != null) {
      index += change.retain;
    } else if (change.insert != null) {
      index += change.insert.length;
      last = index;
    } else if (removals) {
      last = index;
    }
  }
  return last;
}

/**
 * Where the caret belongs after a redo that changed nothing but the content
 * of texts: after the last character it wrote or removed, which the event
 * tells exactly. Null for a redo that changed anything else, such as a block
 * that was added, and for one that changed only marks: `endOfChange` then
 * reads it from the documents.
 */
function endOfTextChange(
  event: LoroEventBatch,
  doc: LoroDocType,
  mapping: LoroNodeMapping,
  rootId: ContainerID,
): number | null {
  if (event.events.some(({ diff }) => diff.type !== "text")) {
    return null;
  }
  let end: number | null = null;
  for (const { target, diff } of event.events) {
    const last = diff.type === "text" ? endOfDelta(diff.diff, true) : null;
    if (last == null) {
      continue;
    }
    const pos = positionInContainer(target, last, doc, mapping, rootId);
    if (pos == null) {
      return null;
    }
    // The furthest in the document, when the redo wrote at several places.
    end = Math.max(end ?? 0, pos);
  }
  return end;
}

/**
 * The end of the last block a redo added, as its event tells: a position
 * between blocks, or at the end of the block when it is the last of its
 * parent. Null when it added none.
 */
function endOfAddedBlocks(
  event: LoroEventBatch,
  doc: LoroDocType,
  mapping: LoroNodeMapping,
  rootId: ContainerID,
): number | null {
  let end: number | null = null;
  for (const { target, diff } of event.events) {
    const last = diff.type === "list" ? endOfDelta(diff.diff, false) : null;
    if (last == null) {
      continue;
    }
    const pos = positionInContainer(target, last, doc, mapping, rootId);
    if (pos != null) {
      end = Math.max(end ?? 0, pos);
    }
  }
  return end;
}

/**
 * Where the caret belongs after a redo: at the end of what the redo changed,
 * as a position in `after`. Null when it changed no text, only marks or the
 * way the blocks are nested: the selection then stays on its text.
 *
 * `caret` is a position in `before`: where the caret is, or where the caret
 * was before the change that is redone, when the undo left that place with
 * the redo step. It settles a change that can be read in more than one way:
 * an "a" added to "aa" is the same document whichever "a" is the new one, and
 * so is an empty paragraph added before or after a boundary between blocks.
 * The reading that starts or ends at the caret is the one that happened
 * there. When the caret is somewhere else, the answer is `added`, the end of
 * the blocks the redo added as its event tells, when it added any.
 */
function endOfChange(
  before: Node,
  after: Node,
  caret: number,
  added: number | null,
): number | null {
  const span = changedSpan(before.content, after.content);
  if (span == null) {
    return null;
  }
  const { start, was, now, overlap } = span;
  // The same textblocks with the same text, in the same order: no text was
  // written or removed and no block added. An empty block that was added
  // shows as one more line.
  if (
    before.textBetween(0, before.content.size, "\n", "\ufffc") ===
    after.textBetween(0, after.content.size, "\n", "\ufffc")
  ) {
    return null;
  }
  for (const slide of [was - caret, start - caret]) {
    if (slide >= 0 && slide <= overlap) {
      return now - slide;
    }
  }
  return overlap > 0 ? added ?? now : now;
}

/** Puts the caret at a position of the document, or as near as it can be. */
export function setCaretNear(view: EditorView, pos: number): void {
  const { doc, selection } = view.state;
  if (view.isDestroyed || pos < 0 || pos > doc.content.size) {
    return;
  }
  const near = Selection.near(doc.resolve(pos), -1);
  if (!near.eq(selection)) {
    view.dispatch(view.state.tr.setSelection(near));
  }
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
