// The queue helpers against an in-memory ledger shaped like a client contract's generated
// Ledger. The compiled-circuit path (a real requestIndex, a real flush) is covered by
// packages/test-request-queue-contract.

import { describe, expect, it } from "vitest";

import {
  bytesToHex,
  flushedRequestIndex,
  flushSlots,
  movableFlushItems,
  newInputIndex,
  queuedRequestIndex,
  type RequestIdHex,
  requestIdHex,
  type SignetAttestationRecord,
  type SignetLedgerMap,
  type SignetOutputRequestEntry,
  type SignetRequestBufferEntry,
  type SignetRequestQueueLedger,
} from "../src/index.ts";

// Stand-ins for a client contract's compiled enums.
enum Action {
  deposit,
  withdraw,
}
enum FlushChannel {
  empty,
  request,
  attestation,
}

const bytes = (length: number, fill: number): Uint8Array => new Uint8Array(length).fill(fill);

// A stand-in for the compiled requestIndex circuit: entries with equal args hashes are twins.
const requestIndexByArgsHash = (entry: SignetRequestBufferEntry<Action>): Uint8Array =>
  entry.argsHash;

const CALLER_SIGNED: SignetRequestBufferEntry<Action> = {
  action: Action.deposit,
  useNextContractAccountNonce: false,
  nonce: 7n,
  inIndex: 1n,
  commitment: bytes(32, 0xc0),
  argsHash: bytes(32, 0xa1),
};
const CONTRACT_SIGNED: SignetRequestBufferEntry<Action> = {
  action: Action.withdraw,
  useNextContractAccountNonce: true,
  nonce: 0n,
  inIndex: 2n,
  commitment: bytes(32, 0xc0),
  argsHash: bytes(32, 0xa2),
};
const ATTESTATION: SignetAttestationRecord = {
  blockHeight: 101n,
  outputKind: 0,
  serializedOutputLength: 1n,
  outputHash: bytes(32, 0xee),
};
const REQUEST_ID_A = requestIdHex(bytes(32, 0x0a));
const REQUEST_ID_B = requestIdHex(bytes(32, 0x0b));

// ---- Harness ----

/** A ledger map over `entries`, comparing byte keys by value as the generated code does. */
const ledgerMap = <K extends bigint | Uint8Array, V>(
  entries: readonly (readonly [K, V])[],
): SignetLedgerMap<K, V> => {
  const keyOf = (key: K): string => (typeof key === "bigint" ? String(key) : bytesToHex(key));
  const byKey = new Map(entries.map(([key, value]) => [keyOf(key), value]));
  return {
    member: (key) => byKey.has(keyOf(key)),
    lookup: (key) => {
      const value = byKey.get(keyOf(key));
      if (value === undefined) throw new Error("absent");
      return value;
    },
    [Symbol.iterator]: () => entries.map(([key, value]): [K, V] => [key, value])[Symbol.iterator](),
  };
};

/** A queue ledger holding the given queued requests, open requests and queued attestations. */
const queueLedger = (
  queued: readonly SignetRequestBufferEntry<Action>[],
  open: readonly SignetRequestBufferEntry<Action>[],
  attestations: readonly RequestIdHex[],
): SignetRequestQueueLedger<Action> => ({
  inputRequestBuffer: ledgerMap(queued.map((entry) => [entry.inIndex, entry] as const)),
  outputRequestBuffer: ledgerMap(
    open.map((entry): readonly [Uint8Array, SignetOutputRequestEntry<Action>] => [
      requestIndexByArgsHash(entry),
      { entry, lastSeen: 100n },
    ]),
  ),
  inputAttestationBuffer: ledgerMap(
    attestations.map((id) => [Uint8Array.from(Buffer.from(id, "hex")), ATTESTATION] as const),
  ),
});

// ---- Tests ----

describe("flushSlots", () => {
  it("puts attestations first, then requests, then empty slots up to the width", () => {
    expect(
      flushSlots(4, FlushChannel, { inIndexes: [5n], requestIds: [REQUEST_ID_A, REQUEST_ID_B] }),
    ).toEqual([
      { channel: FlushChannel.attestation, inIndex: 0n, requestId: bytes(32, 0x0a) },
      { channel: FlushChannel.attestation, inIndex: 0n, requestId: bytes(32, 0x0b) },
      { channel: FlushChannel.request, inIndex: 5n, requestId: new Uint8Array(32) },
      { channel: FlushChannel.empty, inIndex: 0n, requestId: new Uint8Array(32) },
    ]);
  });

  it("refuses more items than the width", () => {
    expect(() =>
      flushSlots(2, FlushChannel, { inIndexes: [5n, 6n], requestIds: [REQUEST_ID_A] }),
    ).toThrow("a flush takes at most 2 items; got 3");
  });
});

