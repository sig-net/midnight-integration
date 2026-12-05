import { bytesToHex } from "./byte-codecs.ts";
import type { RequestId } from "./signet-requests.ts";

/**
 * The SignetRequestQueue ledger fields as a client contract's generated `Ledger` exposes
 * them. Structural, so the ledger of any contract that imports the queue module and
 * exports its buffers satisfies it.
 *
 * @template Action - The client contract's compiled `Action` enum.
 */
export interface SignetRequestQueueLedger<Action> {
  /** Queued requests by input index, waiting for a flush. */
  readonly inputRequestBuffer: SignetLedgerMap<bigint, SignetRequestBufferEntry<Action>>;
  /** Flushed requests by request index, open until settled. */
  readonly outputRequestBuffer: SignetLedgerMap<Uint8Array, SignetOutputRequestEntry<Action>>;
  /** Verified attestations by request id, waiting for a flush. */
  readonly inputAttestationBuffer: SignetLedgerMap<RequestId, SignetAttestationRecord>;
}

/**
 * The generated ledger view of a Compact `Map<K, V>`.
 *
 * @template K - The key as the generated code takes it.
 * @template V - The value as the generated code returns it.
 */
export interface SignetLedgerMap<K, V> extends Iterable<[K, V]> {
  /**
   * @param key - The key to probe.
   * @returns `true` when the map holds an entry for `key`.
   */
  member(key: K): boolean;
  /**
   * @param key - The key to fetch.
   * @returns The stored value. Throws when absent: guard with {@link member} first.
   */
  lookup(key: K): V;
}

/**
 * A SignetRequestQueue `RequestBufferEntry`.
 *
 * @template Action - The client contract's compiled `Action` enum.
 */
export interface SignetRequestBufferEntry<Action> {
  /** The kind of request. */
  readonly action: Action;
  /** Whether the flush assigns the contract account's next nonce. */
  readonly useNextContractAccountNonce: boolean;
  /** The target-chain nonce: the caller's before the flush, the assigned one after. */
  readonly nonce: bigint;
  /** The input index the request was queued under. */
  readonly inIndex: bigint;
  /** The requester's ownership commitment. */
  readonly commitment: Uint8Array;
  /** The hash of the action's arguments. */
  readonly argsHash: Uint8Array;
}

/**
 * A SignetRequestQueue `OutputRequestEntry`: a flushed request.
 *
 * @template Action - The client contract's compiled `Action` enum.
 */
export interface SignetOutputRequestEntry<Action> {
  /** The flushed entry. */
  readonly entry: SignetRequestBufferEntry<Action>;
  /** The queue's last seen height at the flush: every settling attestation is above it. */
  readonly lastSeen: bigint;
}

/** A SignetRequestQueue `AttestationRecord`: a verified attestation. */
export interface SignetAttestationRecord {
  /** The target-chain block height of the attested outcome. */
  readonly blockHeight: bigint;
  /** The attested `OutputKind`. */
  readonly outputKind: number;
  /** The byte width of the attested output. */
  readonly serializedOutputLength: bigint;
  /** The hash of the attested output. */
  readonly outputHash: Uint8Array;
}

/**
 * The SignetRequestQueue pure circuits the helpers call, as a client contract's compiled
 * `pureCircuits` exposes them.
 *
 * @template Action - The client contract's compiled `Action` enum.
 */
export interface SignetRequestQueuePureCircuits<Action> {
  /**
   * @param entry - A queue entry carrying its final nonce.
   * @returns The outputRequestBuffer index the entry moves to when flushed.
   */
  requestIndex(entry: SignetRequestBufferEntry<Action>): Uint8Array;
}

/** Queued items for one flush. */
export interface SignetFlushItems {
  /** Input indexes of queued requests. */
  readonly inIndexes: readonly bigint[];
  /** Request ids of queued attestations. */
  readonly requestIds: readonly RequestId[];
}

/**
 * The compiled `FlushChannel` enum of the client contract, passed as its enum object.
 *
 * @template Channel - The compiled `FlushChannel` enum.
 */
export interface SignetFlushChannels<Channel> {
  /** The slot carries nothing. */
  readonly empty: Channel;
  /** The slot carries a queued request. */
  readonly request: Channel;
  /** The slot carries a queued attestation. */
  readonly attestation: Channel;
}

/**
 * A SignetRequestQueue `FlushSlot`, as the compiled flush circuit takes it.
 *
 * @template Channel - The compiled `FlushChannel` enum.
 */
export interface SignetFlushSlot<Channel> {
  /** What the slot carries. */
  readonly channel: Channel;
  /** The input index, read when the slot carries a request. */
  readonly inIndex: bigint;
  /** The request id, read when the slot carries an attestation. */
  readonly requestId: RequestId;
}

/**
 * The slot vector of a flush circuit of `width` slots: attestation slots first, so the
 * request slots behind them record those heights as their `lastSeen`, then request slots,
 * then empty slots up to the width.
 *
 * @param width - The slot count of the client contract's flush circuit.
 * @param flushChannel - The client contract's compiled `FlushChannel` enum.
 * @param items - The queued items to carry.
 * @returns The padded slot vector.
 * @throws {Error} When the items outnumber the width.
 */
