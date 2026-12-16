import { Schema } from "prosemirror-model";
import { EditorState } from "prosemirror-state";
import { getBlockStore, getInlineStore } from "../src";
import {
  type Kids,
  type LoroNode,
  getLoroMapAttributes,
  getLoroMapChildren,
  readKids,
  TreeKids,
} from "../src/lib";
import { LoroList, LoroMap, LoroText } from "loro-crdt";

export function createEditorState(schema: Schema, content: any): EditorState {
  const doc = schema.nodeFromJSON(content);
  return EditorState.create({
    doc,
    schema,
  });
}

export function insertLoroText(parent: LoroList | Kids): LoroText {
  return (parent as LoroList).insertContainer(parent.length, new LoroText());
}

export function insertLoroMap(
  parent: LoroList | Kids,
  nodeName: string,
): LoroNode {
  const obj = (parent as LoroList).insertContainer(
    parent.length,
    new LoroMap(),
  );
  setupLoroMap(obj, nodeName);
  return obj as unknown as LoroNode;
}

export function setupLoroMap(obj: LoroMap, nodeName: string): void {
  obj.set("nodeName", nodeName);
  getLoroMapChildren(obj as unknown as LoroNode);
  getLoroMapAttributes(obj as unknown as LoroNode);
}

/**
 * What a Loro document holds, in the shape the plain list gives it: each node
 * with its name, its attributes and its children. The same whether the blocks
 * are in lists or in a tree.
 */
export function storedShape(root: LoroMap): Record<string, unknown> {
  const json = root.toJSON() as Record<string, unknown>;
  const kids = readKids(root, true);
  if (kids instanceof TreeKids) {
    delete json.tree;
    json.children = kids.toArray().map((child) => storedShape(child));
  }
  return json;
}

export function oneMs(): Promise<void> {
  return new Promise((r) => setTimeout(r));
}

/**
 * What a test expects with the blocks in a plain list and in a tree: in a
 * tree a block that is moved, or put into a list, stays the same block.
 */
export const byStore = <T>(list: T, tree: T): T =>
  getBlockStore() === "tree" ? tree : list;

/** What a test expects with inline nodes in maps, and in the text. */
export const byInline = <T>(map: T, text: T): T =>
  getInlineStore() === "text" ? text : map;
