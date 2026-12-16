// What the page of one person exposes to the test, as `window.harness`.
//
// The test drives the editor with the keyboard and the mouse. This object is
// for the rest: starting the editor on a document, carrying updates between
// the pages, and reading what the person sees. Nothing here changes the
// editor's content or selection.

/** A ProseMirror document as JSON. */
export type DocJson = { type: string; content?: unknown[] };

export type StartOptions = {
  /** Shown on this person's cursor in the other editors. */
  name: string;
  /** The Loro peer id, as a decimal string. */
  peer: string;
  /** The document everyone starts from: a Loro snapshot, base64. */
  base: string;
  /** Undo merge interval in ms. Left out: the library's default. */
  mergeInterval?: number;
  /**
   * The colour of this person's cursor. Left out: an orange. Null: none is
   * sent, as from an app that sets no colour.
   */
  color?: string | null;
  /**
   * The cursor plugin before the sync plugin, instead of after it: the
   * cursors of the others are drawn whichever comes first.
   */
  cursorsFirst?: boolean;
};

export type Seen = {
  /** The editor's document, one line per textblock, marks as `<b:text>`. */
  lines: string[];
  /** The same with the person's own selection: `|`, or `[` and `]`. */
  mine: string[];
  /** The same with the others' cursors too: `{Name}`, `{Name[` and `]}`. */
  all: string[];
  /** The document with only the others' cursors, from the editor's state. */
  remote: string[];
  /** The same, read from the DOM: what is on screen. */
  screen: string[];
  /** The document built anew from the Loro document. */
  loro: string[];
  selection: { anchor: number; head: number };
  /** The browser's own selection, as positions in the document. */
  domSelection: { anchor: number; head: number } | null;
  focused: boolean;
  /** Where each other person's cursor is drawn. */
  cursors: { name: string; pos: number }[];
  /** The range drawn as each other person's selection. */
  highlights: { name: string; from: number; to: number }[];
  canUndo: boolean;
};

export type Harness = {
  /** A Loro snapshot of `doc`, written by a peer that is nobody's. */
  makeBase(doc: DocJson): string;
  start(options: StartOptions): void;
  /** The document updates made here since the last call, base64. */
  take(): string[];
  receive(updates: string[], how: "batch" | "each"): void;
  takePresence(): string[];
  receivePresence(updates: string[]): void;
  see(): Seen;
  /** Every place where `snippet` starts in the text of a block. */
  find(snippet: string): number[];
  /** Where the content of each textblock starts and ends, in document order. */
  textblocks(): { start: number; end: number }[];
  coords(pos: number): { x: number; top: number; bottom: number };
  /** Resolves once the timers and the frame that were pending have run. */
  settle(): Promise<void>;
  /**
   * The paste event a browser sends for a paste of `data` (type to value),
   * for an engine that does not let a page write the clipboard.
   */
  paste(data: { [type: string]: string }): void;
  /**
   * An input method's composition, as a browser does it, for an engine whose
   * input method Playwright cannot drive (Firefox, WebKit): the text being
   * composed is written into the text at the caret, with the composition
   * events and the input events around it. `commit` ends it. A composition
   * the browser would have ended, its text node rewritten by the editor,
   * starts again at the caret, as an input method then does.
   */
  compose(text: string, commit: boolean): void;
};
