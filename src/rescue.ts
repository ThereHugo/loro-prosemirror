// Blocks left under a deleted block, in a tree.
//
// Loro deletes a node of a tree with all that is under it. A block that
// someone puts under another, or adds under it, while someone else deletes
// that other is deleted with it, and nobody asked for that. Such a block is
// told from those the deleted one held when it was deleted by when it got
// there: the deletion did not know of it, and it was not under the deleted
// block when the deletion was made, so a block only moved inside it goes
// with it. It is put back where the deleted block was, by each client that sees both changes. Two clients that do so
// at the same moment move it to one place: Loro keeps one of two moves.
import type {
  ContainerID,
  Frontiers,
  LoroDoc,
  LoroTree,
  LoroTreeNode,
  OpId,
  TreeID,
  VersionVector,
} from "loro-crdt";

/** The origin of the moves of `rescueBlocks`, which are no one's to undo. */
export const RESCUE_ORIGIN = "sys:rescue";

/** Where a block goes: under `parent`, or among the roots, at `index`. */
export type BlockPlace = { parent: TreeID | undefined; index: number };

/** Whether a block may go to a place, as the editor's schema says. */
export type FitsAt = (place: BlockPlace, block: LoroTreeNode) => boolean;

/** Whether `op` is in what `of` knew of: its causal past, itself included. */
function knew(doc: LoroDoc, of: OpId, op: OpId): boolean {
  const seen = doc.frontiersToVV([of]).get(op.peer);
  return seen != null && op.counter < seen;
}

/** An operation's Lamport time. */
function lamportOf(doc: LoroDoc, op: OpId): number {
  const change = doc.getChangeAt(op);
  return change.lamport + (op.counter - change.counter);
}

/** The peer of whichever of two operations Loro orders last. */
function laterPeer(doc: LoroDoc, one: OpId, other: OpId): string {
  const a = lamportOf(doc, one);
  const b = lamportOf(doc, other);
  if (a !== b) {
    return a > b ? one.peer : other.peer;
  }
  return BigInt(one.peer) > BigInt(other.peer) ? one.peer : other.peer;
}

/**
 * Whether `kid`, under `deleted` now, was there right before `deletion`, as
 * the page `then` shows. Kept for the document's life, since a fork of it
 * is costly: the answer holds as long as the kid's last move is `came`.
 */
const known = new WeakMap<LoroDoc, Map<string, boolean>>();
function wasThere(
  doc: LoroDoc,
  deleted: TreeID,
  deletion: OpId,
  kid: TreeID,
  came: OpId,
  then: () => LoroTree,
): boolean {
  let seen = known.get(doc);
  if (seen == null) {
    seen = new Map();
    known.set(doc, seen);
  }
  const key = `${deleted} ${deletion.counter}@${deletion.peer} ${kid} ${came.counter}@${came.peer}`;
  let answer = seen.get(key);
  if (answer == null) {
    answer = wasUnder(then(), kid, deleted);
    seen.set(key, answer);
  }
  return answer;
}

/**
 * The block whose deletion took `node` with it: `node` itself or a block
 * above it. A deleted node that was not taken with another is under Loro's
 * own root for deleted nodes, which is no node of the tree.
 */
function deletedAbove(tree: LoroTree, node: LoroTreeNode): LoroTreeNode {
  let at = node;
  for (;;) {
    const up = at.parent();
    if (up == null || tree.getNodeByID(up.id) == null) {
      return at;
    }
    at = up;
  }
}

/** Whether `id` was under `above` in `tree`, a tree of another version. */
function wasUnder(tree: LoroTree, id: TreeID, above: TreeID): boolean {
  let at = tree.getNodeByID(id);
  if (at == null || tree.isNodeDeleted(id)) {
    return false;
  }
  for (let up = at.parent(); up != null; up = up.parent()) {
    if (up.id === above) {
      return true;
    }
    at = up;
  }
  return false;
}

/**
 * Whether `block`, under `deleted` now, holds something its deletion did not
 * take on purpose: a block made since with nothing under it (a new
 * paragraph, a new empty item), or a block that was elsewhere. `then` is the
 * page right before the deletion.
 */
function carries(
  then: LoroTree,
  deleted: TreeID,
  block: LoroTreeNode,
): boolean {
  const kids = block.children() ?? [];
  const old = then.getNodeByID(block.id) != null;
  if (old ? !wasUnder(then, block.id, deleted) : kids.length === 0) {
    return true;
  }
  return kids.some((kid) => carries(then, deleted, kid));
}

/**
 * The blocks under `deleted` that its deletion did not know were there:
 * moved or added after it began, and not under it when it was made. A block
 * moved inside it, such as an item put elsewhere in the deleted list, was
 * known to be there and goes with it. `then` is the page right before the
 * deletion, read only when needed. With `mine`, only the blocks this client
 * is to put back: see `rescueBlocks`.
 */