describe("newInputIndex", () => {
  it("draws distinct 64-bit indexes", () => {
    const indexes = Array.from({ length: 16 }, () => newInputIndex());
    expect(new Set(indexes).size).toBe(16);
    for (const index of indexes) {
      expect(index >= 0n && index < 2n ** 64n).toBe(true);
    }
  });
});

describe("queuedRequestIndex", () => {
  it("is requestIndex of the queued caller-signed entry", () => {
    expect(
      queuedRequestIndex(queueLedger([CALLER_SIGNED], [], []), 1n, requestIndexByArgsHash),
    ).toEqual(CALLER_SIGNED.argsHash);
  });

  it.each([
    {
      name: "no request is queued",
      inIndex: 9n,
      error: /no request is queued under input index 9/,
    },
    {
      name: "the request takes the contract account's nonce",
      inIndex: 2n,
      error: /takes the contract account's nonce at its flush/,
    },
  ])("throws when $name", ({ inIndex, error }) => {
    expect(() =>
      queuedRequestIndex(
        queueLedger([CALLER_SIGNED, CONTRACT_SIGNED], [], []),
        inIndex,
        requestIndexByArgsHash,
      ),
    ).toThrow(error);
  });
});

describe("flushedRequestIndex", () => {
  it("finds the open request of the action under the input index", () => {
    expect(
      flushedRequestIndex(
        queueLedger([], [CALLER_SIGNED, CONTRACT_SIGNED], []),
        Action.withdraw,
        2n,
      ),
    ).toEqual(CONTRACT_SIGNED.argsHash);
  });

  it("throws when only another action's request carries the input index", () => {
    expect(() =>
      flushedRequestIndex(queueLedger([], [CALLER_SIGNED], []), Action.withdraw, 1n),
    ).toThrow("no open request of action 1 carries input index 1");
  });
});

describe("movableFlushItems", () => {
  it.each([
    {
      name: "carries every queued item, attestations and requests in ledger order",
      ledger: queueLedger([CALLER_SIGNED, CONTRACT_SIGNED], [], [REQUEST_ID_A, REQUEST_ID_B]),
      width: 4,
      first: { inIndexes: [], requestIds: [] },
      expected: { inIndexes: [1n, 2n], requestIds: [REQUEST_ID_A, REQUEST_ID_B] },
    },
    {
      name: "carries first ahead of the rest and caps at the width",
      ledger: queueLedger([CALLER_SIGNED, CONTRACT_SIGNED], [], [REQUEST_ID_A, REQUEST_ID_B]),
      width: 2,
      first: { inIndexes: [2n], requestIds: [REQUEST_ID_B] },
      expected: { inIndexes: [2n], requestIds: [REQUEST_ID_B] },
    },
    {
      name: "drops first items that are no longer queued",
      ledger: queueLedger([], [], []),
      width: 4,
      first: { inIndexes: [1n], requestIds: [REQUEST_ID_A] },
      expected: { inIndexes: [], requestIds: [] },
    },
    {
      name: "drops a caller-signed request whose twin is open",
      ledger: queueLedger([CALLER_SIGNED], [{ ...CALLER_SIGNED, inIndex: 9n }], []),
      width: 4,
      first: { inIndexes: [], requestIds: [] },
      expected: { inIndexes: [], requestIds: [] },
    },
    {
      name: "carries one of two caller-signed twins",
      ledger: queueLedger([CALLER_SIGNED, { ...CALLER_SIGNED, inIndex: 3n }], [], []),
      width: 4,
      first: { inIndexes: [], requestIds: [] },
      expected: { inIndexes: [1n], requestIds: [] },
    },
    {
      name: "carries contract-signed requests with equal arguments",
      ledger: queueLedger(
        [CONTRACT_SIGNED, { ...CONTRACT_SIGNED, inIndex: 3n }],
        [{ ...CONTRACT_SIGNED, inIndex: 9n }],
        [],
      ),
      width: 4,
      first: { inIndexes: [], requestIds: [] },
      expected: { inIndexes: [2n, 3n], requestIds: [] },
    },
  ])("$name", ({ ledger, width, first, expected }) => {
    expect(movableFlushItems(ledger, width, requestIndexByArgsHash, first)).toEqual(expected);
  });
});
