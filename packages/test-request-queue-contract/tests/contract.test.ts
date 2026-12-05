// Simulator tests of @sig-net/midnight's stateful request queue modules through this
// fixture client. Requires `yarn compile:signet-signer:zk` first: each send's cross-contract
// call to the Signet signer is matched against the signer's verifier keys.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  type CircuitContext,
  createCircuitContext,
  createConstructorContext,
  sampleContractAddress,
} from "@midnight-ntwrk/compact-runtime";
import {
  asciiPadded,
  boolAbiWord,
  bytesToHex,
  calculateAttestedOutputHash,
  decodeSignBidirectionalEventNotificationPayload,
  decodeSignBidirectionalNotification,
  decodeSignetLogEvents,
  evmAddressAbiWord,
  flushedRequestIndex,
  flushSlots,
  lookupSignetRequestAt,
  movableFlushItems,
  numericAbiWord,
  OutputKind,
  queuedRequestIndex,
  readSignetRequestsLedgerFromState,
  requestIdHex,
  respondBidirectionalEventToCircuitInput,
  SignetEventName,
} from "@sig-net/midnight";
import {
  attestRespondBidirectional,
  readVerifierKeys,
  secp256k1PublicKeyOf,
  soleCalleeCrossContract,
} from "@sig-net/midnight/testing";
import * as SignetSigner from "@sig-net/midnight-signer";
import { describe, expect, it } from "vitest";

import {
  Action,
  Contract,
  type Erc20TransferArgs,
  FlushChannel,
  type FlushSlot,
  ledger,
  pureCircuits,
  type RequesterPrivateState,
  type SetFlagArgs,
  witnesses,
} from "../src/index.ts";

// ---- Fixtures ----

// Every ledger field compactc recorded, in ledger order: a module's fields appear under their
// unprefixed names, one entry per module instance.
const CONTRACT_INFO = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../src/managed/compiler/contract-info.json", import.meta.url)),
    "utf8",
  ),
) as { ledger: { name: string; index: number[] }[] };

// The compiled index of each SignetQueuedEvmRequests instance's `requests` map, in import order.
const [ERC20_TRANSFER_REQUESTS_PATH = [], SET_FLAG_REQUESTS_PATH = []] = CONTRACT_INFO.ledger
  .filter((field) => field.name === "requests")
  .map((field) => field.index);

const CPK = "0".repeat(64);
const BLOCK_HASH = "0".repeat(64);
const CONTRACT_ADDRESS = sampleContractAddress();
const SIGNET_ADDRESS = sampleContractAddress();

const bytes = (length: number, fill: number): Uint8Array => new Uint8Array(length).fill(fill);

const MPC_RESPONSE_SECRET = bytes(32, 0x42);
const IMPOSTER_SECRET = bytes(32, 0x43);
const REQUESTER: RequesterPrivateState = { secretKey: bytes(32, 0xa1) };
const NOT_THE_REQUESTER: RequesterPrivateState = { secretKey: bytes(32, 0xb2) };

// The height initialise sets: every attestation of a request flushed before any other
// attestation must come from a higher block.
const CONFIGURED_LAST_SEEN = 100n;
const ATTESTED_HEIGHT = 101n;

const GAS = {
  gasLimit: 60_000n,
  maxFeePerGas: 30_000_000_000n,
  maxPriorityFeePerGas: 1_000_000_000n,
};
const EVM_NONCE = 7n;
const TRANSFER_IN_INDEX = 1_001n;
const TRANSFER_KEY_PATH = asciiPadded("transfer", 32);
const TRANSFER_ARGS: Erc20TransferArgs = {
  token: bytes(20, 0x11),
  recipient: bytes(20, 0x22),
  amount: 1_000n,
  gas: GAS,
};
const SET_FLAG_IN_INDEX = 2_002n;
const SET_FLAG_ARGS: SetFlagArgs = { target: bytes(20, 0x33), flag: true, gas: GAS };

const OUTPUT_SUCCESS = Uint8Array.of(1);
const OUTPUT_EMPTY = new Uint8Array(0);

const NO_REQUEST_ID = new Uint8Array(32);
const EMPTY_SLOT: FlushSlot = {
  channel: FlushChannel.empty,
  inIndex: 0n,
  requestId: NO_REQUEST_ID,
};