function strandedUnder(
  doc: LoroDoc,
  deleted: LoroTreeNode,
  deletion: OpId,
  then: () => LoroTree,
  mine: boolean,
): LoroTreeNode[] {
  const out: LoroTreeNode[] = [];
  const walk = (node: LoroTreeNode) => {
    for (const kid of node.children() ?? []) {
      const came = kid.getLastMoveId();
      if (
        came != null &&
        !knew(doc, deletion, came) &&
        !wasThere(doc, deleted.id, deletion, kid.id, came, then)
      ) {
        // What is under it goes with it, unless it is only a new wrapper
        // around blocks the deletion knew were there, such as the list an
        // indent makes inside the deleted list.
        if (
          (!mine || laterPeer(doc, deletion, came) === doc.peerIdStr) &&
          carries(then(), deleted.id, kid)
        ) {
          out.push(kid);
        }
      } else {
        walk(kid);
      }
    }
  };
  walk(deleted);
  return out;
}

/** The version right before an operation. */
function before(doc: LoroDoc, op: OpId): Frontiers {
  const change = doc.getChangeAt(op);
  return op.counter > change.counter
    ? [{ peer: op.peer, counter: op.counter - 1 }]
    : change.deps;
}

/** A place among blocks: under `parent`, right after `after` or first. */
type Spot = { parent: TreeID | undefined; after: TreeID | undefined };

/**
 * Where a deleted block was, in the tree as it is: right after the last of
 * the blocks before it that is still under the same parent. When that
 * parent is deleted as well, where that one was. `first` is the page right
 * before `deleted`'s deletion. Null when it cannot be told, as with history
 * that is no longer kept.
 */
function placeOf(
  doc: LoroDoc,
  tree: LoroTree,
  deleted: LoroTreeNode,
  first: LoroTree,
): Spot | null {
  for (let hops = 0; hops < 64; hops++) {
    let parent: TreeID | undefined;
    let earlier: TreeID[];
    let was: LoroDoc | null = null;
    try {
      let then = first;
      if (hops > 0) {
        const deletion = deleted.getLastMoveId();
        if (deletion == null) {
          return null;
        }
        was = doc.forkAt(before(doc, deletion));
        then = was.getContainerById(tree.id) as LoroTree;
      }
      const node = then.getNodeByID(deleted.id);
      if (node == null) {
        return null;
      }
      const above = node.parent();
      parent = above?.id;
      const siblings = above == null ? then.roots() : (above.children() ?? []);
      earlier = siblings.slice(0, node.index() ?? 0).map((one) => one.id);
    } catch {
      return null;
    } finally {
      was?.free();
    }
    if (parent != null && tree.isNodeDeleted(parent)) {
      const node = tree.getNodeByID(parent);
      if (node == null) {
        return null;
      }
      deleted = deletedAbove(tree, node);
      continue;
    }
    for (let i = earlier.length - 1; i >= 0; i--) {
      const node = tree.getNodeByID(earlier[i]);
      if (
        node != null &&
        !tree.isNodeDeleted(node.id) &&
        node.parent()?.id === parent
      ) {
        return { parent, after: node.id };
      }
    }
    return { parent, after: undefined };
  }
  return null;
}

/**
 * What `deleted`'s deletion left under it, and where `deleted` was. Null
 * when it left nothing, or the place cannot be told.
 */
function planFor(
  doc: LoroDoc,
  tree: LoroTree,
  deleted: LoroTreeNode,
  mine: boolean,
): { stranded: LoroTreeNode[]; spot: Spot } | null {
  const deletion = deleted.getLastMoveId();
  if (deletion == null) {
    return null;
  }
  let was: LoroDoc | null = null;
  let then: LoroTree | null = null;
  const pageThen = (): LoroTree => {
    if (then == null) {
      was = doc.forkAt(before(doc, deletion));
      then = was.getContainerById(tree.id) as LoroTree;
    }
    return then;
  };
  try {
    const stranded = strandedUnder(doc, deleted, deletion, pageThen, mine);
    if (stranded.length === 0) {
      return null;
    }
    const spot = placeOf(doc, tree, deleted, pageThen());
    return spot == null ? null : { stranded, spot };
  } catch {
    return null;
  } finally {
    (was as LoroDoc | null)?.free();
  }
}

/**
 * How far each document's operations were looked through, for each of its
 * trees, by `rescueBlocks`: a document may hold several pages.
 */
const lookedUpTo = new WeakMap<LoroDoc, Map<ContainerID, VersionVector>>();

