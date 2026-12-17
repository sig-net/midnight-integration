// SignetRequestResponseReader over stub sources: the requester ledger is
// encoded with the canonical descriptors into a StateValue tree (the shape
// the indexer returns) and served through a stub state source; the signet
// responder's responses are served as decoded events through a stub event
// source (built by the test-local encode twins in signet-event-fixtures.ts).
// No network, no compiled contract.

import {
  ChargedState,
  CompactTypeUnsignedInteger,
  ContractState,
  StateMap,
  StateValue,
} from "@midnightntwrk/compact-runtime-v1";
import { SerializedContractState } from "@midnightntwrk/midnight-js-types";
import { computeAddress, SigningKey } from "ethers";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  buildSignedTronTransaction,
  buildTronRawTransaction,
  bytesToHex,
  calculateRequestId,
  type DecodedSignetEvent,
  decodeSignetEvent,
  deriveBidirectionalEpsilon,
  evmAddressAbiWord,
  findVerifiedRespondBidirectionalEvent,
  MPCDestination,
  MPCSignatureAlgorithm,
  numericAbiWord,
  OutputKind,
  pureCircuits,
  requestIdHex,
  type RespondBidirectionalEvent,
  SECP256K1_ORDER,
  type SignatureRespondedEvent,
  type SignBidirectionalEvent,
  signBidirectionalEventToSignedEvmTransaction,
  signBidirectionalEventToUnsignedEvmTransaction,
  type SignetMiscEvent,
  type SignetPublicStateSource,
  SignetRequestResponseReader,
  tronAddressFromEvm,
  tronAddressToBase58,
  tronSignBidirectionalEventDescriptor,
  tronTransactionId,
  type TronTriggerSmartContractTxParams,
  TxParamType,
} from "../src/index.ts";
import { recoverSignatureAddress } from "../src/signature-response-verification.ts";
import { signBidirectionalEventDescriptor } from "../src/signet-evtype2tx-requests.ts";
// Package-internal descriptors, imported from their defining modules.
import { requestIdType } from "../src/signet-requests.ts";
import {
  attestRespondBidirectional,
  ecdsaSignatureToMpcSignature,
  secp256k1PublicKeyOf,
} from "../src/testing.ts";
import {
  indexedEventsOf,
  notificationEventOf,
  respondBidirectionalEventOf,
  signatureRespondedEventOf,
  streamOf,
} from "./signet-event-fixtures.ts";

// Calls through to the real recovery, so tests can count how often the
// reader pays for one.
vi.mock(import("../src/signature-response-verification.ts"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    recoverSignatureAddress: vi.fn(actual.recoverSignatureAddress),
  };
});

beforeEach(() => {
  vi.mocked(recoverSignatureAddress).mockClear();
});

// The ERC20 transfer(address,uint256) selector: a realistic calldata fixture.
const ERC20_TRANSFER_SELECTOR = new Uint8Array([0xa9, 0x05, 0x9c, 0xbb]);

// ---- Fixtures ----

const bytes = (length: number, fill: number) => new Uint8Array(length).fill(fill);

const u64 = new CompactTypeUnsignedInteger(18446744073709551615n, 8);

/** The sample request's capacities (the vault's EvmType2TxParams<2, 0, 0>). */
const REQUEST_DESCRIPTOR = signBidirectionalEventDescriptor(2, 0, 0, 34, 34);

const UNKNOWN_ID_HEX = requestIdHex(bytes(32, 0x30));
// Someone else's request: posts declared under this id must never surface
// when reading REQUEST_ID's posts. Routing data only, so it needs no record.
const FOREIGN_REQUEST_ID = bytes(32, 0x31);

// REQUEST's `sender`: the reader's lookup drops a record read from any other address.
const REQUESTER_ADDRESS = "00".repeat(32);
const RESPONDER_CONTRACT_ADDRESS = "responder-contract-address";

/**
 * Known-good request record for a `transfer(vault, amount)` deposit: the
 * base every test uses. Shared across tests: NEVER mutate.
 */
const REQUEST: SignBidirectionalEvent = {
  sender: { bytes: new Uint8Array(32) },
  keyVersion: 2n,
  path: new Uint8Array(32),
  algo: MPCSignatureAlgorithm.ecdsa,
  signatureDest: MPCDestination.unused,
  params: new Uint8Array(64),
  txParamType: TxParamType.evmType2,
  txParams: {
    to: bytes(20, 0xaa),
    chainId: 11155111n,
    nonce: 7n,
    gasLimit: 100_000n,
    maxFeePerGas: 30_000_000_000n,
    maxPriorityFeePerGas: 1_000_000_000n,
    value: 0n,
    accessListEntryCount: 0n,
    accessList: [],
    calldata: {
      is_some: true,
      value: {
        selector: ERC20_TRANSFER_SELECTOR,
        noWords: 2n,
        words: [evmAddressAbiWord(bytes(20, 0xee)), numericAbiWord(1_000_000n)],
      },
    },
  },
  executionDest: pureCircuits.ethereumCaip2Id(),
  outputDeserializationSchema: bytes(34, 0x07),
  respondSerializationSchema: bytes(34, 0x08),
};

// The ledger files a record under its computed id, and the reader's lookup
// recomputes and drops mismatches, so the fixture id must be the real one.
const REQUEST_ID = calculateRequestId(REQUEST);
const REQUEST_ID_HEX = requestIdHex(REQUEST_ID);

// The "MPC" of these tests: a plain secp256k1 key standing in for the user's
// derived signer, plus a second key playing the imposter.
const MPC_KEY = new SigningKey(`0x${"11".repeat(32)}`);
const MPC_ADDRESS = computeAddress(MPC_KEY.publicKey);
const IMPOSTER_KEY = new SigningKey(`0x${"22".repeat(32)}`);
const IMPOSTER_ADDRESS = computeAddress(IMPOSTER_KEY.publicKey);

