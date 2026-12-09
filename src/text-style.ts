import type { Loro } from "loro-crdt";
import type { Schema } from "prosemirror-model";

const LORO_TEXT_STYLE_CACHE = new WeakSet<Loro>();

function getLoroTextStyle(schema: Schema): {
  [mark: string]: { expand: "before" | "after" | "none" | "both" };
} {
  return Object.fromEntries(
    Object.entries(schema.marks).map(([markName, markType]) => [
      markName,
      // ProseMirror marks are inclusive unless the spec says otherwise, so
      // only an explicit `inclusive: false` should map to "none".
      { expand: markType.spec.inclusive !== false ? "after" : "none" },
    ]),
  );
}

export function configLoroTextStyle(doc: Loro, schema: Schema) {
  // Avoid reconfiguring the text style for the same Loro document.
  if (LORO_TEXT_STYLE_CACHE.has(doc)) {
    return;
  }
  LORO_TEXT_STYLE_CACHE.add(doc);

  doc.configTextStyle(getLoroTextStyle(schema));
  // Marks of another version of the app, which this schema does not have,
  // are kept in the text. Loro needs a style for them when it applies them
  // again, as an undo of a deletion of their text does. This sets the
  // document's default text style: an app that wants another default for its
  // own texts sets it after the plugin has started.
  doc.configDefaultTextStyle({ expand: "after" });
}