const signetSignerCrossContract = soleCalleeCrossContract(
  SignetSigner,
  async () =>
    (await new SignetSigner.Contract({}).initialState(createConstructorContext(undefined, CPK)))
      .currentContractState,
  readVerifierKeys(
    SignetSigner.circuitSignatures,
    new URL("../keys/", import.meta.resolve("@sig-net/midnight-signer/managed/contract/index.js")),
    "yarn compile:signet-signer:zk",
  ),
);

// ---- Harness ----

const contract = new Contract<RequesterPrivateState>(witnesses);

/** Deploy against the signer at SIGNET_ADDRESS and initialise with the MPC response key. */
const deployInitialised = async (): Promise<CircuitContext<RequesterPrivateState>> => {
  const { currentContractState, currentPrivateState } = await contract.initialState(
    createConstructorContext(REQUESTER, CPK),
    { bytes: Uint8Array.from(Buffer.from(SIGNET_ADDRESS, "hex")) },
  );
  const ctx = createCircuitContext({
    circuitId: "initialise",
    contractAddress: CONTRACT_ADDRESS,
    coinPublicKeyOrZswapState: CPK,
    contractState: currentContractState,
    privateState: currentPrivateState,
    parentBlockHash: BLOCK_HASH,
    crossContract: signetSignerCrossContract,
  });
  return (
    await contract.circuits.initialise(
      ctx,
      secp256k1PublicKeyOf(MPC_RESPONSE_SECRET),
      1n,
      CONFIGURED_LAST_SEEN,
    )
  ).context;
};

/** Start, flush and send the TRANSFER_ARGS transfer: the arrange step of the later steps. */
const transferSent = async () => {
  const started = (
    await contract.circuits.startErc20Transfer(
      await deployInitialised(),
      TRANSFER_IN_INDEX,
      EVM_NONCE,
      TRANSFER_ARGS,
    )
  ).context;
  const entry = ledger(started.callContext.currentQueryContext.state).inputRequestBuffer.lookup(
    TRANSFER_IN_INDEX,
  );
  const outIndex = pureCircuits.requestIndex(entry);
  const flushed = (
    await contract.circuits.flushQueue(started, [
      { channel: FlushChannel.request, inIndex: TRANSFER_IN_INDEX, requestId: NO_REQUEST_ID },
      EMPTY_SLOT,
      EMPTY_SLOT,
      EMPTY_SLOT,
    ])
  ).context;
  const sent = await contract.circuits.sendErc20Transfer(flushed, outIndex, TRANSFER_KEY_PATH);
  return { ctx: sent.context, outIndex, requestId: sent.result };
};

/** Start, flush and send the SET_FLAG_ARGS call. */
const setFlagSent = async (ctx: CircuitContext<RequesterPrivateState>) => {
  const started = (await contract.circuits.startSetFlag(ctx, SET_FLAG_IN_INDEX, SET_FLAG_ARGS))
    .context;
  const flushed = (
    await contract.circuits.flushQueue(started, [
      { channel: FlushChannel.request, inIndex: SET_FLAG_IN_INDEX, requestId: NO_REQUEST_ID },
      EMPTY_SLOT,
      EMPTY_SLOT,
      EMPTY_SLOT,
    ])
  ).context;
  const outIndex = flushedRequestIndex(
    ledger(flushed.callContext.currentQueryContext.state),
    Action.setFlag,
    SET_FLAG_IN_INDEX,
  );
  const sent = await contract.circuits.sendSetFlag(flushed, outIndex);
  return { ctx: sent.context, outIndex, requestId: sent.result };
};

// ---- Tests ----

describe("the compiled contract", () => {
  it("holds exactly one queue and one requests and args map per action", () => {
    const names = CONTRACT_INFO.ledger.map((field) => field.name);
    expect(names).toEqual([
      "signetSigner",
      "mpcResponseKey",
      "mpcKeyVersion",
      "globalLastSeen",
      "contractAccountNonce",
      "inputRequestBuffer",
      "outputRequestBuffer",
      "inputAttestationBuffer",
      "outputAttestationBuffer",
      "evictionMap",
      "sentRequestIds",
      "requests",
      "requests",
      "args",
      "args",
      "transferredAmounts",
      "setFlagOutcomes",
    ]);
  });

  it("stores each instance's requests map at the path its import names", () => {
    expect(ERC20_TRANSFER_REQUESTS_PATH).toEqual([1, 9]);
    expect(SET_FLAG_REQUESTS_PATH).toEqual([1, 10]);
  });
});