/** Sign `REQUEST`'s rebuilt tx hash with `key`, packed as a response record. */
const signResponse = (key: SigningKey): SignatureRespondedEvent => {
  const signature = key.sign(signBidirectionalEventToUnsignedEvmTransaction(REQUEST).unsignedHash);
  return {
    requestId: REQUEST_ID,
    signature: ecdsaSignatureToMpcSignature({
      r: BigInt(signature.r),
      s: BigInt(signature.s),
      recoveryId: signature.yParity,
    }),
  };
};

const GENUINE_RESPONSE = signResponse(MPC_KEY);
const IMPOSTER_RESPONSE = signResponse(IMPOSTER_KEY);
// A recovery id byte of 5 cannot decode into a signature at all.
const UNDECODABLE_RESPONSE: SignatureRespondedEvent = {
  ...GENUINE_RESPONSE,
  signature: { ...GENUINE_RESPONSE.signature, recoveryId: 5n },
};

// ---- Synthetic requester ledger state (signet layout convention) ----

/** Requester state: request index (field 0) holding REQUEST, nonce (field 1). */
const requesterState = (): StateValue => {
  const map = new StateMap().insert(
    {
      value: requestIdType.toValue(REQUEST_ID),
      alignment: requestIdType.alignment(),
    },
    StateValue.newCell({
      value: REQUEST_DESCRIPTOR.toValue(REQUEST),
      alignment: REQUEST_DESCRIPTOR.alignment(),
    }),
  );
  return StateValue.newArray()
    .arrayPush(StateValue.newMap(map))
    .arrayPush(StateValue.newCell({ value: u64.toValue(1n), alignment: u64.alignment() }));
};

/** The requester state as the indexer serves it: a serialized ledger-9 contract state. */
const requesterRead = (): { contractState: SerializedContractState } => {
  const contractState = new ContractState();
  contractState.data = new ChargedState(requesterState());
  return { contractState: SerializedContractState.fromBytes("v9", contractState.serialize()) };
};

// A respond-bidirectional record for the response tests: a synthetic
// signature and digest (the reader decodes, verification is the CLIENT's job).
const RESPOND_BIDIRECTIONAL: RespondBidirectionalEvent = {
  requestId: REQUEST_ID,
  blockHeight: 500n,
  outputKind: OutputKind.executed,
  serializedOutputLength: 1n,
  outputHash: bytes(32, 0x5b),
  digest: bytes(32, 0x5f),
  signature: {
    bigR: { x: bytes(32, 0x5c), y: bytes(32, 0x5d) },
    s: bytes(32, 0x5e),
    recoveryId: 1n,
  },
};

// The MPC response key of the requesting contract, and a genuinely signed
// attestation of ATTESTED_OUTPUT under it: what the verified getter must
// pick out of the event log (RESPOND_BIDIRECTIONAL above is the garbage post
// it must reject).
const MPC_RESPONSE_SECRET = bytes(32, 0x11);
const MPC_RESPONSE_KEY = secp256k1PublicKeyOf(MPC_RESPONSE_SECRET);
const ATTESTED_OUTPUT = Uint8Array.from([1]);
const ATTESTED_BLOCK_HEIGHT = 7_654_321n;
const ATTESTED_RESPOND_BIDIRECTIONAL = attestRespondBidirectional(
  {
    requestId: REQUEST_ID,
    blockHeight: ATTESTED_BLOCK_HEIGHT,
    outputKind: OutputKind.executed,
    serializedOutput: ATTESTED_OUTPUT,
  },
  MPC_RESPONSE_SECRET,
);

// ---- Harness ----

/**
 * Build a reader over the synthetic requester state and the given emitted
 * events, counting state-source queries so the request-record caching is
 * observable. Signature responses and respond-bidirectional posts land in
 * ONE event log (as on chain), each under its own event name. `posts` and
 * `respondBidirectionalPosts` are declared under REQUEST_ID; `foreignPosts`
 * are declared under FOREIGN_REQUEST_ID, so the reader's id scoping must
 * drop them.
 */
const makeReader = (
  posts: SignatureRespondedEvent[],
  respondBidirectionalPosts: RespondBidirectionalEvent[] = [],
  foreignPosts: {
    signatureResponses?: SignatureRespondedEvent[];
    respondBidirectional?: RespondBidirectionalEvent[];
  } = {},
) => {
  const queries = { requester: 0, events: 0 };
  const publicDataProvider: SignetPublicStateSource = {
    queryContractState: (contractAddress) => {
      expect(contractAddress).toBe(REQUESTER_ADDRESS);
      queries.requester += 1;
      return Promise.resolve(requesterRead());
    },
  };
  const events: SignetMiscEvent[] = [
    ...posts.map((post) => signatureRespondedEventOf(REQUEST_ID, post)),
    ...(foreignPosts.signatureResponses ?? []).map((post) =>
      signatureRespondedEventOf(FOREIGN_REQUEST_ID, post),
    ),
    ...respondBidirectionalPosts.map((post) => respondBidirectionalEventOf(REQUEST_ID, post)),
    ...(foreignPosts.respondBidirectional ?? []).map((post) =>
      respondBidirectionalEventOf(FOREIGN_REQUEST_ID, post),
    ),
  ];
  const reader = new SignetRequestResponseReader({
    requesterContractAddress: REQUESTER_ADDRESS,
    requesterRequestsPath: [0],
    responderContractAddress: RESPONDER_CONTRACT_ADDRESS,
    publicDataProvider,
    eventSource: {
      streamSignetEvents: (contractAddress) => {
        expect(contractAddress).toBe(RESPONDER_CONTRACT_ADDRESS);
        queries.events += 1;
        return streamOf(indexedEventsOf(events));
      },
    },
  });
  return { reader, queries };
};

