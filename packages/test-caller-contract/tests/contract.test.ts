// Simulator-level unit tests: the contract runs entirely in-process via
// @midnightntwrk/compact-runtime-v1 (no ledger, no network, no proving).
// Requires `yarn compile:signet-signer:zk` first: the cross-contract call
// matches the signet signer's verifier keys.

import {
  type CircuitContext,
  ContractOperation,
  type ContractState,
  createCircuitContext,
  createConstructorContext,
  sampleContractAddress,
} from "@midnightntwrk/compact-runtime-v1";
import {
  asciiPadded,
  bigintToBytes32BE,
  boolAbiWord,
  bytesToHex,
  calculateRequestId,
  decodeSignBidirectionalEventNotificationPayload,
  decodeSignBidirectionalNotification,
  decodeSignetLogEvents,
  isEvmRequest,
  isTronRequest,
  MPCDestination,
  MPCSignatureAlgorithm,
  OutputKind,
  pureCircuits as signetCircuits,
  readSignetRequestsLedgerFromState,
  requestIdBytes,
  type RequestIdHex,
  requestIdHex,
  type RespondBidirectionalEvent,
  respondBidirectionalEventToCircuitInput,
  serializeRespondOutput,
  type SignBidirectionalEvent,
  type SignBidirectionalEventIndex,
  type SignBidirectionalEventLedgerMap,
  SignetEventName,
  signetFieldNodeByPath,
  type SignetMiscEvent,
  toSignBidirectionalEventIndex,
  type TronTriggerSmartContractTxParams,
  TxParamType,
} from "@sig-net/midnight";
import { attestRespondBidirectional, secp256k1PublicKeyOf } from "@sig-net/midnight/testing";
import { describe, expect, it } from "vitest";

import {
  type CallerPrivateState,
  Contract,
  ledger,
  pureCircuits as callerCircuits,
  type TronTxWindow,
  witnesses,
} from "../src/index.ts";
// The signet signer (callee) module: the same one the caller's generated
// code cross-contract-calls. submitSignatureRequest ends in a call to its
// signBidirectional, so the simulator needs its module and deployed state
// (see signetCrossContract) to execute that path.
import * as SignetSigner from "../src/managed/SignetSigner/contract/index.js";
import { createCallerPrivateState } from "../src/witnesses.ts";
import { readVerifierKeys } from "./verifier-keys.ts";

/**
 * The single request id in a freshly-submitted caller's index. The `size`
 * assertion at each call site proves it is there; the index signature and
 * iterator types do not.
 *
 * @param index - The decoded request index.
 * @returns The one stored request id.
 * @throws If the index does not hold at least one entry.
 */
function onlyRequestId(index: SignBidirectionalEventIndex): RequestIdHex {
  const [idHex] = [...index.keys()];
  if (idHex === undefined) {
    throw new Error(`expected one stored request, got ${String(index.size)}`);
  }
  return idHex;
}

/**
 * The single `(id, record)` entry of a freshly-submitted caller's index.
 *
 * @param index - The decoded request index.
 * @returns The one stored entry.
 * @throws If the index does not hold at least one entry.
 */
function onlyRequestEntry(
  index: SignBidirectionalEventIndex,
): readonly [RequestIdHex, SignBidirectionalEvent] {
  const entry = [...index.entries()][0];
  if (entry === undefined) {
    throw new Error(`expected one stored request, got ${String(index.size)}`);
  }
  const [idHex, record] = entry;
  if (!isEvmRequest(record)) {
    throw new Error(`expected an evmType2 request, got txParamType ${String(record.txParamType)}`);
  }
  return [idHex, record];
}

/**
 * Narrow an indexed read into a decoded-event array.
 *
 * @param events - The decoded signet events.
 * @param index - Position to read.
 * @returns The event at that position.
 * @throws If no event sits at that index.
 */
function eventAt(events: readonly SignetMiscEvent[], index = 0): SignetMiscEvent {
  const event = events[index];
  if (event === undefined) {
    throw new Error(
      `expected a signet event at index ${String(index)}, got ${String(events.length)} events`,
    );
  }
  return event;
}

// ---- Fixtures ----

// THIS contract's ledger layout (declaration order in test-caller-contract.compact):
// requestLog List at field 0, request map at field 3.
// The map position must match the depth-1 path [3] the
// contract passes in submitSignatureRequest's notification.
const REQUEST_LOG_FIELD = 0;
const REQUESTS_INDEX_FIELD = 3;

// Dummy coin public key (32-byte hex). Required by the API, unused here.
const CPK = "0".repeat(64);

const bytes = (length: number, fill: number) => new Uint8Array(length).fill(fill);

// The "MPC" of these tests: its response key (secp256k1, derived per client
// contract from the contract address + the fixed path "midnight response
// key") is pinned by the one-shot initialise circuit right after deploy,
// exactly as a real deployment pins the off-chain-derived key (the key
// depends on the contract's own address, so it cannot be a constructor arg).
const MPC_RESPONSE_SECRET = bytes(32, 0x42);
const MPC_RESPONSE_KEY = secp256k1PublicKeyOf(MPC_RESPONSE_SECRET);

// The deployer's identity secret: its commitment is sealed by the
// constructor and gates initialise (answered by the deployerSecretKey
// witness from private state).
const DEPLOYER_SECRET = bytes(32, 0xd0);

// The signet signer (callee) the caller seals + cross-contract-calls. A
// valid sample contract address so the runtime's address checks pass.
const SIGNET_ADDRESS = sampleContractAddress();
const SIGNET_SIGNER_REF = {
  bytes: Uint8Array.from(Buffer.from(SIGNET_ADDRESS, "hex")),
};
const BLOCK_HASH = "0".repeat(64);

const SIGNET_VERIFIER_KEYS = readVerifierKeys(
  SignetSigner.circuitSignatures,
  new URL("../src/managed/SignetSigner/keys/", import.meta.url),
  "yarn compile:signet-signer:zk",
);

/**
 * The signet signer's deployed state as a cross-contract callee: its
 * initial state carrying the real verifier keys, which the runtime matches
 * against the callee module's `expectedVk`.
 *
 * @returns The signet signer's state with every operation's verifier key set.
 */
async function deployedSignetState(): Promise<ContractState> {
  const signet = new SignetSigner.Contract({});
  const { currentContractState } = await signet.initialState(
    createConstructorContext(undefined, CPK),
  );
  for (const [circuitId, verifierKey] of SIGNET_VERIFIER_KEYS) {
    const operation = new ContractOperation();
    operation.verifierKey = verifierKey;
    currentContractState.setOperation(circuitId, operation);
  }
  return currentContractState;
}

/**
 * How the simulator reaches the signet signer from submitSignatureRequest
 * in-process (no node/indexer). Every address resolves to the signet
 * contract: the caller only calls the single sealed signet signer.
 */
const signetCrossContract = {
  stateProvider: { getContractState: deployedSignetState },
  moduleProvider: { resolve: () => () => Promise.resolve(SignetSigner) },
};

// The simulated caller's own contract address: kernel.self() inside the
// circuits, and therefore the request's sender field.
const CALLER_ADDRESS = sampleContractAddress();
const CALLER_ADDRESS_BYTES = Uint8Array.from(Buffer.from(CALLER_ADDRESS, "hex"));

// The contract-fixed request constants (mirrors of the in-circuit literals in
// test-caller-contract.compact: the round-trip test below is the lockstep check).
const EXPECTED_TO = asciiPadded("signet-caller-e2e-to", 20);
const EXPECTED_SELECTOR = new Uint8Array([0xca, 0x11, 0xab, 0x1e]);
const EXPECTED_WORD = asciiPadded("signet-caller:fixed-word", 32);
const EXPECTED_CAIP2 = signetCircuits.ethereumCaip2Id();
const EXPECTED_PATH = asciiPadded("caller-path", 32);
// A schema field's width is the map's declared width, which the MPC's raw
// reader takes from the stored record's alignment: field 3 carries the
// 34-byte bool schema exactly and the empty schema NUL-padded to 34, field 6
// the 69-byte bool+uint256 schema. The respond schema field is reserved:
// constructSignBidirectionalEventV1 pins it to Bytes<0>.
const EXPECTED_RESPOND_SCHEMA = new Uint8Array(0);
const EXPECTED_SCHEMA_BOOL = asciiPadded('[{"name":"success","type":"bool"}]', 34);
const EXPECTED_SCHEMA_EMPTY = asciiPadded("[]", 34);
const EXPECTED_SCHEMA_BOOL_UINT = asciiPadded(
  '[{"name":"success","type":"bool"},{"name":"amount","type":"uint256"}]',
  69,
);

// The caller-supplied circuit args of a valid submit.
const EVM_NONCE = 7n;
const KEY_VERSION = 2n;