describe("Erc20Transfer: a caller-signed request through the six steps", () => {
  it("starts, flushes, sends, queues its attestation, flushes it and settles", async () => {
    const initialised = await deployInitialised();

    // Step 1: start.
    const started = (
      await contract.circuits.startErc20Transfer(
        initialised,
        TRANSFER_IN_INDEX,
        EVM_NONCE,
        TRANSFER_ARGS,
      )
    ).context;
    const afterStart = ledger(started.callContext.currentQueryContext.state);
    const entry = afterStart.inputRequestBuffer.lookup(TRANSFER_IN_INDEX);
    expect(entry).toEqual({
      action: Action.erc20Transfer,
      useNextContractAccountNonce: false,
      nonce: EVM_NONCE,
      inIndex: TRANSFER_IN_INDEX,
      commitment: pureCircuits.ownershipCommitment(TRANSFER_IN_INDEX, REQUESTER.secretKey),
      argsHash: expect.any(Uint8Array) as Uint8Array,
    });
    expect(afterStart.Erc20Transfer_args.lookup(TRANSFER_IN_INDEX)).toEqual(TRANSFER_ARGS);

    // Step 2: flush the request.
    const flushed = (
      await contract.circuits.flushQueue(started, [
        { channel: FlushChannel.request, inIndex: TRANSFER_IN_INDEX, requestId: NO_REQUEST_ID },
        EMPTY_SLOT,
        EMPTY_SLOT,
        EMPTY_SLOT,
      ])
    ).context;
    const outIndex = pureCircuits.requestIndex(entry);
    const afterFlush = ledger(flushed.callContext.currentQueryContext.state);
    expect(afterFlush.inputRequestBuffer.isEmpty()).toBe(true);
    expect(afterFlush.outputRequestBuffer.lookup(outIndex)).toEqual({
      entry,
      lastSeen: CONFIGURED_LAST_SEEN,
    });
    expect(afterFlush.contractAccountNonce).toBe(0n);

    // Step 3: send, notifying the Signet signer.
    const sent = await contract.circuits.sendErc20Transfer(flushed, outIndex, TRANSFER_KEY_PATH);
    const requestId = sent.result;
    const afterSend = ledger(sent.context.callContext.currentQueryContext.state);
    expect(afterSend.evictionMap.lookup(requestId)).toEqual(outIndex);
    expect(afterSend.sentRequestIds.lookup(outIndex)).toEqual(requestId);
    const request = afterSend.Erc20Transfer_requests.lookup(requestId);
    expect(request.path).toEqual(TRANSFER_KEY_PATH);
    expect(request.txParams).toEqual({
      chainId: 31337n,
      nonce: EVM_NONCE,
      maxPriorityFeePerGas: GAS.maxPriorityFeePerGas,
      maxFeePerGas: GAS.maxFeePerGas,
      gasLimit: GAS.gasLimit,
      to: TRANSFER_ARGS.token,
      value: 0n,
      calldata: {
        is_some: true,
        value: {
          selector: Uint8Array.from([0xa9, 0x05, 0x9c, 0xbb]),
          noWords: 2n,
          words: [evmAddressAbiWord(TRANSFER_ARGS.recipient), numericAbiWord(TRANSFER_ARGS.amount)],
        },
      },
      accessListEntryCount: 0n,
      accessList: [],
    });
    const [notification] = decodeSignetLogEvents(sent.context.events, SIGNET_ADDRESS);
    expect(notification?.name).toBe(SignetEventName.SignBidirectionalEvent);
    const post = decodeSignBidirectionalEventNotificationPayload(
      notification?.payload ?? NO_REQUEST_ID,
    );
    expect(post.requestId).toEqual(requestId);
    expect(decodeSignBidirectionalNotification(post.event)).toEqual({
      version: 1,
      callerAddress: CONTRACT_ADDRESS,
      requestsPath: ERC20_TRANSFER_REQUESTS_PATH,
    });
    expect(
      lookupSignetRequestAt(
        sent.context.callContext.currentQueryContext.state,
        CONTRACT_ADDRESS,
        ERC20_TRANSFER_REQUESTS_PATH,
        requestIdHex(requestId),
      ),
    ).toEqual(request);

    // Step 4: queue a genuinely signed attestation.
    const queued = (
      await contract.circuits.queueAttestation(
        sent.context,
        respondBidirectionalEventToCircuitInput(
          attestRespondBidirectional(
            {
              requestId,
              blockHeight: ATTESTED_HEIGHT,
              outputKind: OutputKind.executed,
              serializedOutput: OUTPUT_SUCCESS,
            },
            MPC_RESPONSE_SECRET,
          ),
        ),
      )
    ).context;
    const record = {
      blockHeight: ATTESTED_HEIGHT,
      outputKind: OutputKind.executed,
      serializedOutputLength: 1n,
      outputHash: calculateAttestedOutputHash(OUTPUT_SUCCESS),
    };
    expect(
      ledger(queued.callContext.currentQueryContext.state).inputAttestationBuffer.lookup(requestId),
    ).toEqual(record);

    // Step 5: flush the attestation.
    const attestationFlushed = (
      await contract.circuits.flushQueue(queued, [
        { channel: FlushChannel.attestation, inIndex: 0n, requestId },
        EMPTY_SLOT,
        EMPTY_SLOT,
        EMPTY_SLOT,
      ])
    ).context;
    const afterAttestationFlush = ledger(attestationFlushed.callContext.currentQueryContext.state);
    expect(afterAttestationFlush.inputAttestationBuffer.isEmpty()).toBe(true);
    expect(afterAttestationFlush.outputAttestationBuffer.lookup(requestId)).toEqual(record);
    expect(afterAttestationFlush.globalLastSeen).toBe(ATTESTED_HEIGHT);

    // Step 6: settle.
    const settled = (
      await contract.circuits.settleErc20Transfer(attestationFlushed, requestId, OUTPUT_SUCCESS)
    ).context;
    const afterSettle = ledger(settled.callContext.currentQueryContext.state);
    expect(afterSettle.transferredAmounts.lookup(requestId)).toBe(TRANSFER_ARGS.amount);
    expect(afterSettle.outputRequestBuffer.isEmpty()).toBe(true);
    expect(afterSettle.outputAttestationBuffer.isEmpty()).toBe(true);
    expect(afterSettle.evictionMap.isEmpty()).toBe(true);
    expect(afterSettle.sentRequestIds.isEmpty()).toBe(true);
    expect(afterSettle.Erc20Transfer_requests.isEmpty()).toBe(true);
    expect(afterSettle.Erc20Transfer_args.isEmpty()).toBe(true);
  });
});