// ---- Tests ----

describe("getSignatureRequest", () => {
  it("returns the stored request record", async () => {
    const { reader } = makeReader([]);
    expect(await reader.getSignatureRequest(REQUEST_ID_HEX)).toEqual(REQUEST);
  });

  it("throws for a request id not on the ledger", async () => {
    const { reader } = makeReader([]);
    await expect(reader.getSignatureRequest(UNKNOWN_ID_HEX)).rejects.toThrow(
      /not on the requester contract's ledger/,
    );
  });

  it("caches the record: repeated fetches query the requester once", async () => {
    const { reader, queries } = makeReader([GENUINE_RESPONSE]);
    await reader.getSignatureRequest(REQUEST_ID_HEX);
    await reader.getSignatureRequest(REQUEST_ID_HEX);
    await reader.getVerifiedSignatureRespondedEvent(REQUEST_ID_HEX, MPC_ADDRESS);
    expect(queries.requester).toBe(1);
  });

  it("throws for a record whose sender is not the requester contract", async () => {
    // The state holds REQUEST under its real id, but is served for an address
    // REQUEST's sender does not name.
    const reader = new SignetRequestResponseReader({
      requesterContractAddress: "11".repeat(32),
      requesterRequestsPath: [0],
      responderContractAddress: RESPONDER_CONTRACT_ADDRESS,
      publicDataProvider: { queryContractState: () => Promise.resolve(requesterRead()) },
      eventSource: { streamSignetEvents: () => streamOf([]) },
    });
    await expect(reader.getSignatureRequest(REQUEST_ID_HEX)).rejects.toThrow(
      /not on the requester contract's ledger/,
    );
  });

  it("throws when the requester contract has no state", async () => {
    const reader = new SignetRequestResponseReader({
      requesterContractAddress: REQUESTER_ADDRESS,
      requesterRequestsPath: [0],
      responderContractAddress: RESPONDER_CONTRACT_ADDRESS,
      publicDataProvider: { queryContractState: () => Promise.resolve(null) },
      eventSource: { streamSignetEvents: () => streamOf([]) },
    });
    await expect(reader.getSignatureRequest(REQUEST_ID_HEX)).rejects.toThrow(/is it deployed/);
  });

  it("names the requester when its state does not decode", async () => {
    const serialized = requesterRead().contractState.serialize();
    const truncated = SerializedContractState.fromBytes(
      "v9",
      serialized.subarray(0, serialized.length - 8),
    );
    const reader = new SignetRequestResponseReader({
      requesterContractAddress: REQUESTER_ADDRESS,
      requesterRequestsPath: [0],
      responderContractAddress: RESPONDER_CONTRACT_ADDRESS,
      publicDataProvider: {
        queryContractState: () => Promise.resolve({ contractState: truncated }),
      },
      eventSource: { streamSignetEvents: () => streamOf([]) },
    });
    await expect(reader.getSignatureRequest(REQUEST_ID_HEX)).rejects.toThrow(
      `the "v9" state of requester contract '${REQUESTER_ADDRESS}' does not decode as a ledger-9 contract state`,
    );
  });
});

describe("getSignatureRespondedEvents", () => {
  it("returns the request's posts in emission order", async () => {
    const { reader } = makeReader([UNDECODABLE_RESPONSE, GENUINE_RESPONSE]);
    expect(await reader.getSignatureRespondedEvents(REQUEST_ID_HEX)).toEqual([
      UNDECODABLE_RESPONSE,
      GENUINE_RESPONSE,
    ]);
  });

  it("returns an empty array when nothing is posted", async () => {
    const { reader } = makeReader([]);
    expect(await reader.getSignatureRespondedEvents(REQUEST_ID_HEX)).toEqual([]);
  });

  it("excludes posts declared under another request id", async () => {
    const { reader } = makeReader([GENUINE_RESPONSE], [], {
      signatureResponses: [IMPOSTER_RESPONSE],
    });
    expect(await reader.getSignatureRespondedEvents(REQUEST_ID_HEX)).toEqual([GENUINE_RESPONSE]);
  });

  it("ignores events under other signet names", async () => {
    const { reader } = makeReader([GENUINE_RESPONSE], [RESPOND_BIDIRECTIONAL]);
    expect(await reader.getSignatureRespondedEvents(REQUEST_ID_HEX)).toEqual([GENUINE_RESPONSE]);
  });

  it("is not failed by an undecodable notification anyone can emit into the log", async () => {
    // Version 2 is a layout the notification decoder refuses, so decoding this event throws.
    const undecodableNotification = notificationEventOf(REQUEST_ID, {
      version: 2n,
      payload: new Uint8Array(128),
    });
    const reader = new SignetRequestResponseReader({
      requesterContractAddress: REQUESTER_ADDRESS,
      requesterRequestsPath: [0],
      responderContractAddress: RESPONDER_CONTRACT_ADDRESS,
      publicDataProvider: {
        queryContractState: () => Promise.resolve(requesterRead()),
      },
      eventSource: {
        streamSignetEvents: () =>
          streamOf(
            indexedEventsOf([
              undecodableNotification,
              signatureRespondedEventOf(REQUEST_ID, GENUINE_RESPONSE),
            ]),
          ),
      },
    });
    expect(await reader.getSignatureRespondedEvents(REQUEST_ID_HEX)).toEqual([GENUINE_RESPONSE]);
  });

  it("bounds the event scan by responderEventsFromBlock", async () => {
    const seen: unknown[] = [];
    const reader = new SignetRequestResponseReader({
      requesterContractAddress: REQUESTER_ADDRESS,
      requesterRequestsPath: [0],
      responderContractAddress: RESPONDER_CONTRACT_ADDRESS,
      publicDataProvider: {
        queryContractState: () => Promise.resolve(requesterRead()),
      },
      eventSource: {
        streamSignetEvents: (_contractAddress, options) => {
          seen.push(options);
          return streamOf(
            indexedEventsOf([signatureRespondedEventOf(REQUEST_ID, GENUINE_RESPONSE)]),
          );
        },
      },
      responderEventsFromBlock: 382000,
    });
    expect(await reader.getSignatureRespondedEvents(REQUEST_ID_HEX)).toEqual([GENUINE_RESPONSE]);
    expect(seen).toStrictEqual([{ fromBlock: 382000 }]);
  });
});