// Real-EVM submit fixtures: a target contract address (any 20 bytes at the
// simulator level) and one big-endian ABI word argument (uint256 6).
const EVM_TARGET_TO = bytes(20, 0x77);
const ARG_WORD = (() => {
  const word = new Uint8Array(32);
  word[31] = 6;
  return word;
})();

// The in-circuit selector literals: first 4 bytes of keccak256 of the
// Solidity signatures, pinned here and re-derived from ethers in the e2e.
const SELECTOR_IS_EVEN = new Uint8Array([0x2a, 0x2e, 0x13, 0x20]); // isEven(uint256)
const SELECTOR_CHECK_AND_DOUBLE = new Uint8Array([0xe6, 0xcf, 0x21, 0x87]); // checkAndDouble(uint256)
const SELECTOR_REVERT_IF = new Uint8Array([0xd4, 0x60, 0xc5, 0x1a]); // revertIf(bool)
const SELECTOR_REQUIRE_EVEN = new Uint8Array([0xb7, 0xea, 0x23, 0x1c]); // requireEven(uint256)

// ---- Harness ----

/**
 * Deploy WITHOUT pinning the response key: the pre-initialise state. The
 * constructor seals the DEPLOYER_SECRET's commitment. `witnessSecret` is
 * what the private state answers the deployerSecretKey witness with (pass an
 * imposter's secret to exercise the initialise gate).
 */
const deployUninitialised = async (witnessSecret: Uint8Array = DEPLOYER_SECRET) => {
  const contract = new Contract<CallerPrivateState>(witnesses);
  const { currentContractState, currentPrivateState } = await contract.initialState(
    createConstructorContext<CallerPrivateState>(createCallerPrivateState(witnessSecret), CPK),
    callerCircuits.deployerCommitment(DEPLOYER_SECRET),
    SIGNET_SIGNER_REF,
  );
  const ctx = createCircuitContext({
    circuitId: "submitSignatureRequest",
    contractAddress: CALLER_ADDRESS,
    coinPublicKeyOrZswapState: CPK,
    contractState: currentContractState,
    privateState: currentPrivateState,
    parentBlockHash: BLOCK_HASH,
    crossContract: signetCrossContract,
  });
  return { contract, ctx };
};

/** Deploy + initialise(MPC_RESPONSE_KEY): the ready-to-use contract. */
const deployContract = async () => {
  const { contract, ctx } = await deployUninitialised();
  const next = (await contract.circuits.initialise(ctx, MPC_RESPONSE_KEY)).context;
  return { contract, ctx: next };
};

/**
 * Deploy + submitSignatureRequest(EVM_NONCE, KEY_VERSION): the arrange step
 * of every verifyBoolResponse test. Returns the pending request's id (the single
 * ledger map key) alongside the threaded context.
 */
const requestSubmitted = async () => {
  const { contract, ctx } = await deployContract();
  const next = (await contract.circuits.submitSignatureRequest(ctx, EVM_NONCE, KEY_VERSION))
    .context;
  const index = toSignBidirectionalEventIndex(
    ledger(next.callContext.currentQueryContext.state).signBidirectionalEventMap,
  );
  const idHex = onlyRequestId(index);
  return { contract, ctx: next, requestId: requestIdBytes(idHex) };
};

// ---- Tests ----

describe("initialise", () => {
  it("stores the MPC response key verbatim (uninitialised before, the point after)", async () => {
    const { contract, ctx } = await deployUninitialised();
    expect(ledger(ctx.callContext.currentQueryContext.state).initialised).toBe(0n);

    const next = (await contract.circuits.initialise(ctx, MPC_RESPONSE_KEY)).context;
    const state = ledger(next.callContext.currentQueryContext.state);
    expect(state.initialised).toBe(1n);
    expect(state.mpcResponseKey).toEqual(MPC_RESPONSE_KEY);
  });

  it("is set-once: a second initialise rejects", async () => {
    const { contract, ctx } = await deployContract();
    await expect(contract.circuits.initialise(ctx, IMPOSTER_PUBLIC)).rejects.toThrow(
      /Already initialised/,
    );
  });

  it("is deployer-gated: a witness secret other than the sealed commitment's rejects", async () => {
    const { contract, ctx } = await deployUninitialised(bytes(32, 0xba));
    await expect(contract.circuits.initialise(ctx, MPC_RESPONSE_KEY)).rejects.toThrow(
      /Not the deployer/,
    );
  });

  it("refuses the identity point, the ledger field's default", async () => {
    const { contract, ctx } = await deployUninitialised();
    const identityPoint = ledger(ctx.callContext.currentQueryContext.state).mpcResponseKey;
    await expect(contract.circuits.initialise(ctx, identityPoint)).rejects.toThrow(
      /Response key must not be the identity point/,
    );
  });
});

describe("test-caller-contract ledger shape", () => {
  it("signBidirectionalEventMap parses into the shared signet-midnight types", async () => {
    const { ctx } = await deployContract();

    // The assignment is the real assertion: the generated ledger type must
    // stay structurally identical to the shared library's named types.
    const ledgerMap: SignBidirectionalEventLedgerMap = ledger(
      ctx.callContext.currentQueryContext.state,
    ).signBidirectionalEventMap;

    expect(ledgerMap.isEmpty()).toBe(true);
    expect(toSignBidirectionalEventIndex(ledgerMap).size).toBe(0);
  });

  it("MPC-style: finds the request map in RAW state by path, no ledger()", async () => {
    const { ctx } = await deployContract();

    const rawState = ctx.callContext.currentQueryContext.state;
    // The List at field 0 is array-typed exactly like a chunk, and following
    // the path lands on the map behind it without inspecting node widths.
    expect(signetFieldNodeByPath(rawState, [REQUEST_LOG_FIELD]).type()).toBe("array");
    const node = signetFieldNodeByPath(rawState, [REQUESTS_INDEX_FIELD]);
    expect(node.type()).toBe("map");

    const { requestsIndex } = readSignetRequestsLedgerFromState(rawState, [REQUESTS_INDEX_FIELD]);
    const typedIndex = toSignBidirectionalEventIndex(
      ledger(ctx.callContext.currentQueryContext.state).signBidirectionalEventMap,
    );
    expect(requestsIndex).toEqual(typedIndex);
    expect(requestsIndex.size).toBe(0);
  });
});

