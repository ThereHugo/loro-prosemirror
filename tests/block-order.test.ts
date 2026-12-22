// The order of the blocks when two people add blocks at one place at one
// time, and one of them goes on, undoes and redoes.
import { LoroDoc, LoroMap, LoroTree } from "loro-crdt";
import { splitBlock } from "prosemirror-commands";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getBlockStore, readKids } from "../src";
import { p, pair, settle, type Replica } from "./replica";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const enter = (who: Replica) => {
  splitBlock(who.state, (tr) => who.dispatch(tr));
};
/** The lines b wrote, and those that were there, in the order `who` sees them. */
const lines = (who: Replica) => who.text.match(/start|B\d|end/g);
const caretAfter = (who: Replica, text: string) => {
  who.state.doc.descendants((node, pos) => {
    if (node.isText && node.text!.includes(text)) {
      who.caretAt(pos + node.text!.indexOf(text) + text.length);
    }
  });
};

/**
 * Both press Enter at the end of "start" at one time. b has typed before it:
 * with one index for both, Loro then puts b's block second for any peer ids.
 */
const bothEnter = (peers: [bigint, bigint]) => {
  const [a, b] = pair(...peers);
  b.fill(p("start"), p("end"));
  settle([a, b]);
  caretAfter(b, "end");
  b.type(" of the page");
  caretAfter(a, "start");
  caretAfter(b, "start");
  enter(a);
  enter(b);
  b.type("B0");
  settle([a, b]);
  return [a, b];
};

for (const peers of [
  [11n, 12n],
  [12n, 11n],
] as [bigint, bigint][]) {
  describe(`blocks added at one place, peers ${peers.join(" and ")}`, () => {
    it("keeps the order of the other's when both go on", () => {
      const [a, b] = bothEnter(peers);
      enter(b);
      b.type("B1");
      // Later than b's: Loro orders what has one index by when it was moved.
      a.type("later");
      enter(a);
      settle([a, b]);
      for (const who of [a, b]) {
        expect(lines(who)).toEqual(["start", "B0", "B1", "end"]);
        who.check("after both went on");
      }
    });

    it("keeps the order of the other's through an undo and a redo", () => {
      const [a, b] = bothEnter(peers);
      b.type(" and more");
      enter(b);
      b.type("B1");
      enter(a);
      settle([a, b]);
      const all = a.text;
      for (const step of ["undo", "redo"] as const) {
        a[step]();
        settle([a, b]);
        for (const who of [a, b]) {
          expect(lines(who), step).toEqual(["start", "B0", "B1", "end"]);
          who.check(`after the ${step}`);
        }
      }
      expect(a.text).toBe(all);
    });

    it.runIf(getBlockStore() === "tree")(
      "moves no other block to put one between two",
      () => {
        const [a, b] = bothEnter(peers);
        const from = a.doc.oplogVersion();
        // After the first of the two blocks, whoever wrote it.
        const second = a.state.doc.child(0).nodeSize + 1;
        a.caretAt(second + a.state.doc.child(1).content.size);
        enter(a);
        const tree = (a.doc.getMap("doc") as LoroMap).get("tree") as LoroTree;
        const ops = a.doc
          .exportJsonUpdates(from, undefined, false)
          .changes.flatMap((change) => change.ops)
          .filter((op) => op.container === tree.id)
          .map((op) => (op.content as { type: string }).type);
        expect(ops).toEqual(["create"]);
        settle([a, b]);
        b.check("after the block between");
      },
    );
  });
}

// Loro draws the end of each index from the peer id: many ids, many draws.
it("keeps the order of the other's through an undo and a redo for many peer ids", () => {
  const wrong: string[] = [];
  for (let i = 0; i < 400; i++) {
    const low = BigInt(1000 + i * 2);
    const peers: [bigint, bigint] =
      i % 2 === 0 ? [low, low + 1n] : [low + 1n, low];
    const [a, b] = bothEnter(peers);
    b.type(" and more");
    enter(b);
    b.type("B1");
    enter(a);
    settle([a, b]);
    for (const step of ["merge", "undo", "redo"] as const) {
      if (step !== "merge") {
        a[step]();
        settle([a, b]);
      }
      if (lines(a)?.join() !== "start,B0,B1,end" || a.text !== b.text) {
        wrong.push(`${step}, peers ${peers.join(" and ")}`);
      }
    }
  }
  expect(wrong).toEqual([]);
}, 60_000);

it("leaves the indexes of a tree of the app's own as the app set them", () => {
  const doc = new LoroDoc();
  doc.setPeerId(11n);
  const own = doc.getMap("app").setContainer("tree", new LoroTree());
  own.enableFractionalIndex(0);
  readKids(doc.getMap("app") as LoroMap, true);
  // One byte and the end mark at most: nothing random after it.
  expect(own.createNode().fractionalIndex()).toBe("80");
});