/** One row of the verdict table: emitted responses → expected result. */
interface VerdictCase {
  /** Test name, completing the sentence "resolves <name>". */
  name: string;
  /** The posts in the event log, in emission order. */
  posts: SignatureRespondedEvent[];
  /** The signer verification demands. */
  expectedSigner: string;
  /** Index of the post expected as `verified`; absent = none valid. */
  verifiedPost?: number;
  /** Per-post rejection-reason pattern; `undefined` = the post is valid. */
  rejectedReasons: (RegExp | undefined)[];
}

const VERDICT_CASES: VerdictCase[] = [
  {
    name: "a single genuine post",
    posts: [GENUINE_RESPONSE],
    expectedSigner: MPC_ADDRESS,
    verifiedPost: 0,
    rejectedReasons: [undefined],
  },
  {
    name: "a genuine post behind noise: first VALID wins, noise gets reasons",
    posts: [UNDECODABLE_RESPONSE, IMPOSTER_RESPONSE, GENUINE_RESPONSE],
    expectedSigner: MPC_ADDRESS,
    verifiedPost: 2,
    rejectedReasons: [
      /not a decodable signature/,
      new RegExp(`signed by ${IMPOSTER_ADDRESS}, expected ${MPC_ADDRESS}`),
      undefined,
    ],
  },
  {
    name: "a genuine post with a lowercased expected signer",
    posts: [GENUINE_RESPONSE],
    expectedSigner: MPC_ADDRESS.toLowerCase(),
    verifiedPost: 0,
    rejectedReasons: [undefined],
  },
  {
    name: "a genuine post with a mixed-case expected signer whose checksum is wrong",
    posts: [GENUINE_RESPONSE],
    expectedSigner: `0x${MPC_ADDRESS.slice(2).replace(/[a-fA-F]/g, (char) =>
      char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase(),
    )}`,
    verifiedPost: 0,
    rejectedReasons: [undefined],
  },
  {
    name: "only an imposter post: nothing verifies",
    posts: [IMPOSTER_RESPONSE],
    expectedSigner: MPC_ADDRESS,
    rejectedReasons: [/signed by 0x.*expected 0x/],
  },
  {
    name: "no posts at all",
    posts: [],
    expectedSigner: MPC_ADDRESS,
    rejectedReasons: [],
  },
];

describe("getVerifiedSignatureRespondedEvent", () => {
  it("never considers a genuine post declared under another request id", async () => {
    // The signature itself would verify: only the declared id keeps it out,
    // pinning that routing happens before verification.
    const { reader } = makeReader([], [], {
      signatureResponses: [GENUINE_RESPONSE],
    });
    expect(
      await reader.getVerifiedSignatureRespondedEvent(REQUEST_ID_HEX, MPC_ADDRESS),
    ).toBeUndefined();
    expect(recoverSignatureAddress).not.toHaveBeenCalled();
  });

  it.each(VERDICT_CASES)("resolves $name", async ({ posts, expectedSigner, verifiedPost }) => {
    const { reader } = makeReader(posts);
    expect(await reader.getVerifiedSignatureRespondedEvent(REQUEST_ID_HEX, expectedSigner)).toEqual(
      verifiedPost === undefined ? undefined : posts[verifiedPost],
    );
  });

  it("stops verifying at the first valid post", async () => {
    const { reader } = makeReader([GENUINE_RESPONSE, IMPOSTER_RESPONSE, UNDECODABLE_RESPONSE]);
    expect(await reader.getVerifiedSignatureRespondedEvent(REQUEST_ID_HEX, MPC_ADDRESS)).toEqual(
      GENUINE_RESPONSE,
    );
    expect(recoverSignatureAddress).toHaveBeenCalledTimes(1);
  });

  it("returns a valid response already read without touching the event source", async () => {
    const { reader, queries } = makeReader([IMPOSTER_RESPONSE, GENUINE_RESPONSE]);
    await reader.getVerifiedSignatureRespondedEvent(REQUEST_ID_HEX, MPC_ADDRESS);
    expect(await reader.getVerifiedSignatureRespondedEvent(REQUEST_ID_HEX, MPC_ADDRESS)).toEqual(
      GENUINE_RESPONSE,
    );
    expect(queries.events).toBe(1);
    expect(recoverSignatureAddress).toHaveBeenCalledTimes(2);
  });
});