/**
 * Puts back the blocks left under a deleted block of `tree`, each where the
 * deleted block was, or what it holds when the schema takes that there and
 * not the block, or else right after the nearest block above that place
 * where the schema takes it. Returns whether it moved any. The moves are
 * not committed.
 *
 * With `"new"`, it looks only at what the operations that came since its
 * last look touched, and a block is put back only by the author of
 * whichever of the deletion and the move that left it there Loro orders
 * last: both see the other's change come in. A second client's move would
 * be one more, and could win over what someone does to the block once it
 * is back, such as deleting it. Each client judges by what it has seen, so
 * with three people two can still both put a block back: when a third
 * moved it inside the deleted block, or two deleted that block at once.
 * Operations are read rather than events: an
 * import that moves a block from one hidden place to another shows no
 * event. With `"all"`, as when an editor opens on a page where the two
 * changes met with no editor open, it looks at the whole tree and any
 * client puts a block back.
 */
export function rescueBlocks(
  doc: LoroDoc,
  tree: LoroTree,
  look: "new" | "all",
  fits: FitsAt,
): boolean {
  let versions = lookedUpTo.get(doc);
  if (versions == null) {
    versions = new Map();
    lookedUpTo.set(doc, versions);
  }
  const now = doc.oplogVersion();
  const last = versions.get(tree.id);
  if (look === "new" && last != null && last.compare(now) === 0) {
    now.free();
    return false;
  }
  versions.set(tree.id, now);
  const since = look === "new" ? last : undefined;
  if (look === "all") {
    last?.free();
  }
  const deleted = new Map<TreeID, LoroTreeNode>();
  const looked = new Set<TreeID>();
  const consider = (id: TreeID) => {
    if (looked.has(id)) {
      return;
    }
    looked.add(id);
    try {
      const node = tree.isNodeDeleted(id) ? tree.getNodeByID(id) : null;
      if (node != null) {
        const above = deletedAbove(tree, node);
        deleted.set(above.id, above);
      }
    } catch {
      // Not a node of this tree.
    }
  };
  if (since == null) {
    // Each deleted block that holds a block.
    for (const node of tree.getNodes({ withDeleted: true })) {
      const up = node.parent();
      if (up != null && tree.getNodeByID(up.id) != null) {
        consider(up.id);
      }
    }
  } else {
    // The blocks the operations since moved, made or deleted, and where.
    const { changes } = doc.exportJsonUpdates(since, now, false);
    since.free();
    for (const change of changes) {
      for (const { container, content } of change.ops) {
        if (container !== tree.id) {
          continue;
        }
        const op = content as { target?: TreeID; parent?: TreeID | null };
        if (op.target != null) {
          consider(op.target);
        }
        if (op.parent != null) {
          consider(op.parent);
        }
      }
    }
  }
  // Where each goes is read first: a fork of the document commits what is
  // pending, and the moves are committed as one change of their own.
  const plans: { stranded: LoroTreeNode[]; spot: Spot }[] = [];
  for (const block of deleted.values()) {
    const plan = planFor(doc, tree, block, look === "new");
    if (plan != null) {
      plans.push(plan);
    }
  }
  /** Where `spot` is now, with `more` blocks put there before. */
  const at = (spot: Spot, more = 0): BlockPlace => ({
    parent: spot.parent,
    index:
      (spot.after == null
        ? 0
        : (tree.getNodeByID(spot.after)?.index() ?? -1) + 1) + more,
  });
  let moved = false;
  for (const { stranded, spot } of plans) {
    const put = (block: LoroTreeNode, where: Spot) => {
      try {
        tree.move(block.id, where.parent, at(where).index);
      } catch {
        return;
      }
      moved = true;
      // The next one goes after this one.
      where.after = block.id;
    };
    // Right after a block above the place, by that block.
    const outer = new Map<TreeID, Spot>();
    for (const one of stranded) {
      if (fits(at(spot), one)) {
        put(one, spot);
        continue;
      }
      // A block that holds others, such as the list an indent adds under an
      // item: what it holds, when that fits where the deleted block was.
      const kids = one.children() ?? [];
      if (kids.length > 0 && kids.every((kid, i) => fits(at(spot, i), kid))) {
        for (const kid of kids) {
          put(kid, spot);
        }
        // Deleted itself, so that an undo of the deletion above it does
        // not bring it back empty.
        tree.delete(one.id);
        continue;
      }
      // Otherwise right after the nearest block above the place that the
      // schema takes it beside, such as a paragraph put into the deleted
      // item of a list: after the list.
      for (let up = spot.parent; up != null;) {
        const node = tree.getNodeByID(up);
        if (node == null || tree.isNodeDeleted(up)) {
          break;
        }
        let where = outer.get(up);
        if (where == null) {
          where = { parent: node.parent()?.id, after: up };
          outer.set(up, where);
        }
        if (fits(at(where), one)) {
          put(one, where);
          break;
        }
        up = where.parent;
      }
      // Where nothing takes it, it stays deleted.
    }
  }
  return moved;
}
