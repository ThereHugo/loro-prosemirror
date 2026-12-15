import type { ContainerID, LoroEventBatch } from "loro-crdt";
import type { Fragment, Node } from "prosemirror-model";
import { Selection } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";

import { positionAfterBlock, positionInContainer } from "./cursor/common";
import type { LoroDocType, LoroNodeMapping } from "./lib";

// Where the caret belongs after a redo, read from what the redo changed.

/**
 * What changed between two fragments: [start, was) of `a` became
 * [start, now) of `b`. The two ends are found from the back: where they come
 * before `start`, the change is next to content like itself, can be read in
 * more than one way, and is given here as the reading that is furthest back.
 * It can be slid towards the front by up to `overlap`. Null when nothing
 * changed.
 */
export function changedSpan(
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
export function endOfTextChange(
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
 * parent. Null when it added none. In a list of blocks that is the list's
 * insertions, in a tree the blocks it created.
 */
export function endOfAddedBlocks(
  event: LoroEventBatch,
  doc: LoroDocType,
  mapping: LoroNodeMapping,
  rootId: ContainerID,
): number | null {
  let end: number | null = null;
  for (const { target, diff } of event.events) {
    if (diff.type === "tree") {
      // Blocks in a tree: each that the redo created, or brought back.
      for (const item of diff.diff) {
        if (item.action !== "create") {
          continue;
        }
        const block = `cid:${item.target}:Map` as ContainerID;
        const pos = positionAfterBlock(block, doc, mapping, rootId);
        if (pos != null) {
          end = Math.max(end ?? 0, pos);
        }
      }
      continue;
    }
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
export function endOfChange(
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
  return overlap > 0 ? (added ?? now) : now;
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