describe("SetFlag: a contract-signed request through the six steps", () => {
  it("takes the contract account's nonce at its flush and settles a failed outcome", async () => {
    const initialised = await deployInitialised();

    // Step 1: start. The nonce stays 0 until the flush assigns one.
    const started = (
      await contract.circuits.startSetFlag(initialised, SET_FLAG_IN_INDEX, SET_FLAG_ARGS)
    ).context;
    const afterStart = ledger(started.callContext.currentQueryContext.state);
    expect(afterStart.inputRequestBuffer.lookup(SET_FLAG_IN_INDEX)).toMatchObject({
      action: Action.setFlag,
      useNextContractAccountNonce: true,
      nonce: 0n,
    });
    expect(afterStart.SetFlag_args.lookup(SET_FLAG_IN_INDEX)).toEqual(SET_FLAG_ARGS);

    // Step 2: flush the request, which takes contractAccountNonce 0 and advances it.
    const flushed = (
      await contract.circuits.flushQueue(started, [
        { channel: FlushChannel.request, inIndex: SET_FLAG_IN_INDEX, requestId: NO_REQUEST_ID },
        EMPTY_SLOT,
        EMPTY_SLOT,
        EMPTY_SLOT,
      ])
    ).context;
    const afterFlush = ledger(flushed.callContext.currentQueryContext.state);
    expect(afterFlush.contractAccountNonce).toBe(1n);
    const outIndex = flushedRequestIndex(afterFlush, Action.setFlag, SET_FLAG_IN_INDEX);
    const { entry } = afterFlush.outputRequestBuffer.lookup(outIndex);
    expect(entry).toMatchObject({ action: Action.setFlag, nonce: 0n });
    expect(outIndex).toEqual(pureCircuits.requestIndex(entry));

    // Step 3: send.
    const sent = await contract.circuits.sendSetFlag(flushed, outIndex);
    const requestId = sent.result;
    const request = ledger(
      sent.context.callContext.currentQueryContext.state,
    ).SetFlag_requests.lookup(requestId);
    expect(request.path).toEqual(asciiPadded("contract", 32));
    expect(request.txParams.nonce).toBe(0n);
    expect(request.txParams.to).toEqual(SET_FLAG_ARGS.target);
    expect(request.txParams.calldata).toEqual({
      is_some: true,
      value: {
        selector: Uint8Array.from([0x39, 0x27, 0xf6, 0xaf]),
        noWords: 1n,
        words: [boolAbiWord(true)],
      },
    });
    const [notification] = decodeSignetLogEvents(sent.context.events, SIGNET_ADDRESS);
    const post = decodeSignBidirectionalEventNotificationPayload(
      notification?.payload ?? NO_REQUEST_ID,
    );
    expect(post.requestId).toEqual(requestId);
    expect(decodeSignBidirectionalNotification(post.event).requestsPath).toEqual(
      SET_FLAG_REQUESTS_PATH,
    );
    const { requestsIndex } = readSignetRequestsLedgerFromState(
      sent.context.callContext.currentQueryContext.state,
      SET_FLAG_REQUESTS_PATH,
    );
    expect(requestsIndex.get(requestIdHex(requestId))).toEqual(request);

    // Steps 4 and 5: queue and flush a failed attestation over the empty output.
    const queued = (
      await contract.circuits.queueAttestation(
        sent.context,
        respondBidirectionalEventToCircuitInput(
          attestRespondBidirectional(
            {
              requestId,
              blockHeight: ATTESTED_HEIGHT,
              outputKind: OutputKind.failed,
              serializedOutput: OUTPUT_EMPTY,
            },
            MPC_RESPONSE_SECRET,
          ),
        ),
      )
    ).context;
    const attestationFlushed = (
      await contract.circuits.flushQueue(queued, [
        { channel: FlushChannel.attestation, inIndex: 0n, requestId },
        EMPTY_SLOT,
        EMPTY_SLOT,
        EMPTY_SLOT,
      ])
    ).context;

    // Step 6: settle.
    const settled = (await contract.circuits.settleSetFlag(attestationFlushed, requestId)).context;
    const afterSettle = ledger(settled.callContext.currentQueryContext.state);
    expect(afterSettle.setFlagOutcomes.lookup(requestId)).toBe(OutputKind.failed);
    expect(afterSettle.outputRequestBuffer.isEmpty()).toBe(true);
    expect(afterSettle.SetFlag_requests.isEmpty()).toBe(true);
    expect(afterSettle.SetFlag_args.isEmpty()).toBe(true);
    expect(afterSettle.contractAccountNonce).toBe(1n);
  });

  it("gives each flushed contract-signed request the next nonce", async () => {
    const started = (
      await contract.circuits.startSetFlag(
        (await contract.circuits.startSetFlag(await deployInitialised(), 1n, SET_FLAG_ARGS))
          .context,
        2n,
        SET_FLAG_ARGS,
      )
    ).context;
    const flushed = (
      await contract.circuits.flushQueue(started, [
        { channel: FlushChannel.request, inIndex: 2n, requestId: NO_REQUEST_ID },
        { channel: FlushChannel.request, inIndex: 1n, requestId: NO_REQUEST_ID },
        EMPTY_SLOT,
        EMPTY_SLOT,
      ])
    ).context;
    const afterFlush = ledger(flushed.callContext.currentQueryContext.state);
    const nonces = [...afterFlush.outputRequestBuffer].map(([, { entry }]): [bigint, bigint] => [
      entry.inIndex,
      entry.nonce,
    ]);
    expect(new Map(nonces)).toEqual(
      new Map([
        [2n, 0n],
        [1n, 1n],
      ]),
    );
    expect(afterFlush.contractAccountNonce).toBe(2n);
  });
});