describe("submitSignatureRequest round-trip", () => {
  it("stores a fully contract-composed request readable identically via ledger(), the shared parser, and the RAW reader", async () => {
    const { contract, ctx } = await deployContract();

    const { context: next } = await contract.circuits.submitSignatureRequest(
      ctx,
      EVM_NONCE,
      KEY_VERSION,
    );
    const state = next.callContext.currentQueryContext.state;

    // Read 1: generated ledger().
    const typedIndex = toSignBidirectionalEventIndex(ledger(state).signBidirectionalEventMap);
    // Read 2: MPC-style raw read (no compiled contract involved).
    const rawLedger = readSignetRequestsLedgerFromState(state, [REQUESTS_INDEX_FIELD]);

    expect(typedIndex.size).toBe(1);
    expect(rawLedger.requestsIndex).toEqual(typedIndex);

    const [idHex, record] = onlyRequestEntry(typedIndex);

    // The cross-contract call's observable effect: the signet signer
    // emitted the notification event, its payload declaring the stored
    // request's id and naming THIS caller and the field-3 request map
    // (decoded through the shared library's decoders, the same read the
    // MPC's discovery feed performs).
    const notificationEvents = decodeSignetLogEvents(next.events, SIGNET_ADDRESS);
    expect(notificationEvents).toHaveLength(1);
    expect(eventAt(notificationEvents).name).toBe(SignetEventName.SignBidirectionalEvent);
    const notificationPost = decodeSignBidirectionalEventNotificationPayload(
      eventAt(notificationEvents).payload,
    );
    // The declared id IS the stored map key: the MPC looks it up directly.
    expect(requestIdHex(notificationPost.requestId)).toBe(idHex);
    expect(decodeSignBidirectionalNotification(notificationPost.event)).toEqual({
      version: 1,
      callerAddress: bytesToHex(CALLER_ADDRESS_BYTES),
      requestsPath: [3],
    });

    // The contract-composed envelope: the fixed placeholder recipient on the
    // fixed dev chain, no ETH value, the contract-fixed gas envelope, the
    // caller's nonce.
    const { calldata, ...envelope } = record.txParams;
    expect(envelope).toEqual({
      to: EXPECTED_TO,
      chainId: 31337n,
      nonce: EVM_NONCE,
      gasLimit: 100000n,
      maxFeePerGas: 30000000000n,
      maxPriorityFeePerGas: 1000000000n,
      value: 0n,
      accessListEntryCount: 0n,
      accessList: [],
    });

    // The contract-fixed request fields come back exactly as the TS mirrors
    // expect: the LOCKSTEP CHECK for the in-circuit literals (including the
    // escaped JSON schema and the sender = kernel.self()).
    expect(record.sender).toEqual({ bytes: CALLER_ADDRESS_BYTES });
    expect(record.keyVersion).toBe(KEY_VERSION);
    expect(record.path).toEqual(EXPECTED_PATH);
    expect(record.algo).toBe(MPCSignatureAlgorithm.ecdsa);
    expect(record.signatureDest).toBe(MPCDestination.unused);
    expect(record.params).toEqual(new Uint8Array(64));
    expect(record.txParamType).toBe(TxParamType.evmType2);
    expect(record.executionDest).toEqual(EXPECTED_CAIP2);
    expect(record.outputDeserializationSchema).toEqual(EXPECTED_SCHEMA_BOOL);
    expect(record.respondSerializationSchema).toEqual(EXPECTED_RESPOND_SCHEMA);

    // Contract-fixed minimal calldata: placeholder selector + one fixed word.
    expect(calldata.is_some).toBe(true);
    expect(calldata.value.selector).toEqual(EXPECTED_SELECTOR);
    expect(calldata.value.noWords).toBe(1n);
    expect(calldata.value.words).toHaveLength(1);
    expect(calldata.value.words[0]).toEqual(EXPECTED_WORD);

    // The map key IS the record's request id, recomputed off-chain with the
    // library's TS twin of the request-id circuit.
    expect(idHex).toBe(requestIdHex(calculateRequestId(record)));
  });

  it("refuses a second identical submit while the first is outstanding", async () => {
    const { contract, ctx } = await deployContract();
    const afterFirst = (await contract.circuits.submitSignatureRequest(ctx, EVM_NONCE, KEY_VERSION))
      .context;
    await expect(
      contract.circuits.submitSignatureRequest(afterFirst, EVM_NONCE, KEY_VERSION),
    ).rejects.toThrow(/Request already exists/);
  });

  it.each([
    { name: "the legacy key version 0", rejected: 0n },
    { name: "key version 1, at which the MPC serves no bidirectional request", rejected: 1n },
    { name: "key version 3, beyond the latest the MPC supports", rejected: 3n },
    { name: "the widest key version 255", rejected: 255n },
  ])("rejects $name", async ({ rejected }) => {
    const { contract, ctx } = await deployContract();
    await expect(
      contract.circuits.submitSignatureRequest(ctx, EVM_NONCE, rejected),
    ).rejects.toThrow(/keyVersion must be 2/);
  });
});

describe("EVM target submit circuits round-trip", () => {
  // Per-circuit lockstep expectations: the circuit call with its typed
  // argument, the ABI word that argument must land as, the selector and
  // schema literals the contract fixes for each SignetEvmTarget method, and
  // which per-width request map the request lands in.
  const CASES = [
    {
      name: "submitIsEvenRequest",
      submit: (contract: Contract<CallerPrivateState>, ctx: CircuitContext<CallerPrivateState>) =>
        contract.circuits.submitIsEvenRequest(ctx, EVM_NONCE, KEY_VERSION, EVM_TARGET_TO, ARG_WORD),
      expectedWord: ARG_WORD,
      selector: SELECTOR_IS_EVEN,
      schema: EXPECTED_SCHEMA_BOOL,
      map: "signBidirectionalEventMap" as const,
      requestsPath: [3],
    },
    {
      name: "submitCheckAndDoubleRequest",
      submit: (contract: Contract<CallerPrivateState>, ctx: CircuitContext<CallerPrivateState>) =>
        contract.circuits.submitCheckAndDoubleRequest(
          ctx,
          EVM_NONCE,
          KEY_VERSION,
          EVM_TARGET_TO,
          ARG_WORD,
        ),
      expectedWord: ARG_WORD,
      selector: SELECTOR_CHECK_AND_DOUBLE,
      schema: EXPECTED_SCHEMA_BOOL_UINT,
      map: "signBidirectionalEventMap69" as const,
      requestsPath: [6],
    },
    {
      // The Boolean argument is composed into its ABI word in-circuit
      // (boolAbiWord), so the stored word is the TS twin's rendering of true.
      name: "submitRevertIfRequest",
      submit: (contract: Contract<CallerPrivateState>, ctx: CircuitContext<CallerPrivateState>) =>
        contract.circuits.submitRevertIfRequest(ctx, EVM_NONCE, KEY_VERSION, EVM_TARGET_TO, true),
      expectedWord: boolAbiWord(true),
      selector: SELECTOR_REVERT_IF,
      schema: EXPECTED_SCHEMA_BOOL,
      map: "signBidirectionalEventMap" as const,
      requestsPath: [3],
    },
    {
      name: "submitRequireEvenRequest",
      submit: (contract: Contract<CallerPrivateState>, ctx: CircuitContext<CallerPrivateState>) =>
        contract.circuits.submitRequireEvenRequest(
          ctx,
          EVM_NONCE,
          KEY_VERSION,
          EVM_TARGET_TO,
          ARG_WORD,
        ),
      expectedWord: ARG_WORD,
      selector: SELECTOR_REQUIRE_EVEN,
      schema: EXPECTED_SCHEMA_EMPTY,
      map: "signBidirectionalEventMap" as const,
      requestsPath: [3],
    },
  ];

  it.each(CASES)(
    "$name stores the caller-supplied target and word inside the fixed envelope",
    async ({ submit, expectedWord, selector, schema, map, requestsPath }) => {
      const { contract, ctx } = await deployContract();

      const next = (await submit(contract, ctx)).context;
      const state = next.callContext.currentQueryContext.state;

      const typedIndex = toSignBidirectionalEventIndex(ledger(state)[map]);
      expect(typedIndex.size).toBe(1);
      const [idHex, record] = onlyRequestEntry(typedIndex);

      // Caller-supplied fields land verbatim, and the rest is the same fixed
      // envelope as submitSignatureRequest.
      const { calldata, ...envelope } = record.txParams;
      expect(envelope).toEqual({
        to: EVM_TARGET_TO,
        chainId: 31337n,
        nonce: EVM_NONCE,
        gasLimit: 100000n,
        maxFeePerGas: 30000000000n,
        maxPriorityFeePerGas: 1000000000n,
        value: 0n,
        accessListEntryCount: 0n,
        accessList: [],
      });
      expect(record.path).toEqual(EXPECTED_PATH);
      expect(record.executionDest).toEqual(EXPECTED_CAIP2);
      expect(record.outputDeserializationSchema).toEqual(schema);
      expect(record.respondSerializationSchema).toEqual(EXPECTED_RESPOND_SCHEMA);

      expect(calldata.is_some).toBe(true);
      expect(calldata.value.selector).toEqual(selector);
      expect(calldata.value.noWords).toBe(1n);
      expect(calldata.value.words[0]).toEqual(expectedWord);

      // Map key = the request-id TS twin, same as the base circuit.
      expect(idHex).toBe(requestIdHex(calculateRequestId(record)));

      // The notification event declares the stored request's id and names
      // THIS circuit's request map position: the in-circuit path literal the
      // MPC's discovery follows.
      const notificationEvent = eventAt(decodeSignetLogEvents(next.events, SIGNET_ADDRESS));
      const notificationPost = decodeSignBidirectionalEventNotificationPayload(
        notificationEvent.payload,
      );
      expect(requestIdHex(notificationPost.requestId)).toBe(idHex);
      expect(decodeSignBidirectionalNotification(notificationPost.event).requestsPath).toEqual(
        requestsPath,
      );
    },
  );

  it("all five submit circuits share the nonce counter and mint distinct ids", async () => {
    const { contract, ctx } = await deployContract();
    const afterFirst = (await contract.circuits.submitSignatureRequest(ctx, EVM_NONCE, KEY_VERSION))
      .context;
    const afterSecond = (
      await contract.circuits.submitIsEvenRequest(
        afterFirst,
        EVM_NONCE,
        KEY_VERSION,
        EVM_TARGET_TO,
        ARG_WORD,
      )
    ).context;
    const afterThird = (
      await contract.circuits.submitCheckAndDoubleRequest(
        afterSecond,
        EVM_NONCE,
        KEY_VERSION,
        EVM_TARGET_TO,
        ARG_WORD,
      )
    ).context;
    const afterFourth = (
      await contract.circuits.submitRevertIfRequest(
        afterThird,
        EVM_NONCE,
        KEY_VERSION,
        EVM_TARGET_TO,
        true,
      )
    ).context;
    const afterFifth = (
      await contract.circuits.submitRequireEvenRequest(
        afterFourth,
        EVM_NONCE,
        KEY_VERSION,
        EVM_TARGET_TO,
        ARG_WORD,
      )
    ).context;

    const state = afterFifth.callContext.currentQueryContext.state;
    // The bool and empty schemas share field 3, the 69-byte schema lives at field 6.
    expect(toSignBidirectionalEventIndex(ledger(state).signBidirectionalEventMap).size).toBe(4);
    expect(toSignBidirectionalEventIndex(ledger(state).signBidirectionalEventMap69).size).toBe(1);
  });
});

