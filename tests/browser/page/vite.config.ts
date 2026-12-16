import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";

const here = fileURLToPath(new URL(".", import.meta.url));
const root = resolve(here, "../../..");

// LORO_PROSEMIRROR_SRC: the `src` directory of another checkout of the
// library, inside this repository so that it finds the same dependencies.
// The page then runs on that source: the same tests on another version.
const other = process.env.LORO_PROSEMIRROR_SRC;
const libraryFromElsewhere: Plugin = {
  name: "library-from-elsewhere",
  enforce: "pre",
  resolveId(source, importer) {
    if (other && importer?.startsWith(here) && source === "../../../src") {
      return resolve(root, other, "index.ts");
    }
    return null;
  },
};

// Serves the page of one person. The library is taken from `src`, not from a
// build. loro-crdt's `base64` entry carries its WASM inline, so that no plugin
// is needed to load it.
export default defineConfig({
  root: here,
  plugins: [libraryFromElsewhere],
  // LORO_BLOCKS=tree: the page keeps blocks in a Loro tree (`setBlockStore`).
  define: {
    __LORO_BLOCKS__: JSON.stringify(process.env.LORO_BLOCKS ?? "list"),
    // LORO_INLINE=text: inline nodes are characters of the text (`setInlineStore`).
    __LORO_INLINE__: JSON.stringify(process.env.LORO_INLINE ?? "map"),
  },
  resolve: {
    alias: [{ find: /^loro-crdt$/, replacement: "loro-crdt/base64" }],
  },
  server: { fs: { allow: [root] } },
});