describe("module instances", () => {
  it("keep their requests and arguments apart", async () => {
    const transfer = await transferSent();
    const setFlag = await setFlagSent(transfer.ctx);
    const state = setFlag.ctx.callContext.currentQueryContext.state;
    const afterBoth = ledger(state);

    expect([...afterBoth.Erc20Transfer_requests].map(([id]) => id)).toEqual([transfer.requestId]);
    expect([...afterBoth.SetFlag_requests].map(([id]) => id)).toEqual([setFlag.requestId]);
    expect([...afterBoth.Erc20Transfer_args]).toEqual([[TRANSFER_IN_INDEX, TRANSFER_ARGS]]);
    expect([...afterBoth.SetFlag_args]).toEqual([[SET_FLAG_IN_INDEX, SET_FLAG_ARGS]]);
    expect([
      ...readSignetRequestsLedgerFromState(
        state,
        ERC20_TRANSFER_REQUESTS_PATH,
      ).requestsIndex.keys(),
    ]).toEqual([requestIdHex(transfer.requestId)]);
    expect([
      ...readSignetRequestsLedgerFromState(state, SET_FLAG_REQUESTS_PATH).requestsIndex.keys(),
    ]).toEqual([requestIdHex(setFlag.requestId)]);
  });

  it("share one queue: both requests sit in the one output buffer", async () => {
    const transfer = await transferSent();
    const setFlag = await setFlagSent(transfer.ctx);
    const afterBoth = ledger(setFlag.ctx.callContext.currentQueryContext.state);

    expect(afterBoth.outputRequestBuffer.size()).toBe(2n);
    expect(afterBoth.evictionMap.lookup(transfer.requestId)).toEqual(transfer.outIndex);
    expect(afterBoth.evictionMap.lookup(setFlag.requestId)).toEqual(setFlag.outIndex);
  });
});