// ---- Response fixtures ----

// An MPC key OTHER than the one the constructor pinned.
const IMPOSTER_SECRET = bytes(32, 0x43);
const IMPOSTER_PUBLIC = secp256k1PublicKeyOf(IMPOSTER_SECRET);

// The attested output of the single-bool output schema: Midnight's
// serialisation of BoolResponse, the two version bytes then the bool, which
// verifyBoolResponse passes unchanged to deserialize. Hand-written so the fixture
// is independent of the SDK's encoder, and the lockstep test below pins the
// SDK to these bytes.
const OUTPUT_SUCCESS = Uint8Array.of(0, 0, 1);
const OUTPUT_FAILURE = Uint8Array.of(0, 0, 0);

/** The target-chain block height every attestation below claims. */
const BLOCK_HEIGHT = 21_000_000n;

/**
 * Sign a REAL respond-bidirectional response for (requestId, BLOCK_HEIGHT,
 * outputKind, output) with `secretKey`: the output hash comes from the TS
 * twin (pinned against the compiled oracle circuits), exactly like the MPC. The
 * wire event (full R point, big-endian bytes) is flipped to
 * verifyRespondBidirectionalEventV1's circuit-input form, which is what a
 * client hands to verifyBoolResponse (the flip lockstep itself is pinned in
 * signet-midnight's ecdsa-attestation tests).
 */
const respond = (
  secretKey: Uint8Array,
  requestId: Uint8Array,
  outputKind: OutputKind,
  serializedOutput: Uint8Array,
): RespondBidirectionalEvent =>
  respondBidirectionalEventToCircuitInput(
    attestRespondBidirectional(
      { requestId, blockHeight: BLOCK_HEIGHT, outputKind, serializedOutput },
      secretKey,
    ),
  );

// ---- Verify-response tests ----

describe("verifyBoolResponse", () => {
  it("rejects while uninitialised (no stored key yet)", async () => {
    const { contract, ctx } = await deployUninitialised();
    const next = (await contract.circuits.submitSignatureRequest(ctx, EVM_NONCE, KEY_VERSION))
      .context;
    const index = toSignBidirectionalEventIndex(
      ledger(next.callContext.currentQueryContext.state).signBidirectionalEventMap,
    );
    const idHex = onlyRequestId(index);
    const requestId = requestIdBytes(idHex);
    const event = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, OUTPUT_SUCCESS);
    await expect(contract.circuits.verifyBoolResponse(next, event, OUTPUT_SUCCESS)).rejects.toThrow(
      /Not initialised/,
    );
  });

  it("a genuine response verifies and consumes the request", async () => {
    const { contract, ctx, requestId } = await requestSubmitted();
    const event = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, OUTPUT_SUCCESS);

    const next = (await contract.circuits.verifyBoolResponse(ctx, event, OUTPUT_SUCCESS)).context;

    const state = ledger(next.callContext.currentQueryContext.state);
    expect(state.signBidirectionalEventMap.isEmpty()).toBe(true);
  });

  it("rejects an imposter's signature (verified against the STORED key)", async () => {
    const { contract, ctx, requestId } = await requestSubmitted();
    const event = respond(IMPOSTER_SECRET, requestId, OutputKind.executed, OUTPUT_SUCCESS);
    await expect(contract.circuits.verifyBoolResponse(ctx, event, OUTPUT_SUCCESS)).rejects.toThrow(
      /Invalid attestation or output/,
    );
  });

  it("rejects a tampered response (output differs from what was signed)", async () => {
    const { contract, ctx, requestId } = await requestSubmitted();
    const response = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, OUTPUT_SUCCESS);
    const tamperedOutput = OUTPUT_FAILURE;
    await expect(
      contract.circuits.verifyBoolResponse(ctx, response, tamperedOutput),
    ).rejects.toThrow(/Invalid attestation or output/);
  });

  it("rejects an attestation over the output with a trailing zero, which hashes alike", async () => {
    // [0, 0, 1, 0] and [0, 0, 1] share an output hash: the signed width tells them apart.
    const { contract, ctx, requestId } = await requestSubmitted();
    const response = respond(
      MPC_RESPONSE_SECRET,
      requestId,
      OutputKind.executed,
      Uint8Array.of(0, 0, 1, 0),
    );
    await expect(
      contract.circuits.verifyBoolResponse(ctx, response, OUTPUT_SUCCESS),
    ).rejects.toThrow(/Invalid attestation or output/);
  });

  it("rejects a tampered signature scalar", async () => {
    const { contract, ctx, requestId } = await requestSubmitted();
    const response = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, OUTPUT_SUCCESS);
    await expect(
      contract.circuits.verifyBoolResponse(
        ctx,
        { ...response, signature: { ...response.signature, s: bytes(32, 0x99) } },
        OUTPUT_SUCCESS,
      ),
    ).rejects.toThrow(/Invalid attestation or output/);
  });

  it("rejects a tampered block height", async () => {
    const { contract, ctx, requestId } = await requestSubmitted();
    const response = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, OUTPUT_SUCCESS);
    await expect(
      contract.circuits.verifyBoolResponse(
        ctx,
        { ...response, blockHeight: BLOCK_HEIGHT + 1n },
        OUTPUT_SUCCESS,
      ),
    ).rejects.toThrow(/Invalid attestation or output/);
  });

  it("rejects a tampered output kind", async () => {
    const { contract, ctx, requestId } = await requestSubmitted();
    const response = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, OUTPUT_SUCCESS);
    await expect(
      contract.circuits.verifyBoolResponse(
        ctx,
        { ...response, outputKind: OutputKind.failed },
        OUTPUT_SUCCESS,
      ),
    ).rejects.toThrow(/Invalid attestation or output/);
  });

  it("rejects a genuinely attested FAILURE output (deserialized success is false)", async () => {
    const { contract, ctx, requestId } = await requestSubmitted();
    // The MPC honestly attests an executed foreign call that returned
    // false. The signature verifies, then the in-circuit deserialize
    // decodes success=false and settlement is refused.
    const event = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, OUTPUT_FAILURE);
    await expect(contract.circuits.verifyBoolResponse(ctx, event, OUTPUT_FAILURE)).rejects.toThrow(
      /Foreign call reported failure/,
    );
  });

  it.each([OutputKind.failed, OutputKind.unviable])(
    "rejects an honestly signed attestation under kind %s: settlement routes on the verified kind",
    async (outputKind) => {
      const { contract, ctx, requestId } = await requestSubmitted();
      // Signed by the genuine key over a 3-byte output under a failure
      // kind (a protocol violation the signature alone would accept): the
      // kind gate refuses to treat it as return data.
      const event = respond(MPC_RESPONSE_SECRET, requestId, outputKind, OUTPUT_SUCCESS);
      await expect(
        contract.circuits.verifyBoolResponse(ctx, event, OUTPUT_SUCCESS),
      ).rejects.toThrow(/Attestation is not an execution/);
    },
  );

  it("rejects a non-canonical Boolean byte in the compiled deserialize", async () => {
    const { contract, ctx, requestId } = await requestSubmitted();
    // Raw on purpose: serialize never writes this Boolean byte.
    const nonCanonical = Uint8Array.of(0, 0, 2);
    const event = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, nonCanonical);
    await expect(contract.circuits.verifyBoolResponse(ctx, event, nonCanonical)).rejects.toThrow(
      /expected Boolean/,
    );
  });

  it("rejects version bytes other than 0.0 in the compiled deserialize", async () => {
    const { contract, ctx, requestId } = await requestSubmitted();
    const otherVersion = Uint8Array.of(1, 0, 1);
    const event = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, otherVersion);
    await expect(contract.circuits.verifyBoolResponse(ctx, event, otherVersion)).rejects.toThrow(
      /deserialization version mismatch/,
    );
  });

  it("rejects a tampered request id: the digest binds the id the event names", async () => {
    const { contract, ctx, requestId } = await requestSubmitted();
    // Signed for this request, then relabelled: the signature cannot be
    // replayed under another id.
    const event = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, OUTPUT_SUCCESS);
    await expect(
      contract.circuits.verifyBoolResponse(
        ctx,
        { ...event, requestId: bytes(32, 0xab) },
        OUTPUT_SUCCESS,
      ),
    ).rejects.toThrow(/Invalid attestation or output/);
  });

  it("rejects a genuinely signed id that has no pending request", async () => {
    const { contract, ctx } = await requestSubmitted();
    const unknownId = bytes(32, 0xab);
    const event = respond(MPC_RESPONSE_SECRET, unknownId, OutputKind.executed, OUTPUT_SUCCESS);
    await expect(contract.circuits.verifyBoolResponse(ctx, event, OUTPUT_SUCCESS)).rejects.toThrow(
      /Request not found/,
    );
  });

  it("a second verify of the SAME request rejects (the first consumed it)", async () => {
    const { contract, ctx, requestId } = await requestSubmitted();
    const event = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, OUTPUT_SUCCESS);
    const next = (await contract.circuits.verifyBoolResponse(ctx, event, OUTPUT_SUCCESS)).context;

    await expect(contract.circuits.verifyBoolResponse(next, event, OUTPUT_SUCCESS)).rejects.toThrow(
      /Request not found/,
    );
  });
});