describe("getSignatureResponseVerdicts", () => {
  it("judges a repeated post once, as one candidate", async () => {
    const { reader } = makeReader([IMPOSTER_RESPONSE, IMPOSTER_RESPONSE, GENUINE_RESPONSE]);
    const { verified, verdicts } = await reader.getSignatureResponseVerdicts(
      REQUEST_ID_HEX,
      MPC_ADDRESS,
    );
    expect(verified).toEqual(GENUINE_RESPONSE);
    expect(verdicts.map((verdict) => verdict.response)).toEqual([
      IMPOSTER_RESPONSE,
      GENUINE_RESPONSE,
    ]);
    expect(recoverSignatureAddress).toHaveBeenCalledTimes(2);
  });

  it.each(VERDICT_CASES)(
    "resolves $name",
    async ({ posts, expectedSigner, verifiedPost, rejectedReasons }) => {
      const { reader } = makeReader(posts);
      const { verified, verdicts } = await reader.getSignatureResponseVerdicts(
        REQUEST_ID_HEX,
        expectedSigner,
      );

      expect(verified).toEqual(verifiedPost === undefined ? undefined : posts[verifiedPost]);

      expect(verdicts).toHaveLength(rejectedReasons.length);
      verdicts.forEach((verdict, index) => {
        expect(verdict.index).toBe(BigInt(index));
        expect(verdict.response).toEqual(posts[index]);
        const expectedReason = rejectedReasons[index];
        // An accepted verdict carries no reason and names the MPC signer; a
        // rejected one carries the reason. Compared as one object so the
        // assertion stays unconditional.
        expect({
          rejected: verdict.rejectedReason === undefined ? undefined : true,
          signer: verdict.rejectedReason === undefined ? verdict.signer : undefined,
          reasonMatches:
            expectedReason === undefined
              ? undefined
              : expectedReason.test(verdict.rejectedReason ?? ""),
        }).toEqual({
          rejected: expectedReason === undefined ? undefined : true,
          signer: expectedReason === undefined ? MPC_ADDRESS : undefined,
          reasonMatches: expectedReason === undefined ? undefined : true,
        });
      });
    },
  );
});

describe("polling the same request again", () => {
  // The responder's event log, growing between polls: the imposter's post
  // sits in block 10, and the MPC's lands in block 12 after the first poll.
  const IMPOSTER_EVENT = indexedEventsOf(
    [signatureRespondedEventOf(REQUEST_ID, IMPOSTER_RESPONSE)],
    10,
  );
  const BOTH_EVENTS = indexedEventsOf(
    [
      signatureRespondedEventOf(REQUEST_ID, IMPOSTER_RESPONSE),
      respondBidirectionalEventOf(REQUEST_ID, RESPOND_BIDIRECTIONAL),
      signatureRespondedEventOf(REQUEST_ID, GENUINE_RESPONSE),
    ],
    10,
  );

  it("resumes each scan at the block of the last event read and verifies only new posts", async () => {
    let log = IMPOSTER_EVENT;
    const scans: unknown[] = [];
    const reader = new SignetRequestResponseReader({
      requesterContractAddress: REQUESTER_ADDRESS,
      requesterRequestsPath: [0],
      responderContractAddress: RESPONDER_CONTRACT_ADDRESS,
      publicDataProvider: { queryContractState: () => Promise.resolve(requesterRead()) },
      eventSource: {
        streamSignetEvents: (_contractAddress, options) => {
          scans.push(options);
          const fromBlock = options?.fromBlock ?? 0;
          return streamOf(log.filter((event) => event.blockHeight >= fromBlock));
        },
      },
      responderEventsFromBlock: 5,
    });

    expect(
      await reader.getVerifiedSignatureRespondedEvent(REQUEST_ID_HEX, MPC_ADDRESS),
    ).toBeUndefined();
    expect(
      await reader.getVerifiedSignatureRespondedEvent(REQUEST_ID_HEX, MPC_ADDRESS),
    ).toBeUndefined();
    // The imposter's post is re-read by the second scan and judged by the first alone.
    expect(recoverSignatureAddress).toHaveBeenCalledTimes(1);

    log = BOTH_EVENTS;
    expect(await reader.getVerifiedSignatureRespondedEvent(REQUEST_ID_HEX, MPC_ADDRESS)).toEqual(
      GENUINE_RESPONSE,
    );
    expect(recoverSignatureAddress).toHaveBeenCalledTimes(2);
    expect(scans).toStrictEqual([{ fromBlock: 5 }, { fromBlock: 10 }, { fromBlock: 10 }]);

    // Both kinds were kept by the scans above, and this one resumes past them.
    expect(await reader.getRespondBidirectionalEvents(REQUEST_ID_HEX)).toEqual([
      RESPOND_BIDIRECTIONAL,
    ]);
    expect(scans.at(-1)).toStrictEqual({ fromBlock: 12 });
  });

  it("scans the whole history first when no lower bound is configured", async () => {
    const scans: unknown[] = [];
    const reader = new SignetRequestResponseReader({
      requesterContractAddress: REQUESTER_ADDRESS,
      requesterRequestsPath: [0],
      responderContractAddress: RESPONDER_CONTRACT_ADDRESS,
      publicDataProvider: { queryContractState: () => Promise.resolve(requesterRead()) },
      eventSource: {
        streamSignetEvents: (_contractAddress, options) => {
          scans.push(options);
          return streamOf(IMPOSTER_EVENT);
        },
      },
    });
    await reader.getSignatureRespondedEvents(REQUEST_ID_HEX);
    await reader.getSignatureRespondedEvents(REQUEST_ID_HEX);
    expect(scans).toStrictEqual([undefined, { fromBlock: 10 }]);
  });

  it("returns an attested post already read without touching the event source", async () => {
    const { reader, queries } = makeReader(
      [],
      [RESPOND_BIDIRECTIONAL, ATTESTED_RESPOND_BIDIRECTIONAL],
    );
    await reader.getVerifiedRespondBidirectionalEvent(
      REQUEST_ID_HEX,
      ATTESTED_OUTPUT,
      MPC_RESPONSE_KEY,
    );
    expect(
      await reader.getVerifiedRespondBidirectionalEvent(
        REQUEST_ID_HEX,
        ATTESTED_OUTPUT,
        MPC_RESPONSE_KEY,
      ),
    ).toEqual(ATTESTED_RESPOND_BIDIRECTIONAL);
    expect(queries.events).toBe(1);
  });
});