describe("refusals", () => {
  it.each([
    {
      name: "the same action reusing an input index",
      act: (ctx: CircuitContext<RequesterPrivateState>) =>
        contract.circuits.startErc20Transfer(ctx, TRANSFER_IN_INDEX, EVM_NONCE + 1n, TRANSFER_ARGS),
    },
    {
      name: "another action reusing an input index",
      act: (ctx: CircuitContext<RequesterPrivateState>) =>
        contract.circuits.startSetFlag(ctx, TRANSFER_IN_INDEX, SET_FLAG_ARGS),
    },
  ])("refuses $name while a request is queued under it", async ({ act }) => {
    const started = (
      await contract.circuits.startErc20Transfer(
        await deployInitialised(),
        TRANSFER_IN_INDEX,
        EVM_NONCE,
        TRANSFER_ARGS,
      )
    ).context;
    await expect(act(started)).rejects.toThrow(/Index already in use/);
  });

  it("refuses an identical request while its twin is open, and movableFlushItems leaves it out", async () => {
    const { ctx } = await transferSent();
    const twinStarted = (
      await contract.circuits.startErc20Transfer(ctx, 3_003n, EVM_NONCE, TRANSFER_ARGS)
    ).context;

    expect(
      movableFlushItems(ledger(twinStarted.callContext.currentQueryContext.state), 4, pureCircuits),
    ).toEqual({ inIndexes: [], requestIds: [] });
    await expect(
      contract.circuits.flushQueue(twinStarted, [
        { channel: FlushChannel.request, inIndex: 3_003n, requestId: NO_REQUEST_ID },
        EMPTY_SLOT,
        EMPTY_SLOT,
        EMPTY_SLOT,
      ]),
    ).rejects.toThrow(/Identical request open/);
  });

  it.each([
    { name: "the same transaction", keyPath: TRANSFER_KEY_PATH },
    { name: "a transaction under another key path", keyPath: asciiPadded("other", 32) },
  ])("refuses a second send of the same flushed request as $name", async ({ keyPath }) => {
    const { ctx, outIndex } = await transferSent();
    await expect(contract.circuits.sendErc20Transfer(ctx, outIndex, keyPath)).rejects.toThrow(
      /Request already sent/,
    );
  });

  it("refuses to send a flushed request through another action's send circuit", async () => {
    const { ctx } = await transferSent();
    const started = (await contract.circuits.startSetFlag(ctx, SET_FLAG_IN_INDEX, SET_FLAG_ARGS))
      .context;
    const flushed = (
      await contract.circuits.flushQueue(started, [
        { channel: FlushChannel.request, inIndex: SET_FLAG_IN_INDEX, requestId: NO_REQUEST_ID },
        EMPTY_SLOT,
        EMPTY_SLOT,
        EMPTY_SLOT,
      ])
    ).context;
    const setFlagOutIndex = flushedRequestIndex(
      ledger(flushed.callContext.currentQueryContext.state),
      Action.setFlag,
      SET_FLAG_IN_INDEX,
    );
    await expect(
      contract.circuits.sendErc20Transfer(flushed, setFlagOutIndex, TRANSFER_KEY_PATH),
    ).rejects.toThrow(/Wrong action/);
  });

  it.each([
    {
      name: "an attestation from the height the request was flushed at",
      blockHeight: CONFIGURED_LAST_SEEN,
      secretKey: MPC_RESPONSE_SECRET,
      error: /Stale attestation/,
    },
    {
      name: "an attestation signed by another key",
      blockHeight: ATTESTED_HEIGHT,
      secretKey: IMPOSTER_SECRET,
      error: /Invalid attestation signature/,
    },
  ])("refuses to queue $name", async ({ blockHeight, secretKey, error }) => {
    const { ctx, requestId } = await transferSent();
    await expect(
      contract.circuits.queueAttestation(
        ctx,
        respondBidirectionalEventToCircuitInput(
          attestRespondBidirectional(
            {
              requestId,
              blockHeight,
              outputKind: OutputKind.executed,
              serializedOutput: OUTPUT_SUCCESS,
            },
            secretKey,
          ),
        ),
      ),
    ).rejects.toThrow(error);
  });

  describe("settle, with the transfer's executed attestation flushed", () => {
    const attestationFlushed = async () => {
      const { ctx, requestId } = await transferSent();
      const queued = (
        await contract.circuits.queueAttestation(
          ctx,
          respondBidirectionalEventToCircuitInput(
            attestRespondBidirectional(
              {
                requestId,
                blockHeight: ATTESTED_HEIGHT,
                outputKind: OutputKind.executed,
                serializedOutput: OUTPUT_SUCCESS,
              },
              MPC_RESPONSE_SECRET,
            ),
          ),
        )
      ).context;
      const flushed = (
        await contract.circuits.flushQueue(queued, [
          { channel: FlushChannel.attestation, inIndex: 0n, requestId },
          EMPTY_SLOT,
          EMPTY_SLOT,
          EMPTY_SLOT,
        ])
      ).context;
      return { ctx: flushed, requestId };
    };

    it("refuses a caller other than the requester", async () => {
      const { ctx, requestId } = await attestationFlushed();
      await expect(
        contract.circuits.settleErc20Transfer(
          { ...ctx, callContext: { ...ctx.callContext, currentPrivateState: NOT_THE_REQUESTER } },
          requestId,
          OUTPUT_SUCCESS,
        ),
      ).rejects.toThrow(/Not the requester/);
    });

    it("refuses another action's settle circuit", async () => {
      const { ctx, requestId } = await attestationFlushed();
      await expect(contract.circuits.settleSetFlag(ctx, requestId)).rejects.toThrow(/Wrong action/);
    });

    it("refuses an output other than the attested one", async () => {
      const { ctx, requestId } = await attestationFlushed();
      await expect(
        contract.circuits.settleErc20Transfer(ctx, requestId, Uint8Array.of(0)),
      ).rejects.toThrow(/Output does not match the attestation/);
    });

    it("clears the sent request at settle, so an identical request flushes and sends again", async () => {
      const { ctx, requestId } = await attestationFlushed();
      const settled = (await contract.circuits.settleErc20Transfer(ctx, requestId, OUTPUT_SUCCESS))
        .context;
      expect(ledger(settled.callContext.currentQueryContext.state).sentRequestIds.isEmpty()).toBe(
        true,
      );
      const twinFlushed = (
        await contract.circuits.flushQueue(
          (await contract.circuits.startErc20Transfer(settled, 3_003n, EVM_NONCE, TRANSFER_ARGS))
            .context,
          [
            { channel: FlushChannel.request, inIndex: 3_003n, requestId: NO_REQUEST_ID },
            EMPTY_SLOT,
            EMPTY_SLOT,
            EMPTY_SLOT,
          ],
        )
      ).context;
      const twinOutIndex = flushedRequestIndex(
        ledger(twinFlushed.callContext.currentQueryContext.state),
        Action.erc20Transfer,
        3_003n,
      );
      const twinSent = await contract.circuits.sendErc20Transfer(
        twinFlushed,
        twinOutIndex,
        TRANSFER_KEY_PATH,
      );
      expect(
        ledger(twinSent.context.callContext.currentQueryContext.state).sentRequestIds.lookup(
          twinOutIndex,
        ),
      ).toEqual(twinSent.result);
    });

    it("refuses a second settle of the same request", async () => {
      const { ctx, requestId } = await attestationFlushed();
      const settled = (await contract.circuits.settleErc20Transfer(ctx, requestId, OUTPUT_SUCCESS))
        .context;
      await expect(
        contract.circuits.settleErc20Transfer(settled, requestId, OUTPUT_SUCCESS),
      ).rejects.toThrow(/Request not sent/);
    });
  });

  it("refuses to settle before the attestation is flushed", async () => {
    const { ctx, requestId } = await transferSent();
    await expect(
      contract.circuits.settleErc20Transfer(ctx, requestId, OUTPUT_SUCCESS),
    ).rejects.toThrow(/Attestation not flushed/);
  });
});