describe("verifyCheckAndDoubleResponse", () => {
  /**
   * The attested output of the bool + uint256 output schema: the two version
   * bytes, the bool byte, then the uint256 carried whole as 32 little-endian
   * bytes (the ABI word reversed), 35 bytes in all. Hand-written so the
   * fixture is independent of the SDK's encoder.
   */
  const checkAndDoubleOutput = (success: boolean, amount: bigint): Uint8Array =>
    Uint8Array.from([0, 0, success ? 1 : 0, ...bigintToBytes32BE(amount).reverse()]);

  const OUTPUT_BOOL_UINT = checkAndDoubleOutput(true, 12n);
  // checkAndDouble(0): the call executed and reported success=false.
  const OUTPUT_BOOL_UINT_FAILURE = checkAndDoubleOutput(false, 0n);

  /** Deploy + submitCheckAndDoubleRequest: the arrange step. */
  const checkAndDoubleSubmitted = async () => {
    const { contract, ctx } = await deployContract();
    const next = (
      await contract.circuits.submitCheckAndDoubleRequest(
        ctx,
        EVM_NONCE,
        KEY_VERSION,
        EVM_TARGET_TO,
        ARG_WORD,
      )
    ).context;
    const index = toSignBidirectionalEventIndex(
      ledger(next.callContext.currentQueryContext.state).signBidirectionalEventMap69,
    );
    const idHex = onlyRequestId(index);
    return { contract, ctx: next, requestId: requestIdBytes(idHex) };
  };

  it("the SDK derives exactly these bytes from the contract's output schemas", () => {
    expect(serializeRespondOutput(EXPECTED_SCHEMA_BOOL, { success: true })).toEqual(OUTPUT_SUCCESS);
    expect(serializeRespondOutput(EXPECTED_SCHEMA_BOOL, { success: false })).toEqual(
      OUTPUT_FAILURE,
    );
    expect(
      serializeRespondOutput(EXPECTED_SCHEMA_BOOL_UINT, { success: true, amount: 12n }),
    ).toEqual(OUTPUT_BOOL_UINT);
  });

  it("a genuine 35-byte response verifies, consumes the request and records the amount", async () => {
    const { contract, ctx, requestId } = await checkAndDoubleSubmitted();
    const next = (
      await contract.circuits.verifyCheckAndDoubleResponse(
        ctx,
        respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, OUTPUT_BOOL_UINT),
        OUTPUT_BOOL_UINT,
      )
    ).context;
    const state = ledger(next.callContext.currentQueryContext.state);
    expect(state.signBidirectionalEventMap69.isEmpty()).toBe(true);
    // The in-circuit deserialiser reads the 32 little-endian bytes and
    // checkedTruncationU128 narrows them: the recorded amount is the attested one.
    expect(state.checkAndDoubleAmounts.lookup(requestId)).toBe(12n);
  });

  it.each([
    { name: "zero", amount: 0n },
    { name: "the Uint<128> maximum", amount: (1n << 128n) - 1n },
  ])("narrows an attested amount of $name in-circuit and records it", async ({ amount }) => {
    const { contract, ctx, requestId } = await checkAndDoubleSubmitted();
    const output = checkAndDoubleOutput(true, amount);
    const next = (
      await contract.circuits.verifyCheckAndDoubleResponse(
        ctx,
        respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, output),
        output,
      )
    ).context;
    expect(
      ledger(next.callContext.currentQueryContext.state).checkAndDoubleAmounts.lookup(requestId),
    ).toBe(amount);
  });

  it.each([
    { name: "2^128", amount: 1n << 128n },
    { name: "the uint256 maximum", amount: (1n << 256n) - 1n },
  ])(
    "aborts on a genuinely attested amount of $name: the value exceeds Uint<128>",
    async ({ amount }) => {
      // The MPC carries the uint256 whole, so an out-of-range amount reaches
      // the circuit with a valid signature. The narrowing, not the
      // signature check, is what refuses it.
      const { contract, ctx, requestId } = await checkAndDoubleSubmitted();
      const output = checkAndDoubleOutput(true, amount);
      await expect(
        contract.circuits.verifyCheckAndDoubleResponse(
          ctx,
          respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, output),
          output,
        ),
      ).rejects.toThrow(/Value exceeds Uint<128>|exceeds maximum value/);
    },
  );

  it("rejects a genuinely attested success=false output without recording an amount", async () => {
    const { contract, ctx, requestId } = await checkAndDoubleSubmitted();
    await expect(
      contract.circuits.verifyCheckAndDoubleResponse(
        ctx,
        respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, OUTPUT_BOOL_UINT_FAILURE),
        OUTPUT_BOOL_UINT_FAILURE,
      ),
    ).rejects.toThrow(/Foreign call reported failure/);
  });

  it("rejects an honestly signed attestation under a failure kind", async () => {
    const { contract, ctx, requestId } = await checkAndDoubleSubmitted();
    await expect(
      contract.circuits.verifyCheckAndDoubleResponse(
        ctx,
        respond(MPC_RESPONSE_SECRET, requestId, OutputKind.failed, OUTPUT_BOOL_UINT),
        OUTPUT_BOOL_UINT,
      ),
    ).rejects.toThrow(/Attestation is not an execution/);
  });

  it("rejects when the presented output differs from what was signed", async () => {
    const { contract, ctx, requestId } = await checkAndDoubleSubmitted();
    const response = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, OUTPUT_BOOL_UINT);
    const tampered = Uint8Array.from(OUTPUT_BOOL_UINT);
    tampered[34] = 13;
    await expect(
      contract.circuits.verifyCheckAndDoubleResponse(ctx, response, tampered),
    ).rejects.toThrow(/Invalid attestation or output/);
  });

  it("rejects a cross-width replay: a 3-byte-output attestation cannot verify at width 35", async () => {
    // The digest commits to the output's exact width, so an attestation
    // over the 3-byte bool payload can never match a 35-byte presentation,
    // even with the honest first bytes and zero padding.
    const { contract, ctx, requestId } = await checkAndDoubleSubmitted();
    const boolOnlyResponse = respond(
      MPC_RESPONSE_SECRET,
      requestId,
      OutputKind.executed,
      OUTPUT_SUCCESS,
    );
    const paddedOutput = new Uint8Array(35);
    paddedOutput.set(OUTPUT_SUCCESS, 0);
    await expect(
      contract.circuits.verifyCheckAndDoubleResponse(ctx, boolOnlyResponse, paddedOutput),
    ).rejects.toThrow(/Invalid attestation or output/);
  });

  it("rejects an imposter's signature", async () => {
    const { contract, ctx, requestId } = await checkAndDoubleSubmitted();
    await expect(
      contract.circuits.verifyCheckAndDoubleResponse(
        ctx,
        respond(IMPOSTER_SECRET, requestId, OutputKind.executed, OUTPUT_BOOL_UINT),
        OUTPUT_BOOL_UINT,
      ),
    ).rejects.toThrow(/Invalid attestation or output/);
  });
});