describe("verification over decoded events already in hand", () => {
  // The whole history a consumer streamed and decoded once: another request's
  // genuine response sits in front of this request's posts.
  const IN_HAND: DecodedSignetEvent[] = [
    signatureRespondedEventOf(FOREIGN_REQUEST_ID, GENUINE_RESPONSE),
    signatureRespondedEventOf(REQUEST_ID, IMPOSTER_RESPONSE),
    signatureRespondedEventOf(REQUEST_ID, GENUINE_RESPONSE),
    respondBidirectionalEventOf(REQUEST_ID, RESPOND_BIDIRECTIONAL),
    respondBidirectionalEventOf(REQUEST_ID, ATTESTED_RESPOND_BIDIRECTIONAL),
  ].flatMap((event) => decodeSignetEvent(event) ?? []);

  it("verifies signature responses without streaming the event history", async () => {
    const { reader, queries } = makeReader([]);
    const result = await reader.verifySignatureRespondedEvents(
      REQUEST_ID_HEX,
      MPC_ADDRESS,
      IN_HAND,
    );
    expect(result.verified).toEqual(GENUINE_RESPONSE);
    expect(result.verdicts.map((verdict) => verdict.rejectedReason === undefined)).toEqual([
      false,
      true,
    ]);
    expect(queries).toEqual({ requester: 1, events: 0 });
  });

  it("finds the attesting respond-bidirectional post past the garbage in front of it", () => {
    expect(
      findVerifiedRespondBidirectionalEvent(
        REQUEST_ID_HEX,
        ATTESTED_OUTPUT,
        MPC_RESPONSE_KEY,
        IN_HAND,
      ),
    ).toEqual(ATTESTED_RESPOND_BIDIRECTIONAL);
  });

  it("finds no attestation under a request id none of the events declare", () => {
    expect(
      findVerifiedRespondBidirectionalEvent(
        requestIdHex(FOREIGN_REQUEST_ID),
        ATTESTED_OUTPUT,
        MPC_RESPONSE_KEY,
        IN_HAND,
      ),
    ).toBeUndefined();
  });
});

describe("getUnsignedEvmTransaction", () => {
  it("rebuilds the request's unsigned transaction", async () => {
    const { reader, queries } = makeReader([]);
    const tx = await reader.getUnsignedEvmTransaction(REQUEST_ID_HEX);

    expect(tx.isSigned()).toBe(false);
    expect(tx.unsignedHash).toBe(
      signBidirectionalEventToUnsignedEvmTransaction(REQUEST).unsignedHash,
    );
    // Unsigned needs only the request record: it never touches the event log.
    expect(queries.events).toBe(0);
  });

  it("throws for a request id not on the ledger", async () => {
    const { reader } = makeReader([]);
    await expect(reader.getUnsignedEvmTransaction(UNKNOWN_ID_HEX)).rejects.toThrow(
      /not on the requester contract's ledger/,
    );
  });
});

describe("getSignedEvmTransaction", () => {
  it("attaches the first verified response, ready to broadcast", async () => {
    const { reader } = makeReader([IMPOSTER_RESPONSE, GENUINE_RESPONSE]);
    const tx = await reader.getSignedEvmTransaction(REQUEST_ID_HEX, MPC_ADDRESS);

    expect(tx?.isSigned()).toBe(true);
    expect(tx?.from).toBe(MPC_ADDRESS);
    // Identical to assembling it directly from the request and genuine post.
    expect(tx?.serialized).toBe(
      signBidirectionalEventToSignedEvmTransaction(REQUEST, GENUINE_RESPONSE).serialized,
    );
  });

  it("returns undefined when no posted response verifies", async () => {
    const { reader } = makeReader([IMPOSTER_RESPONSE, UNDECODABLE_RESPONSE]);
    expect(await reader.getSignedEvmTransaction(REQUEST_ID_HEX, MPC_ADDRESS)).toBeUndefined();
  });

  it("returns undefined when nothing is posted yet", async () => {
    const { reader } = makeReader([]);
    expect(await reader.getSignedEvmTransaction(REQUEST_ID_HEX, MPC_ADDRESS)).toBeUndefined();
  });
});

