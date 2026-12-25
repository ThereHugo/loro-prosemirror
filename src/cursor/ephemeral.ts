import { Cursor, EphemeralStore, type PeerID } from "loro-crdt";
import { PluginKey } from "prosemirror-state";

import {
  createCursorPlugin,
  type CursorPluginOptions,
  type CursorPresenceState,
  type CursorPresenceStore,
} from "./common";

type CursorEphemeralPayload = {
  anchor: Uint8Array | null;
  focus: Uint8Array | null;
  user: { name: string; color: string } | null;
};

type CursorEphemeralStateMap = Record<string, CursorEphemeralPayload>;

/**
 * loro-crdt's ephemeral store orders the states of a peer by the millisecond
 * they were set in, and of two set in the same one a receiver keeps the
 * first. So this store sets at most one state per millisecond, and the latest
 * that was asked for when one had to wait. Every editor on the store shares
 * that turn, and so does the empty state an editor leaves when it is
 * destroyed.
 */
export class CursorEphemeralStore extends EphemeralStore<CursorEphemeralStateMap> {
  private peer: PeerID;
  private wroteAt = 0;
  /** The state that waits for the next millisecond. */
  private waiting?: CursorPresenceState;
  private destroyed = false;

  constructor(peer: PeerID, timeout?: number) {
    super(timeout);
    this.peer = peer;
  }

  setLocal(state: CursorPresenceState) {
    if (this.destroyed) {
      return;
    }
    if (this.waiting == null && Date.now() > this.wroteAt) {
      this.write(state);
      return;
    }
    if (this.waiting == null) {
      setTimeout(this.writeWaiting, 1);
    }
    this.waiting = state;
  }

  private writeWaiting = () => {
    if (Date.now() <= this.wroteAt) {
      setTimeout(this.writeWaiting, 1);
      return;
    }
    if (this.destroyed) {
      this.end();
      return;
    }
    const state = this.waiting!;
    this.waiting = undefined;
    this.write(state);
  };

  /**
   * Takes the local state away, which would otherwise leave others with a
   * cursor that nothing will remove, and sets nothing more. The removal has
   * its millisecond too, so loro-crdt's store can end a moment later: from
   * 1.21.2 it throws at any use after that. An editor that lives on reads no
   * state from here on.
   */
  destroy() {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    if (this.waiting != null) {
      // Its timer ends the store.
      this.waiting = undefined;
      return;
    }
    this.writeWaiting();
  }

  private end() {
    if (this.get(this.peer) != null) {
      this.delete(this.peer);
    }
    super.destroy();
  }

  private write(state: CursorPresenceState) {
    if (!state.anchor && !state.focus && !state.user) {
      this.delete(this.peer);
    } else {
      this.set(this.peer, {
        anchor: state.anchor?.encode() ?? null,
        focus: state.focus?.encode() ?? null,
        user: state.user ?? null,
      });
    }
    // Read after the write: the store may have taken a later millisecond.
    this.wroteAt = Date.now();
  }

  /** The local state, or the one that is waiting to be set. */
  getLocal(): CursorPresenceState | undefined {
    if (this.destroyed) {
      return undefined;
    }
    if (this.waiting != null) {
      return this.waiting;
    }
    const state = this.get(this.peer);
    if (!state) {
      return undefined;
    }

    return {
      anchor: state.anchor ? Cursor.decode(state.anchor) : undefined,
      focus: state.focus ? Cursor.decode(state.focus) : undefined,
      user: state.user ?? undefined,
    };
  }

  getAll(): { [peer in PeerID]: CursorPresenceState } {
    const ans: { [peer in PeerID]: CursorPresenceState } = {};
    if (this.destroyed) {
      return ans;
    }
    for (const [peer, state] of Object.entries(this.getAllStates())) {
      if (!state) {
        continue;
      }

      ans[peer as PeerID] = {
        anchor: state.anchor ? Cursor.decode(state.anchor) : undefined,
        focus: state.focus ? Cursor.decode(state.focus) : undefined,
        user: state.user ?? undefined,
      };
    }
    return ans;
  }

  subscribeBy(listener: (by: "local" | "import" | "timeout") => void) {
    return super.subscribe((event) => listener(event.by));
  }
}

const loroEphemeralCursorPluginKey = new PluginKey<{
  presenceUpdated: boolean;
}>("loro-ephemeral-cursor");

export const LoroEphemeralCursorPlugin = (
  store: CursorEphemeralStore,
  options: CursorPluginOptions,
) =>
  createCursorPlugin(
    loroEphemeralCursorPluginKey,
    ephemeralStoreAdapter(store),
    options,
  );

const ephemeralStoreAdapter = (
  store: CursorEphemeralStore,
): CursorPresenceStore => ({
  getAll: () => store.getAll(),
  getLocal: () => store.getLocal(),
  setLocal: (state) => store.setLocal(state),
  subscribe: (listener) => store.subscribeBy(listener),
});