describe("verifyEmptyResponse", () => {
  // The attested output of the empty output schema: the two version bytes alone.
  const OUTPUT_NO_RETURN = Uint8Array.of(0, 0);

  /** Deploy + submitRequireEvenRequest: a pending empty-schema request in the field-3 map. */
  const requireEvenSubmitted = async () => {
    const { contract, ctx } = await deployContract();
    const next = (
      await contract.circuits.submitRequireEvenRequest(
        ctx,
        EVM_NONCE,
        KEY_VERSION,
        EVM_TARGET_TO,
        ARG_WORD,
      )
    ).context;
    const index = toSignBidirectionalEventIndex(
      ledger(next.callContext.currentQueryContext.state).signBidirectionalEventMap,
    );
    const idHex = onlyRequestId(index);
    return { contract, ctx: next, requestId: requestIdBytes(idHex) };
  };

  it("the SDK derives exactly these bytes from the contract's empty output schema", () => {
    expect(serializeRespondOutput(EXPECTED_SCHEMA_EMPTY, {})).toEqual(OUTPUT_NO_RETURN);
  });

  it("a genuine 2-byte response verifies and consumes the request", async () => {
    const { contract, ctx, requestId } = await requireEvenSubmitted();
    const event = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, OUTPUT_NO_RETURN);

    const next = (await contract.circuits.verifyEmptyResponse(ctx, event, OUTPUT_NO_RETURN))
      .context;

    const state = ledger(next.callContext.currentQueryContext.state);
    expect(state.signBidirectionalEventMap.isEmpty()).toBe(true);
  });

  it.each([
    {
      name: "an imposter's signature",
      signer: IMPOSTER_SECRET,
      requestId: undefined,
      kind: OutputKind.executed,
      signed: OUTPUT_NO_RETURN,
      presented: OUTPUT_NO_RETURN,
      error: /Invalid attestation or output/,
    },
    {
      name: "a cross-width replay: a 3-byte attestation presented at width 2",
      signer: MPC_RESPONSE_SECRET,
      requestId: undefined,
      kind: OutputKind.executed,
      signed: OUTPUT_SUCCESS,
      presented: OUTPUT_NO_RETURN,
      error: /Invalid attestation or output/,
    },
    {
      name: "an honestly signed failed attestation",
      signer: MPC_RESPONSE_SECRET,
      requestId: undefined,
      kind: OutputKind.failed,
      signed: OUTPUT_NO_RETURN,
      presented: OUTPUT_NO_RETURN,
      error: /Attestation is not an execution/,
    },
    {
      name: "an honestly signed unviable attestation",
      signer: MPC_RESPONSE_SECRET,
      requestId: undefined,
      kind: OutputKind.unviable,
      signed: OUTPUT_NO_RETURN,
      presented: OUTPUT_NO_RETURN,
      error: /Attestation is not an execution/,
    },
    {
      name: "version bytes other than 0.0 in the compiled deserialize",
      signer: MPC_RESPONSE_SECRET,
      requestId: undefined,
      kind: OutputKind.executed,
      signed: Uint8Array.of(1, 0),
      presented: Uint8Array.of(1, 0),
      error: /deserialization version mismatch/,
    },
    {
      name: "a genuinely signed id that has no pending request",
      signer: MPC_RESPONSE_SECRET,
      requestId: bytes(32, 0xab),
      kind: OutputKind.executed,
      signed: OUTPUT_NO_RETURN,
      presented: OUTPUT_NO_RETURN,
      error: /Request not found/,
    },
  ])("rejects $name", async ({ signer, requestId, kind, signed, presented, error }) => {
    const submitted = await requireEvenSubmitted();
    const event = respond(signer, requestId ?? submitted.requestId, kind, signed);
    await expect(
      submitted.contract.circuits.verifyEmptyResponse(submitted.ctx, event, presented),
    ).rejects.toThrow(error);
  });

  it("rejects while uninitialised (no stored key yet)", async () => {
    const { contract, ctx } = await deployUninitialised();
    const next = (
      await contract.circuits.submitRequireEvenRequest(
        ctx,
        EVM_NONCE,
        KEY_VERSION,
        EVM_TARGET_TO,
        ARG_WORD,
      )
    ).context;
    const requestId = requestIdBytes(
      onlyRequestId(
        toSignBidirectionalEventIndex(
          ledger(next.callContext.currentQueryContext.state).signBidirectionalEventMap,
        ),
      ),
    );
    const event = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, OUTPUT_NO_RETURN);
    await expect(
      contract.circuits.verifyEmptyResponse(next, event, OUTPUT_NO_RETURN),
    ).rejects.toThrow(/Not initialised/);
  });

  it("a second verify of the SAME request rejects (the first consumed it)", async () => {
    const { contract, ctx, requestId } = await requireEvenSubmitted();
    const event = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, OUTPUT_NO_RETURN);
    const next = (await contract.circuits.verifyEmptyResponse(ctx, event, OUTPUT_NO_RETURN))
      .context;

    await expect(
      contract.circuits.verifyEmptyResponse(next, event, OUTPUT_NO_RETURN),
    ).rejects.toThrow(/Request not found/);
  });
});

describe("verifyFailureResponse", () => {
  // A failed or unviable execution is attested over an EMPTY output, so the
  // settle circuit takes a Bytes<0> argument and verifies at width 0.
  const OUTPUT_EMPTY = new Uint8Array(0);

  /** Deploy + submitCheckAndDoubleRequest: a pending request in the field-6 map. */
  const checkAndDoubleSubmitted = async () => {
    const { contract, ctx } = await deployContract();
    const next = (
      await contract.circuits.submitCheckAndDoubleRequest(
        ctx,
        EVM_NONCE,
        KEY_VERSION,
        EVM_TARGET_TO,
        ARG_WORD,
      )
    ).context;
    const index = toSignBidirectionalEventIndex(
      ledger(next.callContext.currentQueryContext.state).signBidirectionalEventMap69,
    );
    const idHex = onlyRequestId(index);
    return { contract, ctx: next, requestId: requestIdBytes(idHex) };
  };

  it.each([OutputKind.failed, OutputKind.unviable])(
    "a genuine %s attestation verifies at width 0, consumes the field-3 request and records the verdict",
    async (outputKind) => {
      const { contract, ctx, requestId } = await requestSubmitted();
      const event = respond(MPC_RESPONSE_SECRET, requestId, outputKind, OUTPUT_EMPTY);

      const next = (await contract.circuits.verifyFailureResponse(ctx, event, OUTPUT_EMPTY))
        .context;

      const state = ledger(next.callContext.currentQueryContext.state);
      expect(state.signBidirectionalEventMap.isEmpty()).toBe(true);
      expect(state.failureVerdicts.lookup(requestId)).toBe(outputKind);
    },
  );

  it("consumes a field-6 request too: a failure answers a request of any schema width", async () => {
    const { contract, ctx, requestId } = await checkAndDoubleSubmitted();
    const event = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.unviable, OUTPUT_EMPTY);

    const next = (await contract.circuits.verifyFailureResponse(ctx, event, OUTPUT_EMPTY)).context;

    const state = ledger(next.callContext.currentQueryContext.state);
    expect(state.signBidirectionalEventMap69.isEmpty()).toBe(true);
    expect(state.checkAndDoubleAmounts.isEmpty()).toBe(true);
    expect(state.failureVerdicts.lookup(requestId)).toBe(OutputKind.unviable);
  });

  it("rejects while uninitialised (no stored key yet)", async () => {
    const { contract, ctx } = await deployUninitialised();
    const next = (await contract.circuits.submitSignatureRequest(ctx, EVM_NONCE, KEY_VERSION))
      .context;
    const requestId = requestIdBytes(
      onlyRequestId(
        toSignBidirectionalEventIndex(
          ledger(next.callContext.currentQueryContext.state).signBidirectionalEventMap,
        ),
      ),
    );
    const event = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.failed, OUTPUT_EMPTY);
    await expect(
      contract.circuits.verifyFailureResponse(next, event, OUTPUT_EMPTY),
    ).rejects.toThrow(/Not initialised/);
  });

  it("rejects an honestly signed EXECUTED attestation over an empty output", async () => {
    const { contract, ctx, requestId } = await requestSubmitted();
    // Verifies at width 0, but an executed attestation is not a failure and must not settle as one.
    const event = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, OUTPUT_EMPTY);
    await expect(contract.circuits.verifyFailureResponse(ctx, event, OUTPUT_EMPTY)).rejects.toThrow(
      /Attestation is not a failure/,
    );
  });

  it("rejects an imposter's signature", async () => {
    const { contract, ctx, requestId } = await requestSubmitted();
    const event = respond(IMPOSTER_SECRET, requestId, OutputKind.failed, OUTPUT_EMPTY);
    await expect(contract.circuits.verifyFailureResponse(ctx, event, OUTPUT_EMPTY)).rejects.toThrow(
      /Invalid attestation or output/,
    );
  });

  it("rejects a tampered kind: a failed attestation relabelled unviable", async () => {
    const { contract, ctx, requestId } = await requestSubmitted();
    const event = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.failed, OUTPUT_EMPTY);
    await expect(
      contract.circuits.verifyFailureResponse(
        ctx,
        { ...event, outputKind: OutputKind.unviable },
        OUTPUT_EMPTY,
      ),
    ).rejects.toThrow(/Invalid attestation or output/);
  });

  it("rejects a cross-width replay: a 3-byte-output attestation cannot verify at width 0", async () => {
    const { contract, ctx, requestId } = await requestSubmitted();
    // The digest commits to the output's length, so the 3-byte success
    // attestation relabelled as a failure never matches the empty output.
    const event = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, OUTPUT_SUCCESS);
    await expect(
      contract.circuits.verifyFailureResponse(
        ctx,
        { ...event, outputKind: OutputKind.failed },
        OUTPUT_EMPTY,
      ),
    ).rejects.toThrow(/Invalid attestation or output/);
  });

  it("rejects a genuinely signed id that has no pending request in either map", async () => {
    const { contract, ctx } = await requestSubmitted();
    const unknownId = bytes(32, 0xab);
    const event = respond(MPC_RESPONSE_SECRET, unknownId, OutputKind.failed, OUTPUT_EMPTY);
    await expect(contract.circuits.verifyFailureResponse(ctx, event, OUTPUT_EMPTY)).rejects.toThrow(
      /Request not found/,
    );
  });

  it("a second settle of the SAME request rejects (the first consumed it)", async () => {
    const { contract, ctx, requestId } = await requestSubmitted();
    const event = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.failed, OUTPUT_EMPTY);
    const next = (await contract.circuits.verifyFailureResponse(ctx, event, OUTPUT_EMPTY)).context;

    await expect(
      contract.circuits.verifyFailureResponse(next, event, OUTPUT_EMPTY),
    ).rejects.toThrow(/Request not found/);
  });

  it("the executed verify of a settled failure rejects: one settlement per request", async () => {
    const { contract, ctx, requestId } = await requestSubmitted();
    const failure = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.failed, OUTPUT_EMPTY);
    const next = (await contract.circuits.verifyFailureResponse(ctx, failure, OUTPUT_EMPTY))
      .context;

    const success = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, OUTPUT_SUCCESS);
    await expect(
      contract.circuits.verifyBoolResponse(next, success, OUTPUT_SUCCESS),
    ).rejects.toThrow(/Request not found/);
  });
});

