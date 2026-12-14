import { setBlockStore } from "../src";

if (process.env.LORO_BLOCKS === "tree") {
  setBlockStore("tree");
}