describe("getRespondBidirectionalEvents", () => {
  it("returns the request's posts in emission order", async () => {
    const { reader } = makeReader([], [RESPOND_BIDIRECTIONAL, ATTESTED_RESPOND_BIDIRECTIONAL]);
    expect(await reader.getRespondBidirectionalEvents(REQUEST_ID_HEX)).toEqual([
      RESPOND_BIDIRECTIONAL,
      ATTESTED_RESPOND_BIDIRECTIONAL,
    ]);
  });

  it("returns an empty array when nothing is posted yet", async () => {
    const { reader } = makeReader([]);
    expect(await reader.getRespondBidirectionalEvents(REQUEST_ID_HEX)).toEqual([]);
  });

  it("excludes posts declared under another request id", async () => {
    const { reader } = makeReader([], [RESPOND_BIDIRECTIONAL], {
      respondBidirectional: [ATTESTED_RESPOND_BIDIRECTIONAL],
    });
    expect(await reader.getRespondBidirectionalEvents(REQUEST_ID_HEX)).toEqual([
      RESPOND_BIDIRECTIONAL,
    ]);
  });

  it("ignores events under other signet names", async () => {
    const { reader } = makeReader([GENUINE_RESPONSE], [RESPOND_BIDIRECTIONAL]);
    expect(await reader.getRespondBidirectionalEvents(REQUEST_ID_HEX)).toEqual([
      RESPOND_BIDIRECTIONAL,
    ]);
  });

  // Byte 40 of a respond-bidirectional payload is the output kind, and 3
  // names no OutputKind variant, so decoding this post throws.
  const unknownOutputKindPost = (requestId: Uint8Array): SignetMiscEvent => {
    const event = respondBidirectionalEventOf(requestId, RESPOND_BIDIRECTIONAL);
    event.payload[40] = 3;
    return event;
  };

  it.each([
    { declaredUnder: "another request id", undecodable: unknownOutputKindPost(FOREIGN_REQUEST_ID) },
    { declaredUnder: "its own request id", undecodable: unknownOutputKindPost(REQUEST_ID) },
  ])("skips an undecodable post declared under $declaredUnder", async ({ undecodable }) => {
    const reader = new SignetRequestResponseReader({
      requesterContractAddress: REQUESTER_ADDRESS,
      requesterRequestsPath: [0],
      responderContractAddress: RESPONDER_CONTRACT_ADDRESS,
      publicDataProvider: {
        queryContractState: () => Promise.resolve(requesterRead()),
      },
      eventSource: {
        streamSignetEvents: () =>
          streamOf(
            indexedEventsOf([
              undecodable,
              respondBidirectionalEventOf(REQUEST_ID, RESPOND_BIDIRECTIONAL),
            ]),
          ),
      },
    });
    expect(await reader.getRespondBidirectionalEvents(REQUEST_ID_HEX)).toEqual([
      RESPOND_BIDIRECTIONAL,
    ]);
  });
});

describe("getVerifiedRespondBidirectionalEvent", () => {
  it("picks the post that attests the output, past the garbage in front of it", async () => {
    const { reader } = makeReader([], [RESPOND_BIDIRECTIONAL, ATTESTED_RESPOND_BIDIRECTIONAL]);
    expect(
      await reader.getVerifiedRespondBidirectionalEvent(
        REQUEST_ID_HEX,
        ATTESTED_OUTPUT,
        MPC_RESPONSE_KEY,
      ),
    ).toEqual(ATTESTED_RESPOND_BIDIRECTIONAL);
  });

  it("returns undefined when the attesting post is declared under another request id", async () => {
    // The signature commits to REQUEST_ID and would verify: only the
    // declared id keeps it out, pinning that routing happens before
    // verification.
    const { reader } = makeReader([], [], {
      respondBidirectional: [ATTESTED_RESPOND_BIDIRECTIONAL],
    });
    expect(
      await reader.getVerifiedRespondBidirectionalEvent(
        REQUEST_ID_HEX,
        ATTESTED_OUTPUT,
        MPC_RESPONSE_KEY,
      ),
    ).toBeUndefined();
  });

  it("returns undefined when the attested output is not the one presented", async () => {
    const { reader } = makeReader([], [ATTESTED_RESPOND_BIDIRECTIONAL]);
    expect(
      await reader.getVerifiedRespondBidirectionalEvent(
        REQUEST_ID_HEX,
        Uint8Array.from([0]),
        MPC_RESPONSE_KEY,
      ),
    ).toBeUndefined();
  });

  it("returns undefined when nothing is posted yet", async () => {
    const { reader } = makeReader([]);
    expect(
      await reader.getVerifiedRespondBidirectionalEvent(
        REQUEST_ID_HEX,
        ATTESTED_OUTPUT,
        MPC_RESPONSE_KEY,
      ),
    ).toBeUndefined();
  });
});