export function flushSlots<Channel>(
  width: number,
  flushChannel: SignetFlushChannels<Channel>,
  items: SignetFlushItems,
): SignetFlushSlot<Channel>[] {
  const carried = items.inIndexes.length + items.requestIds.length;
  if (carried > width) {
    throw new Error(`a flush takes at most ${String(width)} items; got ${String(carried)}`);
  }
  const noRequestId = new Uint8Array(32);
  return [
    ...items.requestIds.map((requestId) => ({
      channel: flushChannel.attestation,
      inIndex: 0n,
      requestId,
    })),
    ...items.inIndexes.map((inIndex) => ({
      channel: flushChannel.request,
      inIndex,
      requestId: noRequestId,
    })),
    ...Array.from({ length: width - carried }, () => ({
      channel: flushChannel.empty,
      inIndex: 0n,
      requestId: noRequestId,
    })),
  ];
}

/**
 * A fresh input index for a start circuit: 64 random bits, which keep requests unlinkable.
 *
 * @returns The index to queue a request under.
 */
export function newInputIndex(): bigint {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return new DataView(bytes.buffer).getBigUint64(0);
}

/**
 * The request index a queued request with a caller-named nonce moves to when flushed. A
 * request on the contract account's nonce has no index before its flush assigns the nonce:
 * read it afterwards with {@link flushedRequestIndex}.
 *
 * @param ledger - The client contract's ledger.
 * @param inIndex - The request's input index.
 * @param pureCircuits - The client contract's compiled `pureCircuits`.
 * @returns The request index.
 * @throws {Error} When no request is queued under `inIndex`, or it is on the contract
 *   account's nonce.
 */
export function queuedRequestIndex<Action>(
  ledger: SignetRequestQueueLedger<Action>,
  inIndex: bigint,
  pureCircuits: SignetRequestQueuePureCircuits<Action>,
): Uint8Array {
  if (!ledger.inputRequestBuffer.member(inIndex)) {
    throw new Error(`no request is queued under input index ${String(inIndex)}`);
  }
  const entry = ledger.inputRequestBuffer.lookup(inIndex);
  if (entry.useNextContractAccountNonce) {
    throw new Error(
      `the request under input index ${String(inIndex)} takes the contract account's nonce at its flush: read its index with flushedRequestIndex once flushed`,
    );
  }
  return pureCircuits.requestIndex(entry);
}

/**
 * The request index of the open `action` request queued under `inIndex`. An action's
 * start circuit refuses an input index in use until the request settles, so at most one
 * open request of the action carries it.
 *
 * @param ledger - The client contract's ledger.
 * @param action - The request's action.
 * @param inIndex - The input index the request was queued under.
 * @returns The request index.
 * @throws {Error} When no open request of `action` carries `inIndex`.
 */
export function flushedRequestIndex<Action>(
  ledger: SignetRequestQueueLedger<Action>,
  action: Action,
  inIndex: bigint,
): Uint8Array {
  for (const [index, { entry }] of ledger.outputRequestBuffer) {
    if (entry.action === action && entry.inIndex === inIndex) return index;
  }
  throw new Error(
    `no open request of action ${String(action)} carries input index ${String(inIndex)}`,
  );
}

/**
 * The queued items one flush of `width` slots can carry without failing: `first` ahead
 * of the rest, then the queued attestations and requests in ledger order. Items no
 * longer queued are dropped, and so is a request with a caller-named nonce whose request
 * index is open or taken by an earlier request of the batch, which the flush refuses. A
 * request on the contract account's nonce always moves: the flush gives it a nonce no
 * other request holds.
 *
 * @param ledger - The client contract's ledger.
 * @param width - The slot count of the client contract's flush circuit.
 * @param pureCircuits - The client contract's compiled `pureCircuits`.
 * @param first - Items to carry ahead of every other queued item.
 * @returns The items, at most `width` of them, ready for {@link flushSlots}.
 */
export function movableFlushItems<Action>(
  ledger: SignetRequestQueueLedger<Action>,
  width: number,
  pureCircuits: SignetRequestQueuePureCircuits<Action>,
  first: SignetFlushItems = { inIndexes: [], requestIds: [] },
): SignetFlushItems {
  const requestIds: RequestId[] = [];
  const inIndexes: bigint[] = [];
  const takenRequestIds = new Set<string>();
  const takenInIndexes = new Set<bigint>();
  const takenRequestIndexes = new Set<string>();
  const full = (): boolean => requestIds.length + inIndexes.length === width;
  const addAttestation = (requestId: RequestId): void => {
    const key = bytesToHex(requestId);
    if (full() || takenRequestIds.has(key)) return;
    if (!ledger.inputAttestationBuffer.member(requestId)) return;
    takenRequestIds.add(key);
    requestIds.push(requestId);
  };
  const addRequest = (inIndex: bigint): void => {
    if (full() || takenInIndexes.has(inIndex)) return;
    if (!ledger.inputRequestBuffer.member(inIndex)) return;
    const entry = ledger.inputRequestBuffer.lookup(inIndex);
    if (!entry.useNextContractAccountNonce) {
      const index = pureCircuits.requestIndex(entry);
      const key = bytesToHex(index);
      if (takenRequestIndexes.has(key) || ledger.outputRequestBuffer.member(index)) return;
      takenRequestIndexes.add(key);
    }
    takenInIndexes.add(inIndex);
    inIndexes.push(inIndex);
  };
  first.requestIds.forEach(addAttestation);
  first.inIndexes.forEach(addRequest);
  for (const [requestId] of ledger.inputAttestationBuffer) addAttestation(requestId);
  for (const [inIndex] of ledger.inputRequestBuffer) addRequest(inIndex);
  return { inIndexes, requestIds };
}
