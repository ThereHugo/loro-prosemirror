import { setBlockStore, setInlineStore } from "../src";

if (process.env.LORO_BLOCKS === "tree") {
  setBlockStore("tree");
}
if (process.env.LORO_INLINE === "text") {
  setInlineStore("text");
}