describe("@sig-net/midnight queue helpers against the compiled ledger", () => {
  it("plan, build and locate a flush of one request of each nonce kind", async () => {
    const started = (
      await contract.circuits.startSetFlag(
        (
          await contract.circuits.startErc20Transfer(
            await deployInitialised(),
            TRANSFER_IN_INDEX,
            EVM_NONCE,
            TRANSFER_ARGS,
          )
        ).context,
        SET_FLAG_IN_INDEX,
        SET_FLAG_ARGS,
      )
    ).context;
    const queued = ledger(started.callContext.currentQueryContext.state);
    const transferOutIndex = queuedRequestIndex(queued, TRANSFER_IN_INDEX, pureCircuits);
    const items = movableFlushItems(queued, 4, pureCircuits);
    // Ledger order is the map's own, not insertion order.
    expect(new Set(items.inIndexes)).toEqual(new Set([TRANSFER_IN_INDEX, SET_FLAG_IN_INDEX]));
    expect(items.requestIds).toEqual([]);

    const flushed = (
      await contract.circuits.flushQueue(started, flushSlots(4, FlushChannel, items))
    ).context;
    const open = ledger(flushed.callContext.currentQueryContext.state);
    expect(flushedRequestIndex(open, Action.erc20Transfer, TRANSFER_IN_INDEX)).toEqual(
      transferOutIndex,
    );
    expect(
      open.outputRequestBuffer.lookup(flushedRequestIndex(open, Action.setFlag, SET_FLAG_IN_INDEX))
        .entry.inIndex,
    ).toBe(SET_FLAG_IN_INDEX);
  });
});

describe("pure circuits", () => {
  it.each([
    { outputKind: OutputKind.executed, refunds: false },
    { outputKind: OutputKind.failed, refunds: true },
    { outputKind: OutputKind.unviable, refunds: true },
  ])("outcomeRefunds($outputKind) is $refunds", ({ outputKind, refunds }) => {
    expect(pureCircuits.outcomeRefunds(outputKind)).toBe(refunds);
  });

  it("requestIndex ignores the commitment and the input index: twins share an index", () => {
    const entry = {
      action: Action.erc20Transfer,
      useNextContractAccountNonce: false,
      nonce: EVM_NONCE,
      inIndex: 1n,
      commitment: bytes(32, 0x01),
      argsHash: bytes(32, 0x02),
    };
    expect(
      bytesToHex(pureCircuits.requestIndex({ ...entry, inIndex: 2n, commitment: bytes(32, 0x03) })),
    ).toBe(bytesToHex(pureCircuits.requestIndex(entry)));
    expect(bytesToHex(pureCircuits.requestIndex({ ...entry, nonce: EVM_NONCE + 1n }))).not.toBe(
      bytesToHex(pureCircuits.requestIndex(entry)),
    );
  });
});