describe("Tron requests", () => {
  const TRON_REQUEST: SignBidirectionalEvent<TronTriggerSmartContractTxParams> = {
    ...REQUEST,
    txParamType: TxParamType.tronTriggerSmartContract,
    txParams: {
      refBlockBytes: Uint8Array.from([0x27, 0x10]),
      refBlockHash: bytes(8, 0x42),
      timestamp: 1_728_000_000_000n,
      expiration: 1_728_000_060_000n,
      feeLimit: 50_000_000n,
      contractAddress: tronAddressFromEvm(bytes(20, 0xaa)),
      callValue: 0n,
      calldata: REQUEST.txParams.calldata,
    },
    executionDest: pureCircuits.tronCaip2Id(),
    outputDeserializationSchema: new Uint8Array(0),
    respondSerializationSchema: new Uint8Array(0),
  };
  const TRON_REQUEST_ID = calculateRequestId(TRON_REQUEST);
  const TRON_REQUEST_ID_HEX = requestIdHex(TRON_REQUEST_ID);
  const MPC_ROOT_PUBLIC_KEY = MPC_KEY.publicKey;
  const MPC_CHILD_KEY = new SigningKey(
    `0x${(
      (BigInt(MPC_KEY.privateKey) +
        deriveBidirectionalEpsilon(
          bytesToHex(TRON_REQUEST.sender.bytes),
          bytesToHex(TRON_REQUEST.path),
        )) %
      SECP256K1_ORDER
    )
      .toString(16)
      .padStart(64, "0")}`,
  );
  const MPC_OWNER = tronAddressFromEvm(computeAddress(MPC_CHILD_KEY.publicKey));
  const MPC_OWNER_BASE58 = tronAddressToBase58(MPC_OWNER);
  const TRON_RAW = buildTronRawTransaction(TRON_REQUEST.txParams, MPC_OWNER);

  const signTronResponse = (key: SigningKey): SignatureRespondedEvent => {
    const signature = key.sign(tronTransactionId(TRON_RAW));
    return {
      requestId: TRON_REQUEST_ID,
      signature: ecdsaSignatureToMpcSignature({
        r: BigInt(signature.r),
        s: BigInt(signature.s),
        recoveryId: signature.yParity,
      }),
    };
  };
  const GENUINE_TRON_RESPONSE = signTronResponse(MPC_CHILD_KEY);
  const IMPOSTER_TRON_RESPONSE = signTronResponse(IMPOSTER_KEY);

  const makeTronReader = (posts: SignatureRespondedEvent[]) => {
    const descriptor = tronSignBidirectionalEventDescriptor(2, 0, 0);
    const map = new StateMap().insert(
      { value: requestIdType.toValue(TRON_REQUEST_ID), alignment: requestIdType.alignment() },
      StateValue.newCell({
        value: descriptor.toValue(TRON_REQUEST),
        alignment: descriptor.alignment(),
      }),
    );
    const contractState = new ContractState();
    contractState.data = new ChargedState(StateValue.newArray().arrayPush(StateValue.newMap(map)));
    return new SignetRequestResponseReader({
      requesterContractAddress: REQUESTER_ADDRESS,
      requesterRequestsPath: [0],
      responderContractAddress: RESPONDER_CONTRACT_ADDRESS,
      publicDataProvider: {
        queryContractState: () =>
          Promise.resolve({
            contractState: SerializedContractState.fromBytes("v9", contractState.serialize()),
          }),
      },
      eventSource: {
        streamSignetEvents: () =>
          streamOf(
            indexedEventsOf(posts.map((post) => signatureRespondedEventOf(TRON_REQUEST_ID, post))),
          ),
      },
    });
  };

  it("fetches the stored Tron record", async () => {
    const reader = makeTronReader([]);
    expect(await reader.getSignatureRequest(TRON_REQUEST_ID_HEX)).toEqual(TRON_REQUEST);
    expect(await reader.getTronTriggerSmartContractSignatureRequest(TRON_REQUEST_ID_HEX)).toEqual(
      TRON_REQUEST,
    );
  });

  it("refuses the record where an evmType2 one is required", async () => {
    const reader = makeTronReader([]);
    await expect(reader.getEvmType2SignatureRequest(TRON_REQUEST_ID_HEX)).rejects.toThrow(
      /is not evmType2 \(txParamType 1\)/,
    );
    await expect(reader.getSignedEvmTransaction(TRON_REQUEST_ID_HEX, MPC_ADDRESS)).rejects.toThrow(
      /is not evmType2/,
    );
  });

  it("refuses an evmType2 record where a Tron one is required", async () => {
    const { reader } = makeReader([]);
    await expect(
      reader.getTronTriggerSmartContractSignatureRequest(REQUEST_ID_HEX),
    ).rejects.toThrow(/is not tronTriggerSmartContract \(txParamType 0\)/);
  });

  it("verifies posts against the owner derived from the record, past an imposter in front", async () => {
    const reader = makeTronReader([IMPOSTER_TRON_RESPONSE, GENUINE_TRON_RESPONSE]);
    expect(
      await reader.getVerifiedTronSignatureRespondedEvent(TRON_REQUEST_ID_HEX, MPC_ROOT_PUBLIC_KEY),
    ).toEqual(GENUINE_TRON_RESPONSE);
    const { verified, verdicts } = await reader.getTronSignatureResponseVerdicts(
      TRON_REQUEST_ID_HEX,
      MPC_ROOT_PUBLIC_KEY,
    );
    expect(verified).toEqual(GENUINE_TRON_RESPONSE);
    expect(
      verdicts.map(({ signer, rejectedReason }) => ({
        signer,
        rejected: rejectedReason !== undefined,
      })),
    ).toEqual([
      {
        signer: tronAddressToBase58(tronAddressFromEvm(IMPOSTER_ADDRESS)),
        rejected: true,
      },
      { signer: MPC_OWNER_BASE58, rejected: false },
    ]);
  });

  it("verifies posts already in hand against the derived owner", async () => {
    const reader = makeTronReader([]);
    const { verified } = await reader.verifyTronSignatureRespondedEvents(
      TRON_REQUEST_ID_HEX,
      MPC_ROOT_PUBLIC_KEY,
      [IMPOSTER_TRON_RESPONSE, GENUINE_TRON_RESPONSE].flatMap(
        (post) => decodeSignetEvent(signatureRespondedEventOf(TRON_REQUEST_ID, post)) ?? [],
      ),
    );
    expect(verified).toEqual(GENUINE_TRON_RESPONSE);
  });

  it("refuses the EVM verifier on a Tron record", async () => {
    const reader = makeTronReader([GENUINE_TRON_RESPONSE]);
    await expect(
      reader.getVerifiedSignatureRespondedEvent(TRON_REQUEST_ID_HEX, MPC_ADDRESS),
    ).rejects.toThrow(/is not evmType2/);
  });

  it("refuses the Tron verifier on an evmType2 record", async () => {
    const { reader } = makeReader([GENUINE_RESPONSE]);
    await expect(
      reader.getVerifiedTronSignatureRespondedEvent(REQUEST_ID_HEX, MPC_ROOT_PUBLIC_KEY),
    ).rejects.toThrow(/is not tronTriggerSmartContract/);
  });

  it("assembles the signed transaction from the first verified post", async () => {
    const reader = makeTronReader([IMPOSTER_TRON_RESPONSE, GENUINE_TRON_RESPONSE]);
    expect(await reader.getSignedTronTransaction(TRON_REQUEST_ID_HEX, MPC_ROOT_PUBLIC_KEY)).toEqual(
      buildSignedTronTransaction(TRON_RAW, GENUINE_TRON_RESPONSE.signature),
    );
  });

  it("returns no signed transaction while no post verifies", async () => {
    const reader = makeTronReader([IMPOSTER_TRON_RESPONSE]);
    expect(
      await reader.getSignedTronTransaction(TRON_REQUEST_ID_HEX, MPC_ROOT_PUBLIC_KEY),
    ).toBeUndefined();
  });
});