const TRON_TARGET = Uint8Array.from([0x41, ...bytes(20, 0x88)]);
const TRON_WINDOW: TronTxWindow = {
  refBlockBytes: Uint8Array.of(0x12, 0x34),
  refBlockHash: bytes(8, 0xab),
  timestamp: 1_700_000_000_000n,
  expiration: 1_700_003_600_000n,
  feeLimit: 100_000_000n,
};
const EXPECTED_TRON_CAIP2 = signetCircuits.tronCaip2Id();
const TRON_REQUESTS_INDEX_FIELD = 9;

function onlyTronRequestEntry(
  index: SignBidirectionalEventIndex,
): readonly [RequestIdHex, SignBidirectionalEvent<TronTriggerSmartContractTxParams>] {
  const entry = [...index.entries()][0];
  if (entry === undefined) {
    throw new Error(`expected one stored request, got ${String(index.size)}`);
  }
  const [idHex, record] = entry;
  if (!isTronRequest(record)) {
    throw new Error(`expected a Tron request, got txParamType ${String(record.txParamType)}`);
  }
  return [idHex, record];
}

describe("Tron submit circuits round-trip", () => {
  const CASES = [
    {
      name: "submitTronIsEvenRequest",
      submit: (contract: Contract<CallerPrivateState>, ctx: CircuitContext<CallerPrivateState>) =>
        contract.circuits.submitTronIsEvenRequest(
          ctx,
          KEY_VERSION,
          TRON_TARGET,
          ARG_WORD,
          TRON_WINDOW,
        ),
      expectedWord: ARG_WORD,
      selector: SELECTOR_IS_EVEN,
    },
    {
      name: "submitTronRevertIfRequest",
      submit: (contract: Contract<CallerPrivateState>, ctx: CircuitContext<CallerPrivateState>) =>
        contract.circuits.submitTronRevertIfRequest(
          ctx,
          KEY_VERSION,
          TRON_TARGET,
          true,
          TRON_WINDOW,
        ),
      expectedWord: boolAbiWord(true),
      selector: SELECTOR_REVERT_IF,
    },
  ];

  it.each(CASES)(
    "$name stores the caller-supplied target, word and window as a bool-schema Tron request",
    async ({ submit, expectedWord, selector }) => {
      const { contract, ctx } = await deployContract();

      const next = (await submit(contract, ctx)).context;
      const state = next.callContext.currentQueryContext.state;

      const typedIndex = toSignBidirectionalEventIndex(ledger(state).tronSignBidirectionalEventMap);
      expect(typedIndex.size).toBe(1);
      const [idHex, record] = onlyTronRequestEntry(typedIndex);
      expect(
        readSignetRequestsLedgerFromState(state, [TRON_REQUESTS_INDEX_FIELD]).requestsIndex,
      ).toEqual(typedIndex);

      expect(record.txParamType).toBe(TxParamType.tronTriggerSmartContract);
      expect(record.txParams).toEqual({
        ...TRON_WINDOW,
        contractAddress: TRON_TARGET,
        callValue: 0n,
        calldata: {
          is_some: true,
          value: { selector, noWords: 1n, words: [expectedWord] },
        },
      });
      expect(record.sender.bytes).toEqual(CALLER_ADDRESS_BYTES);
      expect(record.path).toEqual(EXPECTED_PATH);
      expect(record.executionDest).toEqual(EXPECTED_TRON_CAIP2);
      expect(record.outputDeserializationSchema).toEqual(EXPECTED_SCHEMA_BOOL);
      expect(record.respondSerializationSchema).toEqual(EXPECTED_RESPOND_SCHEMA);

      expect(idHex).toBe(requestIdHex(calculateRequestId(record)));

      const notificationEvent = eventAt(decodeSignetLogEvents(next.events, SIGNET_ADDRESS));
      const notificationPost = decodeSignBidirectionalEventNotificationPayload(
        notificationEvent.payload,
      );
      expect(requestIdHex(notificationPost.requestId)).toBe(idHex);
      expect(decodeSignBidirectionalNotification(notificationPost.event).requestsPath).toEqual([
        TRON_REQUESTS_INDEX_FIELD,
      ]);
    },
  );

  it("refuses a second identical submit while the first is outstanding", async () => {
    const { contract, ctx } = await deployContract();
    const next = (
      await contract.circuits.submitTronIsEvenRequest(
        ctx,
        KEY_VERSION,
        TRON_TARGET,
        ARG_WORD,
        TRON_WINDOW,
      )
    ).context;
    await expect(
      contract.circuits.submitTronIsEvenRequest(
        next,
        KEY_VERSION,
        TRON_TARGET,
        ARG_WORD,
        TRON_WINDOW,
      ),
    ).rejects.toThrow(/Request already exists/);
  });

  it("a different window is a different transaction: same call, distinct ids", async () => {
    const { contract, ctx } = await deployContract();
    const next = (
      await contract.circuits.submitTronIsEvenRequest(
        ctx,
        KEY_VERSION,
        TRON_TARGET,
        ARG_WORD,
        TRON_WINDOW,
      )
    ).context;
    const after = (
      await contract.circuits.submitTronIsEvenRequest(next, KEY_VERSION, TRON_TARGET, ARG_WORD, {
        ...TRON_WINDOW,
        expiration: TRON_WINDOW.expiration + 3_000n,
      })
    ).context;

    const state = ledger(after.callContext.currentQueryContext.state);
    expect(toSignBidirectionalEventIndex(state.tronSignBidirectionalEventMap).size).toBe(2);
  });

  it("Tron requests stay out of the EVM maps", async () => {
    const { contract, ctx } = await deployContract();
    const afterEvm = (await contract.circuits.submitSignatureRequest(ctx, EVM_NONCE, KEY_VERSION))
      .context;
    const afterTron = (
      await contract.circuits.submitTronRevertIfRequest(
        afterEvm,
        KEY_VERSION,
        TRON_TARGET,
        true,
        TRON_WINDOW,
      )
    ).context;

    const state = ledger(afterTron.callContext.currentQueryContext.state);
    expect(toSignBidirectionalEventIndex(state.signBidirectionalEventMap).size).toBe(1);
    expect(state.signBidirectionalEventMap69.isEmpty()).toBe(true);
    expect(toSignBidirectionalEventIndex(state.tronSignBidirectionalEventMap).size).toBe(1);
  });
});

describe("verifyTronResponse", () => {
  const OUTPUT_EMPTY = new Uint8Array(0);

  const tronRequestSubmitted = async () => {
    const { contract, ctx } = await deployContract();
    const next = (
      await contract.circuits.submitTronIsEvenRequest(
        ctx,
        KEY_VERSION,
        TRON_TARGET,
        ARG_WORD,
        TRON_WINDOW,
      )
    ).context;
    const index = toSignBidirectionalEventIndex(
      ledger(next.callContext.currentQueryContext.state).tronSignBidirectionalEventMap,
    );
    return { contract, ctx: next, requestId: requestIdBytes(onlyRequestId(index)) };
  };

  it("a genuine executed attestation of true verifies at width 3, consumes the request and records the verdict", async () => {
    const { contract, ctx, requestId } = await tronRequestSubmitted();
    const event = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, OUTPUT_SUCCESS);

    const next = (await contract.circuits.verifyTronResponse(ctx, event, OUTPUT_SUCCESS)).context;

    const state = ledger(next.callContext.currentQueryContext.state);
    expect(state.tronSignBidirectionalEventMap.isEmpty()).toBe(true);
    expect(state.tronVerdicts.lookup(requestId)).toBe(OutputKind.executed);
    expect(state.failureVerdicts.isEmpty()).toBe(true);
  });

  it("rejects a genuine executed attestation of false", async () => {
    const { contract, ctx, requestId } = await tronRequestSubmitted();
    const event = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, OUTPUT_FAILURE);
    await expect(contract.circuits.verifyTronResponse(ctx, event, OUTPUT_FAILURE)).rejects.toThrow(
      /Foreign call reported failure/,
    );
  });

  it("rejects a tampered output: the attested true relabelled false", async () => {
    const { contract, ctx, requestId } = await tronRequestSubmitted();
    const event = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, OUTPUT_SUCCESS);
    await expect(contract.circuits.verifyTronResponse(ctx, event, OUTPUT_FAILURE)).rejects.toThrow(
      /Invalid attestation or output/,
    );
  });

  it.each([OutputKind.failed, OutputKind.unviable])(
    "rejects a genuine kind-%s attestation at width 3",
    async (outputKind) => {
      const { contract, ctx, requestId } = await tronRequestSubmitted();
      const event = respond(MPC_RESPONSE_SECRET, requestId, outputKind, OUTPUT_SUCCESS);
      await expect(
        contract.circuits.verifyTronResponse(ctx, event, OUTPUT_SUCCESS),
      ).rejects.toThrow(/Attestation is not an execution/);
    },
  );

  it("rejects while uninitialised (no stored key yet)", async () => {
    const { contract, ctx } = await deployUninitialised();
    const next = (
      await contract.circuits.submitTronIsEvenRequest(
        ctx,
        KEY_VERSION,
        TRON_TARGET,
        ARG_WORD,
        TRON_WINDOW,
      )
    ).context;
    const requestId = requestIdBytes(
      onlyRequestId(
        toSignBidirectionalEventIndex(
          ledger(next.callContext.currentQueryContext.state).tronSignBidirectionalEventMap,
        ),
      ),
    );
    const event = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, OUTPUT_SUCCESS);
    await expect(contract.circuits.verifyTronResponse(next, event, OUTPUT_SUCCESS)).rejects.toThrow(
      /Not initialised/,
    );
  });

  it("rejects an imposter's signature", async () => {
    const { contract, ctx, requestId } = await tronRequestSubmitted();
    const event = respond(IMPOSTER_SECRET, requestId, OutputKind.executed, OUTPUT_SUCCESS);
    await expect(contract.circuits.verifyTronResponse(ctx, event, OUTPUT_SUCCESS)).rejects.toThrow(
      /Invalid attestation or output/,
    );
  });

  it("rejects a cross-width replay: a width-0 attestation cannot verify at width 3", async () => {
    const { contract, ctx, requestId } = await tronRequestSubmitted();
    const event = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, OUTPUT_EMPTY);
    await expect(contract.circuits.verifyTronResponse(ctx, event, OUTPUT_SUCCESS)).rejects.toThrow(
      /Invalid attestation or output/,
    );
  });

  it("rejects a genuinely attested EVM request: it settles Tron requests only", async () => {
    const { contract, ctx, requestId } = await requestSubmitted();
    const event = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, OUTPUT_SUCCESS);
    await expect(contract.circuits.verifyTronResponse(ctx, event, OUTPUT_SUCCESS)).rejects.toThrow(
      /Request not found/,
    );
  });

  it("verifyBoolResponse does not settle a Tron request", async () => {
    const { contract, ctx, requestId } = await tronRequestSubmitted();
    const event = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, OUTPUT_SUCCESS);
    await expect(contract.circuits.verifyBoolResponse(ctx, event, OUTPUT_SUCCESS)).rejects.toThrow(
      /Request not found/,
    );
  });

  it("a second settle of the SAME request rejects (the first consumed it)", async () => {
    const { contract, ctx, requestId } = await tronRequestSubmitted();
    const event = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, OUTPUT_SUCCESS);
    const next = (await contract.circuits.verifyTronResponse(ctx, event, OUTPUT_SUCCESS)).context;

    await expect(contract.circuits.verifyTronResponse(next, event, OUTPUT_SUCCESS)).rejects.toThrow(
      /Request not found/,
    );
  });
});

describe("verifyTronFailureResponse", () => {
  const OUTPUT_EMPTY = new Uint8Array(0);

  const tronRequestSubmitted = async () => {
    const { contract, ctx } = await deployContract();
    const next = (
      await contract.circuits.submitTronRevertIfRequest(
        ctx,
        KEY_VERSION,
        TRON_TARGET,
        true,
        TRON_WINDOW,
      )
    ).context;
    const index = toSignBidirectionalEventIndex(
      ledger(next.callContext.currentQueryContext.state).tronSignBidirectionalEventMap,
    );
    return { contract, ctx: next, requestId: requestIdBytes(onlyRequestId(index)) };
  };

  it.each([OutputKind.failed, OutputKind.unviable])(
    "a genuine kind-%s attestation verifies at width 0, consumes the request and records the verdict",
    async (outputKind) => {
      const { contract, ctx, requestId } = await tronRequestSubmitted();
      const event = respond(MPC_RESPONSE_SECRET, requestId, outputKind, OUTPUT_EMPTY);

      const next = (await contract.circuits.verifyTronFailureResponse(ctx, event, OUTPUT_EMPTY))
        .context;

      const state = ledger(next.callContext.currentQueryContext.state);
      expect(state.tronSignBidirectionalEventMap.isEmpty()).toBe(true);
      expect(state.tronVerdicts.lookup(requestId)).toBe(outputKind);
      expect(state.failureVerdicts.isEmpty()).toBe(true);
    },
  );

  it("rejects an executed attestation, whatever its width", async () => {
    const { contract, ctx, requestId } = await tronRequestSubmitted();
    const event = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, OUTPUT_EMPTY);
    await expect(
      contract.circuits.verifyTronFailureResponse(ctx, event, OUTPUT_EMPTY),
    ).rejects.toThrow(/Attestation is not a failure/);
  });

  it("rejects a tampered kind: a failed attestation relabelled unviable", async () => {
    const { contract, ctx, requestId } = await tronRequestSubmitted();
    const event = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.failed, OUTPUT_EMPTY);
    await expect(
      contract.circuits.verifyTronFailureResponse(
        ctx,
        { ...event, outputKind: OutputKind.unviable },
        OUTPUT_EMPTY,
      ),
    ).rejects.toThrow(/Invalid attestation or output/);
  });

  it("rejects an imposter's signature", async () => {
    const { contract, ctx, requestId } = await tronRequestSubmitted();
    const event = respond(IMPOSTER_SECRET, requestId, OutputKind.failed, OUTPUT_EMPTY);
    await expect(
      contract.circuits.verifyTronFailureResponse(ctx, event, OUTPUT_EMPTY),
    ).rejects.toThrow(/Invalid attestation or output/);
  });

  it("rejects a genuinely attested EVM request: it settles Tron requests only", async () => {
    const { contract, ctx, requestId } = await requestSubmitted();
    const event = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.failed, OUTPUT_EMPTY);
    await expect(
      contract.circuits.verifyTronFailureResponse(ctx, event, OUTPUT_EMPTY),
    ).rejects.toThrow(/Request not found/);
  });

  it("verifyFailureResponse does not settle a Tron request", async () => {
    const { contract, ctx, requestId } = await tronRequestSubmitted();
    const event = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.failed, OUTPUT_EMPTY);
    await expect(contract.circuits.verifyFailureResponse(ctx, event, OUTPUT_EMPTY)).rejects.toThrow(
      /Request not found/,
    );
  });

  it("a second settle of the SAME request rejects (the first consumed it)", async () => {
    const { contract, ctx, requestId } = await tronRequestSubmitted();
    const event = respond(MPC_RESPONSE_SECRET, requestId, OutputKind.unviable, OUTPUT_EMPTY);
    const next = (await contract.circuits.verifyTronFailureResponse(ctx, event, OUTPUT_EMPTY))
      .context;

    await expect(
      contract.circuits.verifyTronFailureResponse(next, event, OUTPUT_EMPTY),
    ).rejects.toThrow(/Request not found/);
  });
});
