# Sig Network Midnight Integration

> **Bringing Night Mode to other blockchains.** This integration lets a Midnight contract drive transactions on foreign chains through the Sig Network MPC, so applications keep Midnight's privacy while acting anywhere else.

This project integrates with the Midnight Network.

The [Sig Network](https://sig.network) [Distributed MPC](https://github.com/sig-net/mpc) integration for the [Midnight Blockchain](https://midnight.network) allows contracts on Midnight to execute arbitrary transactions on foreign blockchains.

> ## 🚧 Under Construction 🚧
>
> This Integration is still Under Construction.
> Use at your own risk and expect rapid iteration.

It achieves this by exposing the MPC's [sign bidirectional flow](#sign-bidirectional-protocol-flow) to contracts on Midnight.

This repository contains the pieces that make that flow available on Midnight:
- [Client-agnostic Compact and TS SDK](./packages/signet-midnight/README.md)
  - For Midnight Contract and dApp builders to integrate with Sig Network
  - Located in `packages/signet-midnight`
- [Sig Network Signer Contract](./packages/signet-signer/README.md)
  - The protocol contract that integrating Midnight contracts communicate with via cross contract call
  - Located in `packages/signet-signer`
- [Sig Network Responder Contract](./packages/signet-responder/README.md)
  - The contract the MPC posts its responses to: its `respond` and `respondBidirectional` circuits, proven with MinoCrab-compiled circuits
  - Located in `packages/signet-responder`
- Two test caller contracts: one exercises the protocol end to end, the other is a simulator-only fixture for the chunked ledger layout
  - Located in `packages/test-caller-contract` & `packages/test-caller-contract-20-field`

Example applications built on this integration (such as an ERC20 cross chain vault demo) live in a separate repository [`sig-net/midnight-examples`](https://github.com/sig-net/midnight-examples).

Read more about the [Sign Bidirectional Protocol Flow](#sign-bidirectional-protocol-flow), or jump straight to the [Integrator Guide](#integrator-guide) or the [Contributor Guide](#contributor-guide) depending on your goal. The [Prerequisites](#prerequisites) are relevant to both.

# Sign Bidirectional Protocol Flow

This Sig Network Protocol Flow brings foreign blockchain assets and functionality to contracts on Midnight. Contracts record signature requests that the Sig Network MPC signs. dApps relay signed transactions to foreign chains and the MPC attests their execution outcomes back to Midnight. Then contracts complete cross chain interactions with in-circuit validation of the MPC foreign execution attestation.

The protocol is best understood in 5 steps:

![The sign bidirectional protocol flow: five steps between a dApp, contracts on Midnight, the Sig Network MPC and a foreign blockchain](./docs/sign-bidirectional-flow.drawio.png)

- **1.** A user interacts with a dApp, which starts a cross chain interaction by calling a circuit on a contract on Midnight that has integrated with Sig Network.
   - The integrating contract constructs a **[SignBidirectionalEventV1](./packages/signet-midnight/src/Signet.compact#L92)** (aka. signature request) which it stores in its ledger's **[SignBidirectionalEventMapV1](./packages/signet-midnight/src/Signet.compact#L242)** against the associated **[RequestId](./packages/signet-midnight/src/Signet.compact#L206)** (hash of the request's keyVersion, sender, path, algo, txParamType, txParamsDigest and executionDest). The **SignBidirectionalEvent** contains the fields of a transaction destined for a foreign blockchain, as well as a path property which the Sig Network Distributed MPC uses to derive a **Request Signing Key** to sign the transaction (see [Derived Keys](#derived-keys) for more on this key).
   - Then the integrating contract performs a cross contract call to the [`signBidirectional`](./packages/signet-signer/src/signet-signer.compact#L30) circuit on the [**Sig Network Signer** contract](./packages/signet-signer/src/signet-signer.compact) which emits a `SignBidirectionalEvent` contract event carrying the [**SignBidirectionalEventNotification**](./packages/signet-midnight/src/Signet.compact#L263). The **SignBidirectionalEventNotification** carries the address of the integrating client contract and the ledger location of its request map, and the **RequestId** travels beside it as `signBidirectional`'s first argument, so the emitted event gives the MPC everything it needs to find the stored **SignBidirectionalEvent** signature request.
- **2.** The MPC network, watching for events on the Signer contract, picks up the emitted `SignBidirectionalEvent` contract event, which carries the **SignBidirectionalEventNotification**, and honours the signature request it points to.
  - The MPC verifies the notification before honouring it (see [Sign Bidirectional Event Discovery & Verification](#sign-bidirectional-event-discovery--verification)).
  - The MPC uses the information in the event to find and read the addressed **SignBidirectionalEvent** signature request that the identified Integrating Client Contract stored in its state in step **1.**.
  - It honours the request by constructing the contained foreign blockchain transaction and signing it with the associated **Request Signing Key**, derived for that contract and the path of the signature request.
  - The signature is then made available on Midnight with the MPC calling the [`respond`](./packages/signet-responder/src/signet-responder.compact#L27) circuit on the [**Sig Network Responder** contract](./packages/signet-responder/src/signet-responder.compact), emitting a **[SignatureRespondedEventV1](./packages/signet-midnight/src/Signet.compact#L327)**.
- **3.** The integrating dApp, watching for events on the Responder contract, picks up the emitted **SignatureRespondedEvent** and relays the fully signed transaction to the foreign chain.
  - The dApp verifies the posted MPC signature is by the requested signer (i.e. the **Request Signing Key**) and uses it to construct the fully signed foreign blockchain transaction.
  - Acting as the relayer, the dApp then submits the signed transaction to the foreign chain for execution.
  - **Note:** The MPC never broadcasts. Broadcasting is the dApp's responsibility.
- **4.** The MPC network observes the outcome of the signed transaction in final blocks of the foreign blockchain and posts an attestation thereof back to Midnight.
  - The MPC network, watching final blocks on the foreign blockchain, looks for the execution of the transaction signed in step **2.**, and of any other signet request's transaction from the same account with the same nonce.
  - It determines three facts about the execution, all of which it attests:
    - **`outputKind`**: the MPC's verdict, one of:
      - `executed`: the transaction was finalised and succeeded.
      - `failed`: the transaction was finalised and reverted.
      - `unviable`: the transaction can never execute, because a finalised transaction of another request from the same account took its nonce, or, for a Tron request, because its expiration window closed without the transaction landing in a final block.
    - **`blockHeight`**: the height of the finalised target-chain block that settled the verdict, in that chain's own numbering (a slot on Solana).
    - **`serializedOutput`**: only present under `executed`. The MPC extracts the output of the transaction execution (if any) and decodes it using the `outputDeserializationSchema` given in the **SignBidirectionalEvent** from step **2.**. It maps the decoded values to Compact-compatible types and serialises them in Midnight's own serialisation, the bytes Compact's `serialize<T, N>` writes: two version bytes, then the values. The integrating contract passes the result unchanged to Compact's built-in `deserialize<T, N>(...)`. See [Output Recovery and Serialisation](#output-recovery-and-serialisation) for detail. Under `failed` and `unviable` the output is empty (zero bytes).
  - The MPC creates the attestation as the ECDSA signature over the **attestation digest**, signed with the integrating contract's own **Response Signing Key** (see [Derived Keys](#derived-keys)). The digest is `upgradeFromTransient(transientHash([HashDomain.attestationDigest, requestId, blockHeight, outputKind, serializedOutputLength, outputHash]))`, where `outputHash = upgradeFromTransient(transientHash([HashDomain.attestedOutput, serializedOutput]))` (see [`calculateSignetAttestationDigestV1`](./packages/signet-midnight/src/Signet.compact#L408) and [`calculateAttestedOutputHashV1`](./packages/signet-midnight/src/Signet.compact#L396)). The digest's inputs are fixed-width, so a reader checks the signature from the event alone. The output hash does not commit to the output's width, so the digest commits to it beside the hash.
  - The output attestation is then made available on Midnight with the MPC calling the [`respondBidirectional`](./packages/signet-responder/src/signet-responder.compact#L54) circuit on the **Sig Network Responder**, emitting a **[RespondBidirectionalEventV1](./packages/signet-midnight/src/Signet.compact#L352)**. The output itself never travels on chain: the event carries the request id, the attested block height, the output kind, the output's byte width, the output hash, the attestation digest and the attesting signature.
- **5.** The integrating dApp collects the execution output and its attestation and submits both back to the integrating contract, completing the cross chain interaction.
  - The dApp extracts the posted output attestation from the emitted **RespondBidirectionalEvent**.
  - It then reconstructs the exact serialised output the MPC attested, mirroring step **4.**:
    - **`executed`:** the dApp obtains the actual execution output off chain (see [Output Recovery and Serialisation](#output-recovery-and-serialisation): it broadcast the transaction in step **3.**, so it can read the result) and serialises it exactly as the MPC did in step **4.**, running the same rule ([`executedEvmRespondOutput`](./packages/signet-midnight/src/abi-serde.ts) for an EVM chain), so the bytes match the attested ones byte for byte.
    - **`failed` or `unviable`:** there is no output to obtain, and the serialised output is empty, exactly as in step **4.**.
  - It submits the attestation and the reconstructed serialised output to a completing circuit on the integrating contract, which checks the output bytes against the posted width and output hash, recomputes the attestation digest, requires the posted digest to equal it and verifies the MPC's signature in-circuit via [`verifyRespondBidirectionalEventV1`](./packages/signet-midnight/src/Signet.compact#L489) against the response key the contract pinned after deploy (see [Derived Keys](#derived-keys)). All three kinds verify identically, since step **4.** attests each with the same digest construction and key.
  - The completing circuit settles on the verified `outputKind`: under `executed` the output bytes are the foreign call's return data, decoded and serialised with their version bytes (the two version bytes alone when the call returns nothing), to be passed unchanged to `deserialize<T, N>(...)` in-circuit, and under `failed` (the foreign transaction reverted) or `unviable` (it can never execute) the output is empty. The kind is inside the signed digest, so a post cannot present a failure as a success or a success as a failure: see [Handling Failure](#handling-failure).

## Output Recovery and Serialisation

Step **5.** needs the exact serialised output the MPC attested. The MPC extracts the output, deserialises it and serialises it again before attesting it. Clients must reproduce those bytes exactly.

```text
Output extracted → Deserialised → Serialised → Attested
```

The serialised output itself does not travel on chain: the **RespondBidirectionalEvent** carries its byte width and hash, which the attestation digest covers, but never the bytes.

### Recovery and deserialisation

How the MPC and clients recover the output, and how they decode it, is specific to the execution chain.

The recovery method employed for each supported chain:

| Execution chain | Recovery method | SDK helper |
| --- | --- | --- |
| Ethereum | `debug_traceTransaction` RPC call (callTracer, top call frame) | [`evmTraceOutputFromCallFrame`](./packages/signet-midnight/src/abi-serde.ts) |
| Tron | `/walletsolidity/gettransactioninfobyid` (the receipt's `contractResult[0]`) | [`evmTraceOutputFromTronReceipt`](./packages/signet-midnight/src/abi-serde.ts) |

The MPC deserialises the recovered output using the `outputDeserializationSchema` the client contract provided in its `SignBidirectionalEventV1`. The encoding that schema describes is also chain-specific, so the schema must be written for the chain the transaction executes on.

The encoding employed for each supported chain:

| Execution chain | Encoding |
| --- | --- |
| Ethereum | ABI |
| Tron | ABI |

### Serialisation for attestation

After recovering and deserialising the execution output, the MPC maps the decoded values to a subset of supported Compact types, then serialises them as Compact's `serialize<T, N>` does, with `T` the struct derived from that mapping: two version bytes (major and minor, both 0), then each field at its width. The attested output is those bytes, and a contract passes them unchanged to the Compact standard library's `deserialize<T, N>(...)`, with `N` the two version bytes plus the fields' widths. The MPC signs the format the compiler reads, version bytes included, so a contract decodes the attested output with the standard library alone and no circuit reshapes the bytes before decoding.

The schema and the return data must agree. The schema must be empty for an execution that returns no data (a plain transfer, or a contract call without return data), and the attested output is then the two version bytes alone: the serialisation of a value with no fields, so the MPC serialises every executed call by the same rule. Otherwise the return data must be canonical ABI: whole words, `bool` 0 or 1, zero high bytes on `address`, zero padding after `bytesN`. Extra trailing words are ignored. Any mismatch is refused and the request stays unanswered. Under `failed` and `unviable` the output is empty, zero bytes, because those outcomes carry no value and nothing deserialises them. A settle circuit routes on the verified `outputKind`, never on the width.

The supported types and their mappings are specific to the execution chain. The following lists are exhaustive.

#### Ethereum → Compact

The MPC and SDKs enforce that every field in the schema is a valid Solidity identifier: i.e. matching `[A-Za-z_$][A-Za-z0-9_$]*`. In addition the name `__proto__` is not allowed, and names must be unique within the schema. Finally each field's type is an ABI type string, matched literally against the table below: `uint256`, never `uint`.

The on-chain bytes must be canonical: `[{"name":"...","type":"..."},...]` with no whitespace, no other keys and no escapes, as produced by `canonicalSchemaText` in `@sig-net/midnight` (the [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785) encoding of those two-key objects), then NUL-padded to the field width. An empty schema is `[]` or all NUL. Anything else is dropped.

| ABI type | Compact type | Comment |
| --- | --- | --- |
| `uint256` | `Bytes<32>` | The value as 32 little-endian bytes, the byte order of every Compact integer (the ABI wire word reversed). To use it as a number, narrow it in-circuit with this SDK's `checkedTruncationU128(x: Bytes<32>): Uint<128>`, which aborts unless the high 16 bytes are zero. |
| `bool` | `Boolean` | Equivalent. |
| `address` | `Bytes<20>` | The 20 address bytes in wire order. |
| `bytesN` | `Bytes<N>` | Fixed lengths only. |

> **⚠️ No other types are supported.** The MPC drops a request if any type in its output schema is absent from the table above, or if any field lacks a valid field name as defined above.

Smaller unsigned integers need no entry of their own: Solidity returns a `uint8` or a `uint128` as one 32-byte word with zero high bytes, so declare the field as `uint256` and read it the same way. Signed integers are not supported: a negative value reads as a large `uint256`.

### Obtaining the output: your own node or the MPC cache

Getting the output yourself is the most trustless route: the dApp broadcast the transaction in step **3.**, so it can read the result from a node of its own choosing, with no third party in the loop.

A Sig Network MPC node _may_ also publish the attested bytes into a cache. MPC nodes read the output to attest it and can be configured to upload it to a public bucket. If configured to do this, then BEFORE the attestation is posted to chain the serialised output is written to an object at the path `<prefix>/<networkId>/<signerContractAddress>/<requestId>.bin`.

Hosted EVM providers often gate `debug_traceTransaction` behind a paid tier. An application without one may read the attested bytes from the cache this package publishes for its network:

- [`MpcOutputCacheReader`](./packages/signet-midnight/src/mpc-output-cache.ts) is the client. Construct it with the network id and the signet signer address. The cache URL defaults to the one [`getMpcOutputCacheUrl`](./packages/signet-midnight/src/constants.ts) publishes for that network.
- `fetchSerializedOutput(requestId)` returns the attested bytes. It returns `undefined` while the bytes are not in the cache (the MPC may not have written them yet, or may not write them at all, since the cache is optional), so poll it beside the attestation events.
- The local fakenet responder simulates the same bucket on port 3040 under the prefix `v1/fakenet`. Pass `cacheUrl: "http://127.0.0.1:3040/v1/fakenet"` and the same reader works against the local stack.

Whichever route supplies it, the serialised output is UNTRUSTED until step **5.**'s in-circuit verification checks it against the attested width and hash: a wrong or forged output merely fails to verify.

## Sign Bidirectional Event Discovery & Verification

The MPC receives notification of pending **SignBidirectionalEvent** signature requests via `SignBidirectionalEvent` contract events emitted by the Sig Network Signer contract, each carrying a versioned **SignBidirectionalEventNotification**. The v1 payload of this notification contains:
- `callerAddress` to locate the caller contract
- `requestsPathDepth` and `requestsPath` to locate the `signBidirectionalEventMap` in its ledger storage (see [The Request Map's Ledger-Tree Path](#the-request-maps-ledger-tree-path)).

The **RequestId** itself is not part of the payload: it is `signBidirectional`'s own first argument, disclosed in the same emitted event.

The MPC only generates signatures for **Verified Request Events**, which it discovers as follows:
- it picks up a notification event emitted by the Sig Network Signer contract
- it confirms the notification event was emitted by a cross contract invocation of the `signBidirectional` circuit (direct invocations outside cross contract calls are ignored)
- it confirms the cross contract caller address equals the `callerAddress` in the notification
- it reads the `SignBidirectionalEvent` from ledger state at the `callerAddress`
- it confirms the `sender` in the `SignBidirectionalEvent` matches the `callerAddress` from the notification (`sender` is data the storing contract chose, and it names the contract whose keys are derived, so a record read from any other contract is not that contract's request)
- it confirms the read `SignBidirectionalEvent`'s request-id preimage fields (keyVersion, sender, path, algo, txParamType, txParamsDigest and executionDest, so neither schema and no reserved parameter) hash back to the notified **RequestId**

If any of these checks fail the request is dropped silently.

> **⚠️ Partially Successful Transactions.** Midnight applies a transaction's [guaranteed section](https://docs.midnight.network/concepts/how-midnight-works/semantics#transaction-fallibility) first, then each fallible segment separately. A fallible segment that fails rolls back alone, and the transaction is then partially successful (`TxPartialSuccess`).
>
> The MPC reads partially successful transactions too, but the Midnight node does not report which segments rolled back. So a notification from a fallible segment of such a transaction is signed only if the request is new in that block: absent from the caller contract's request map at the block before and present at that block. Notifications from the guaranteed section, or from a fully applied transaction (`TxApplied`), need only the checks above.
>
> What this means for the caller contract:
> - Store each request in the same circuit that notifies the MPC of it (step **1.** of [Runtime](#runtime)). The check compares blocks, not segments: a request stored in a block without a notification is signed if a rolled-back notification naming it appears in the same block.
> - A notification from a fallible segment of a partially successful transaction is dropped if the request map already held the request at the block before. Two examples are a retry in a later block, and a request removed (step **5.**) and stored again with the same request id within one block. Send such a notification from the guaranteed section, or from a transaction that applies in full.

## Derived Keys

Every key the MPC uses is derived for the **requesting contract** and a **path**. There are two kinds: the *request signing key*, whose path each contract chooses, and the *response signing key*, whose path is fixed by the protocol. Both key derivations are **scoped by the address** of the requesting contract.

### Request Signing Key

The key the MPC signs requested foreign transactions with:

`requestSigningKey = f(mpcRootKey, keyVersion, "bidirectional", caip2ChainId, contractAddress, hex::encode(path))`

The path is 32 opaque bytes of the contract's choosing (e.g. a fixed literal for a contract-owned account like "vault" or a hash of a caller's secret for per-user accounts). There are no format requirements. **CRITICAL:** the MPC renders the path as `hex::encode(path)` before it derives the key: lowercase hex of the full 32 bytes, no trimming, no `0x` prefix. The contract address is always part of the derivation, so no contract can reach another contract's derived keys.

### Response Key

The key the MPC signs remote execution attestations with when posting them back to Midnight:

`responseKey = f(mpcRootKey, keyVersion, "attestation", caip2ChainId, contractAddress)`

The same derivation under the `attestation` purpose and with no path, giving each contract one well-known response key. A contract pins its own response key in its ledger after deploy and verifies every response against it in-circuit (step 5 of the flow above).

> **keyVersion** is the version of the MPC's signing keys: a new version can change the MPC root key, the format of the derivation, or both. The only accepted value is `2` (`SIGNET_DEFAULT_KEY_VERSION` in `@sig-net/midnight`), the latest version the MPC supports: `constructSignBidirectionalEventV1` asserts it, as the MPC drops a request naming any other version.
>
> **caip2ChainId** is the [CAIP-2](https://chainagnostic.org/CAIPs/caip-2) id the MPC assigns to requests originating from Midnight contracts. It is the fixed literal `midnight:mainnet` (`MIDNIGHT_CAIP2_ID` in `@sig-net/midnight`) on every Midnight network, so a contract derives the same keys wherever it is deployed. The request record's `executionDest` field is a different value: the MPC's routing key for the TARGET chain (see [EVM Type 2 Transactions and ABI Calldata Words](#evm-type-2-transactions-and-abi-calldata-words)).

## Handling Failure

A failed foreign transaction (one that reverted on chain, or whose nonce another signet request's transaction consumed after this request was made) still completes the flow, through the same steps as a success: the MPC attests an **empty output** under a failure `outputKind` in step **4.**, the dApp submits it in step **5.**, and the integrating contract settles against it in-circuit.

- **The output kind is the signal.** Every attestation digest `upgradeFromTransient(transientHash([HashDomain.attestationDigest, requestId, blockHeight, outputKind, serializedOutputLength, outputHash]))` commits to the MPC's verdict, `outputKind`: `executed`, `failed` (the transaction was finalised and reverted) or `unviable` (the transaction can never execute: a finalised transaction of another request from the same account took its nonce, or a Tron request's expiration window closed without the transaction landing in a final block). The **RespondBidirectionalEvent** carries the kind beside the signature, and [`verifyRespondBidirectionalEventV1`](./packages/signet-midnight/src/Signet.compact) recomputes the digest over it, so a post cannot present a failure as a success or a success as a failure.
- **A failure's output is empty.** Under `failed` and `unviable` the serialised output is zero bytes, and the digest commits to the output's length, so an empty output never verifies over an attestation of a non-empty output. Give the failure settle circuit a `Bytes<0>` output argument and verify at width 0: `verifyRespondBidirectionalEventV1<0>(serializedOutput, respondBidirectionalEvent, mpcResponseKey)`.
- **Settlement routes on the verified kind.** After verification, assert `respondBidirectionalEvent.outputKind == OutputKind.executed` before deserialising the output, and settle a refund only under `OutputKind.failed` or `OutputKind.unviable`. Compact's fixed-width `Bytes<n>` arguments keep the two paths apart by type as well: a success attestation only type-fits the schema's width, version bytes included (2 for an empty schema), a failure only `Bytes<0>`.

# Integrator Guide

A signet-compliant client contract:

- it stores its requests in a public `SignBidirectionalEventMapV1` in its own ledger
- it pins its counterparties: the Signet signer and its own MPC response key
- it submits signature requests
- it verifies execution responses in-circuit
- it records the target-chain height known when each request is made and accepts only responses above that height

Integrating a contract on Midnight with the Sig Network MPC consists of:

- 4 once-off **setup** steps
- 5 per-request **runtime** steps that drive the full sign bidirectional flow

## Setup

Set up your contract for integration with the Sig Network MPC's sign bidirectional flow. This basic example targets one target chain, Ethereum (here on Sepolia), so it uses one `lastSeen` height. This is the highest target-chain height the contract has accepted in an attestation, initially zero, not a height supplied by the client. A contract supporting multiple target chains needs a separate `lastSeen` per chain.

> **⚠️ WARNING:** For clarity, the Setup and Runtime steps read and write `lastSeen` naively directly from the circuits every user calls. This naive approach is taken for demonstration purposes. Do not ship it: every request and every attestation reads the single `lastSeen` value, and attestations write it. On Midnight a transaction that reads a value fails if that value changes before the transaction lands, so only one attestation can be processed at a time, and every other request or attestation in flight at that moment fails and must be proven again. Under load, or against someone deliberately sending attestations as fast as they can, users' requests and attestations keep failing and may never land. Ship the buffer-and-flush pattern in [Preventing Contention on `lastSeen`](#preventing-contention-on-lastseen) instead, as the ERC20 vault example does.

1. Add the protocol library to your project:
   ```sh
   yarn add @sig-net/midnight   # or: npm install @sig-net/midnight
   ```

2. Import the Signet module at the top of your contract (resolved through `node_modules` via `COMPACT_PATH`):
   ```compact
   import "@sig-net/midnight/src/Signet";
   ```

   Then tell the compact compiler about the npm packages with its `COMPACT_PATH` environment variable at compile time:
   ```sh
   COMPACT_PATH=node_modules compact compile src/my-contract.compact src/managed/my-contract
   ```

   The Compact toolchain requirements in [Prerequisites](#prerequisites) apply to integrators too: compile with the pinned compiler version (currently 0.38.0, installed as [Installing the Compact compiler](#installing-the-compact-compiler) shows).

3. Declare the required Sig Network protocol state in your ledger (plus recommended deployer identity and initialisation state). The event map can sit at ANY ledger field. Each notification call your contract makes passes the stored request's id beside a notification that carries the map's resolved ledger-tree path (see [The Request Map's Ledger-Tree Path](#the-request-maps-ledger-tree-path)), and the MPC looks the authenticated request up there by that id.

   ```compact
   // Required: Map of SignBidirectionalEvent signature requests, configured by transaction type.
   // Configured and sized here for an EVM Type 2 transaction with
   // <1 calldata word, 0 access-list entries, 0 storage keys> and a
   // 34-byte output deserialisation schema.
   export ledger signBidirectionalEventMap: SignBidirectionalEventMapV1<EvmType2TxParams<1, 0, 0>, 34>;

   export ledger lastSeen: Uint<64>;
   // Snapshot lastSeen per request so later responses cannot move its threshold.
   export ledger heightAtRequest: Map<RequestId, Uint<64>>;

   // Required: The SignetSigner interface, set at deploy.
   // Used to notify the MPC of events you add to your signBidirectionalEventMap.
   sealed ledger signetSigner: SignetSigner;

   // Required: This contract's MPC response key, set in step 4.
   // Used to verify RespondBidirectionalEvents attesting the serialised output of foreign chain execution.
   export ledger mpcResponseKey: Secp256k1Point;

   // Recommended: used in step 4 to ensure initialisation runs only once.
   export ledger initialised: Counter;

   // Recommended: set on deploy, used in step 4 to ensure only the deployer may set the mpcResponseKey.
   sealed ledger deployer: Bytes<32>;

   // Recommended: supplies the deployer's identity secret from private state
   // off-chain. Only its commitment (below) ever reaches the ledger.
   witness witnessDeployerSecretKey(): Bytes<32>;

   // Recommended: the deployer identity commitment scheme. Exported so deploy
   // tooling can compute the constructor argument by calling the compiled circuit.
   export pure circuit calculateDeployerCommitment(sk: Bytes<32>): Bytes<32> {
     return upgradeFromTransient(transientHash<Vector<2, Bytes<32>>>([pad(32, "my-contract:deployer:"), sk]));
   }

   // Required: set signet signer and (recommended) deployer commitment on deployment.
   constructor(signetSigner: SignetSigner, deployerCommitment: Bytes<32>) {
     signetSigner = disclose(signetSigner);
     deployer = disclose(deployerCommitment);
     lastSeen = 0;
   }
   ```

4. Set the contract's MPC response key once, right after deploy. Deriving this key requires the address of the contract, which only exists after deploy (see [Response Key](#response-key)):

   ```compact
   export circuit initialise(responseKey: Secp256k1Point): [] {
     // Recommended: confirm that only the deployer may initialise, and only once:
     assert(deployer == calculateDeployerCommitment(witnessDeployerSecretKey()), "Not the deployer");
     assert(initialised == 0, "Already initialised");
     assert(responseKey != default<Secp256k1Point>, "Response key must not be the identity point");
     initialised.increment(1);

     // Required: set MPC response key for verification of RespondBidirectionalEvents
     mpcResponseKey = disclose(responseKey);
   }
   ```

## The Request Map's Ledger-Tree Path

Each notification must tell the MPC where your `signBidirectionalEventMap` sits in your contract's compiled on-chain state, so the MPC can read the authenticated request out of raw contract state. The location is a path in the state tree, passed to `constructSignBidirectionalEventNotificationV1` as two arguments:

- `requestsPathDepth`: the number of meaningful entries in the path (1 to 4).
- `requestsPath`: the path itself, zero padded to 4 entries.

The path shape comes from how compactc lays out state. The compiler packs a contract's public ledger fields into a tree whose array nodes hold at most 15 entries. With 15 or fewer fields, field N sits directly in the root array, at path `[N]` (depth 1). With more than 15 fields, the compiler groups the fields into segments of at most 15 (the remainder segment first) and the root array holds the segments. Each grouping adds one level to the tree and one entry to every field's path. A 20-field contract splits 5 + 15: field 4 sits at `[0, 4]` and field 19 sits at `[1, 14]` (depth 2).

Do not derive the path by hand: the compiler records it in your compiled artifacts. Compile your contract, then look up your map's `"index"` in `managed/<contract>/compiler/contract-info.json` (a bare number `4` means path `[4]`). The generated `managed/<contract>/contract/index.js` accessors walk the same indices, for example `state.asArray()[1].asArray()[14]` for a map recorded at `[1, 14]`. That path packs as `requestsPathDepth = 2` and `requestsPath = [1, 14, 0, 0]`.

The two caller contracts in this repository are worked examples of each case:

- [`packages/test-caller-contract`](packages/test-caller-contract): the flat case, where its 9-field ledger stores the bool-schema request map at field 3 and a second map at field 6, so notifications carry depth `1` and path `[3, 0, 0, 0]` or `[6, 0, 0, 0]`.
- [`packages/test-caller-contract-20-field`](packages/test-caller-contract-20-field): the chunked case, where its 20 fields split 5 + 15, so the map at field 19 packs as depth `2` and path `[1, 14, 0, 0]`.

## Runtime

Each interaction with your contract that executes a transaction on a foreign chain runs these 5 steps.

Steps 1 and 5 are circuits on your contract, and steps 2 to 4 are off-chain client code built on the utilities in `@sig-net/midnight`.

The off-chain steps share one `SignetRequestResponseReader` over your contract / Signet responder pair, and the expected signer of the requested transaction (the key the MPC derives for your contract and the request's path, see [Derived Keys](#derived-keys)):

```ts
import { indexerPublicDataProvider } from "@midnightntwrk/midnight-js-indexer-public-data-provider";
import {
   asciiPadded,
   bytesToHex,
   deriveEvmAddress,
   respondBidirectionalEventToCircuitInput,
   signetEventSourceFromIndexer,
   SignetRequestResponseReader,
} from "@sig-net/midnight";

// Provider to index Midnight Blockchain
const publicDataProvider = indexerPublicDataProvider({
   queryURL: indexerUrl,
   subscriptionURL: indexerWsUrl
});

// SignetRequestResponseReader to poll for Signed Transactions and Signed RespondBidirectionalEvents
const reader = new SignetRequestResponseReader({
   // Address of YOUR deployed contract
   requesterContractAddress: myContractAddress,

   // signBidirectionalEventMap's ledger-tree path (see The Request Map's Ledger-Tree Path)
   requesterRequestsPath: [0],

   // Address of the Signet responder contract, which emits the MPC's responses
   responderContractAddress,

   // Raw contract state reads (your contract's request map)
   publicDataProvider,

   // The MPC's responses are read from the contract events the Signet
   // responder emits, queried from the same indexer
   eventSource: signetEventSourceFromIndexer({ queryUrl: indexerUrl }),

   // Lowest Midnight block a request's first scan for responses starts at: the
   // tip, taken BEFORE the first request is submitted (see "Bounding the event
   // scan" below)
   responderEventsFromBlock: (await publicDataProvider.queryBlock())?.height,
});

// The path argument is the MPC's rendering of the exact 32 path bytes the
// contract stores in its requests, here pad(32, "my-path") (see Derived Keys).
const expectedSigner = deriveEvmAddress(
   mpcRootPublicKey,
   myContractAddress,
   bytesToHex(asciiPadded("my-path", 32)),
);
```

#### Bounding the event scan

`responderEventsFromBlock` is where the reader's first scan for a request's responses starts, which otherwise walks the Signet responder's whole history. Set it to the block just before the oldest request whose responses are still pending. Responses are emitted after their request, so it must not exceed the block in which that request was submitted: a fresh client takes the tip before its first request, a client resuming earlier requests uses the oldest pending request's block or omits the field. A value too high does not fail, it hides responses. Direct consumers of `streamSignetEvents` pass the same bound as `{ fromBlock }`.

Keep one reader for the life of the client and poll through it. Per request it remembers the indexer event it has read up to, so each later poll resumes from that event's block and skips the events it has already read. It also keeps the distinct responses it has read (a post repeated byte for byte is one candidate) with each one's verification outcome, so no response is verified twice, however many invalid posts a third party leaves under your request id. Once a valid response has been read, the verifying getters return it without another scan.

> **mpcRootPublicKey** is the root public key of the MPC network. On a local stack there is no fixed value: this repository's [integration-test setup](packages/integration-tests) generates a fresh `MPC_ROOT_KEY`, prints it during setup and appends it to the repo-root `.env`. For the public networks (preview, preprod, mainnet) the fixed values are published in `@sig-net/midnight` via `getMpcRootPublicKey`, as `0x04…` uncompressed SEC1 hex. Every key entry point (`deriveEvmAddress`, `deriveMidnightResponseKey`, `parseSecp256k1PublicKey`) also accepts NEAR's `secp256k1:<base58>` spelling, the one signet.js and the MPC operators currently publish keys in, and `normaliseSecp256k1PublicKey` converts any spelling to the canonical one.
>
> **responderContractAddress** is the address of the deployed Signet responder contract. On a local stack the same setup deploys a fresh responder, prints the address as `MIDNIGHT_RESPONDER_CONTRACT_ADDRESS` and appends it to `.env`. For the public networks the addresses are published in `@sig-net/midnight` via `getResponderContractAddress` (placeholders until each deployment lands).

1. Store a signature request and notify the MPC via cross contract call. Build (or overwrite) every part of the transaction your contract enforces in-circuit, calldata above all (see [EVM Type 2 Transactions and ABI Calldata Words](#evm-type-2-transactions-and-abi-calldata-words)). Never pass caller input through unchecked:

   ```compact
   assert(initialised == 1, "Not initialised");

   // Construct SignBidirectionalEvent signature request and calculate its RequestId
   const request = constructSignBidirectionalEventV1<EvmType2TxParams<1, 0, 0>, 34>(/* ... */);
   const requestId = disclose(calculateEvmType2RequestIdV1<1, 0, 0, 34>(request));

   // One lastSeen value is safe only when every request targets this chain.
   assert(request.executionDest == ethereumCaip2Id(), "Expected Ethereum target");
   assert(request.txParams.chainId == 11155111, "Expected Sepolia chain id");
   assert(!signBidirectionalEventMap.member(requestId), "Request already outstanding");
   signBidirectionalEventMap.insert(requestId, disclose(request));
   // ⚠️ Naive: this reads the shared lastSeen cell (see Preventing Contention on lastSeen).
   heightAtRequest.insert(requestId, lastSeen);

   // Notify the MPC of the SignBidirectionalEvent and the location of your signBidirectionalEventMap.
   // The map is at ledger field 0 (Setup step 3), so its path is [0] at depth 1
   // (see The Request Map's Ledger-Tree Path).
   signetSigner.signBidirectional(
      requestId,
      constructSignBidirectionalEventNotificationV1(
         kernel.self(),
         1 as Uint<8>,                        // requestsPathDepth
         [0, 0, 0, 0] as Vector<4, Uint<8>>,  // requestsPath, zero padded
      ),
   );
   ```

   **NOTE:** Return `requestId` from this circuit call so the client can use it in the next steps. You can also compute it off-chain with the `calculateRequestId` TS twin. Both give the raw 32 bytes, and the reader methods below take the id as hex, so convert it once with `requestIdHex(requestId)` from `@sig-net/midnight` and pass that value as `requestId` in steps 2 to 4.

   **NOTE:** Never make a request that was already answered. The `Request already outstanding` check above stops a second copy only while the first is still open. When step 5 settles a request, it removes the request from `signBidirectionalEventMap`, so a later copy passes the check. That copy never gets a response, because its transaction already ran or can never run. To try again, make a new request with a new nonce.

   **NOTE:** Never make a request with a nonce that is already used. Its transaction can never run, and the MPC does not report this, so the request stays open forever.

2. Poll the Signet responder for the MPC's signature response. The responder emits each response as a contract event that carries the request id it answers beside the signature. The id is unauthenticated routing data: it scopes the read to your request's posts and proves nothing. The event log is unauthenticated (anyone can post under any id), so use the verifying getter. It only returns a post whose signature recovers to `expectedSigner` over the signing hash of the requested transaction:

   ```ts
   const verified = await reader.getVerifiedSignatureRespondedEvent(requestId, expectedSigner);
   // verified === undefined: no valid response posted yet, poll again.
   ```

   The getter stops at the first valid post. To see why the other posts under your request id were rejected, `reader.getSignatureResponseVerdicts(requestId, expectedSigner)` returns a verdict for each of them.

3. Construct the signed transaction and submit it to the foreign chain. The reader rebuilds the transaction from the request record on your ledger and attaches the verified MPC signature:

   ```ts
   import { JsonRpcProvider } from "ethers";

   const signedTx = await reader.getSignedEvmTransaction(requestId, expectedSigner);
   if (signedTx === undefined) throw new Error("no valid response posted yet, poll again");
   await new JsonRpcProvider(foreignChainRpcUrl).broadcastTransaction(signedTx.serialized);
   ```

4. Poll the Signet responder for the MPC's attestation of the remote execution output. The MPC posts it once the transaction is in a final block on the foreign chain (for `unviable`, once another signet request's transaction from the same account with the same nonce is, or, for a Tron request, once its expiration window closes in final blocks without the transaction), and the responder emits it as a contract event that carries the request id, the attested block height, the output kind, the output's byte width and hash, the attestation digest and the MPC's signature. The serialised output itself travels off chain (you broadcast the transaction in step 3, so you can read its result). The event log is unauthenticated, so use the verifying getter, as in step 2. It reads your request's posts by id, checks the output that you present against the width and hash each post declares, recomputes the digest, and only returns a post whose signature verifies against the response key of your contract.

   ```ts
   const respondBidirectionalEvent = await reader.getVerifiedRespondBidirectionalEvent(
      requestId,
      serializedOutput,
      mpcResponseKey,
   );
   // undefined: no attestation of that output posted yet, poll again.
   ```

5. Deliver the response and the serialised output to your contract, which checks the output against the posted width and hash, recomputes the attestation digest, requires the posted digest to equal it, verifies the event in-circuit against the response key pinned in Setup step 4, and consumes the request the event names. The digest binds that request id, so consume it from the verified event and never an id taken from elsewhere. The wire event carries `bigR.x` and `s` big-endian and the circuit reads them little-endian, so hand the circuit the flipped record:

   ```ts
   const circuitInput = respondBidirectionalEventToCircuitInput(respondBidirectionalEvent);
   ```

   Verify the signature before trusting the height. Compare it with the `heightAtRequest` snapshot from step 1, then advance `lastSeen` without ever decreasing it. Complete the checks, remove the request and run your application logic in the same transaction so a failure rolls back all of them.

   The width argument is the exact width your output schema derives under the mapping in [Output Recovery and Serialisation](#output-recovery-and-serialisation): the two version bytes plus each field's width, so a single `bool` is 3 bytes and a `bool` with a `uint256` is 35 (`respondOutputWidth` in `@sig-net/midnight` computes it):

   ```compact
   assert(initialised == 1, "Not initialised");
   assert(
      verifyRespondBidirectionalEventV1<3>(serializedOutput, respondBidirectionalEvent, mpcResponseKey),
      "Invalid attestation or output"
   );
   const requestId = disclose(respondBidirectionalEvent.requestId);
   const height = disclose(respondBidirectionalEvent.blockHeight);
   assert(signBidirectionalEventMap.member(requestId), "Request not found");
   assert(height > heightAtRequest.lookup(requestId), "Response is not above request height");

   // Responses can arrive out of order, so keep the highest accepted height.
   // ⚠️ Naive: this reads and writes the shared lastSeen cell (see Preventing Contention on lastSeen).
   if (height > lastSeen) {
      lastSeen = height;
   }
   signBidirectionalEventMap.remove(requestId);
   heightAtRequest.remove(requestId);

   // Run your application handler here, in the same transaction.
   ```

   For example, a request made when `lastSeen` is 100 records `heightAtRequest[requestId] = 100`. Its response must attest a height above 100. If another response advances `lastSeen` to 120 first, this request can still accept height 110, and `lastSeen` stays 120. Comparing against the current `lastSeen` would incorrectly reject that response.

   **⚠️ WARNING:** Steps 1 and 5 as written both read the single `lastSeen` value and step 5 writes it, the naive form the WARNING under [Setup](#setup) describes: ship the buffer-and-flush form in [Preventing Contention on `lastSeen`](#preventing-contention-on-lastseen) instead.

   Apply the same height check, maximum update and request cleanup to `failed` and `unviable` responses, verifying their empty output at width 0. Route on the verified kind: see [Handling Failure](#handling-failure).

   Preserve `lastSeen`, `heightAtRequest` and outstanding requests across upgrades. The SDK verification circuit authenticates the response but the integrating contract maintains and checks these records. See [the protocol's library rules](https://github.com/sig-net/mpc/blob/develop/doc/bidirectional-calls.md#41-library-inside-the-application-contract).

## Preventing Contention on `lastSeen`

The Runtime steps above handle `lastSeen` naively, with the consequences the WARNING under [Setup](#setup) states. This section describes a general fix, a buffer-and-flush pattern, in sketch form. The ERC20 cross chain vault in [`sig-net/midnight-examples`](https://github.com/sig-net/midnight-examples/tree/main/examples/erc20-vault) integrates the full pattern, where it handles contention on `lastSeen` and on the vault account's EVM nonce assignment alike. Its [contention handling](https://github.com/sig-net/midnight-examples/blob/main/examples/erc20-vault/docs/contention-handling.md) document is the complete reference.

The problem in detail. A Midnight transaction is proven against the ledger state its prover saw, and every value it read must still hold when it reaches the chain. Step 1 reads `lastSeen` to snapshot it into `heightAtRequest`, and step 5 reads it and may update it to raise it. So every response that updates `lastSeen` invalidates every request and every response proven against the previous value, and each of those must be re-proven and resubmitted. Step 5 is the expensive one to re-prove, as `verifyRespondBidirectionalEventV1` runs an ECDSA verification in-circuit. A stale read in the transaction's guaranteed section rejects the transaction without a fee, one in the fallible section lands as a failure and still pays. Ordinary concurrent use produces this on its own, and anyone can turn it into a denial of service by delivering responses that advance `lastSeen` as fast as they can prove them, so that honest requests and settlements are rejected again on every retry and never land.

Two transactions conflict only when one writes a value the other read. Two that touch different keys of the same map never conflict, and a `Counter.increment` reads nothing. The pattern below lets the circuits users call read and write only entries keyed by their own request id, and gives `lastSeen` exactly one reader and writer after the constructor: a permissionless `flushQueue` circuit that moves entries between buffers. All contention is concentrated in the flush, where it is cheap to handle. A flush carries no user funds or secrets, anyone may submit one, and one that loses a race against another flush is rebuilt from the new state and resubmitted. The price of a lost race is the losing flush's fee.

Requests and attestations each pass through a buffer the user circuits write to and a buffer only the flush inserts into. Replace the `lastSeen` and `heightAtRequest` declarations of Setup step 3 with:

```compact
// Only flushQueue reads or writes lastSeen after the constructor.
export ledger lastSeen: Uint<64>;

// Requests wait here, keyed by request id, until a flush snapshots lastSeen for them
// and a send moves them into signBidirectionalEventMap.
export ledger inputRequestBuffer: Map<RequestId, SignBidirectionalEventV1<EvmType2TxParams<1, 0, 0>, 34, 0>>;

// lastSeen at the moment the flush accepted the request: written only by the flush,
// and present only for flushed requests.
export ledger heightAtRequest: Map<RequestId, Uint<64>>;

export struct AttestationRecord {
  blockHeight: Uint<64>;
  outputKind: OutputKind;
  serializedOutputLength: Uint<64>;
  outputHash: Bytes<32>;
}
// Verified attestations wait here until a flush folds their height into lastSeen.
export ledger inputAttestationBuffer: Map<RequestId, AttestationRecord>;
export ledger outputAttestationBuffer: Map<RequestId, AttestationRecord>;
```

Runtime step 1 splits in two. The request circuit only queues, so the only shared value it reads is `initialised`, which nothing writes after `initialise`. Its `lastSeen` snapshot must be taken before the MPC learns of the request, otherwise a response could land at a height the snapshot later overtakes, so the notification moves into a send circuit that runs after the flush. The send stores the request in `signBidirectionalEventMap` and notifies in the same circuit, as the partial-success rule in [Sign Bidirectional Event Discovery & Verification](#sign-bidirectional-event-discovery--verification) requires:

```compact
// Step 1a: queue. Build and check the request exactly as in step 1, then store it.
export circuit queueRequest(/* ... */): [] {
  assert(initialised == 1, "Not initialised");
  const request = constructSignBidirectionalEventV1<EvmType2TxParams<1, 0, 0>, 34>(/* ... */);
  const requestId = disclose(calculateEvmType2RequestIdV1<1, 0, 0, 34>(request));
  assert(!inputRequestBuffer.member(requestId), "Request already queued");
  assert(!signBidirectionalEventMap.member(requestId), "Request already outstanding");
  inputRequestBuffer.insert(requestId, disclose(request));
}

// flushQueue runs here, in its own transaction (see below): it snapshots lastSeen into
// heightAtRequest for the queued request.

// Step 1b: send, callable by anyone once the flush has snapshotted the request. Storing
// the request and notifying happen in this one circuit.
export circuit sendRequest(requestId: RequestId): [] {
  assert(initialised == 1, "Not initialised");
  const id = disclose(requestId);
  assert(heightAtRequest.member(id), "Request not flushed");
  assert(inputRequestBuffer.member(id), "Request already sent");
  signBidirectionalEventMap.insert(id, inputRequestBuffer.lookup(id));
  inputRequestBuffer.remove(id);
  signetSigner.signBidirectional(
    id,
    constructSignBidirectionalEventNotificationV1(kernel.self(), 1 as Uint<8>, [0, 0, 0, 0] as Vector<4, Uint<8>>),
  );
}
```

Runtime step 5 splits the same way. Verification runs when the attestation is queued, so a stale or forged attestation never reaches the flush, and the application logic runs at completion, once the flush has folded the height. The queue circuit verifies the signature over the attestation alone with `verifyRespondBidirectionalAttestationV1` and stores the output length and hash the attestation declares, so one queue circuit serves every output width and completion checks the output presented to it with `verifyAttestedOutputV1` at its own width, without re-verifying the signature:

```compact
// Step 5a: verify and queue the attestation.
export circuit queueAttestation(respondBidirectionalEvent: RespondBidirectionalEventV1): [] {
  assert(initialised == 1, "Not initialised");
  const attestation = disclose(respondBidirectionalEvent);
  assert(
    verifyRespondBidirectionalAttestationV1(attestation, mpcResponseKey),
    "Invalid attestation signature"
  );
  assert(signBidirectionalEventMap.member(attestation.requestId), "Request not sent");
  assert(attestation.blockHeight > heightAtRequest.lookup(attestation.requestId), "Response is not above request height");
  assert(!inputAttestationBuffer.member(attestation.requestId), "Attestation already queued");
  assert(!outputAttestationBuffer.member(attestation.requestId), "Attestation already flushed");
  inputAttestationBuffer.insert(attestation.requestId, AttestationRecord {
    blockHeight: attestation.blockHeight,
    outputKind: attestation.outputKind,
    serializedOutputLength: attestation.serializedOutputLength,
    outputHash: attestation.outputHash,
  });
}

// flushQueue runs here, in its own transaction (see below): it moves the record into
// outputAttestationBuffer and folds its block height into lastSeen.

// Step 5b: complete, once the flush has folded the attestation's height. Callable by
// anyone here: a real contract adds an ownership check (see the vault).
export circuit complete(requestId: RequestId, serializedOutput: Bytes<3>): [] {
  assert(initialised == 1, "Not initialised");
  const id = disclose(requestId);
  assert(outputAttestationBuffer.member(id), "Attestation not flushed");
  const record = outputAttestationBuffer.lookup(id);
  assert(record.blockHeight > heightAtRequest.lookup(id), "Response is not above request height");
  signBidirectionalEventMap.remove(id);
  heightAtRequest.remove(id);
  outputAttestationBuffer.remove(id);

  // Route on the verified kind (see Handling Failure). A failed or unviable attestation
  // declares an empty output, so it is checked at width 0.
  if (record.outputKind == OutputKind.executed) {
    assert(
      verifyAttestedOutputV1<3>(disclose(serializedOutput), record.serializedOutputLength, record.outputHash),
      "Output does not match the attestation"
    );
    // Run your success handler here.
  } else {
    assert(
      verifyAttestedOutputV1<0>(default<Bytes<0>>, record.serializedOutputLength, record.outputHash),
      "Output does not match the attestation"
    );
    // Run your failure handler here.
  }
}
```

The flush is the only circuit left that touches `lastSeen`. It takes a fixed vector of slots, each naming a channel and a request id, so a flush with fewer waiting items is still a valid call. Slots run in order, so a request slot placed after an attestation slot sees that attestation's height in its snapshot:

```compact
export enum FlushChannel { empty, request, attestation }
export struct FlushSlot {
  channel: FlushChannel;
  requestId: RequestId;
}

// Permissionless. The only reader and writer of lastSeen after the constructor.
export circuit flushQueue(slots: Vector<10, FlushSlot>): [] {
  for (const slot of slots) {
    const s = disclose(slot);
    if (s.channel == FlushChannel.request) {
      assert(inputRequestBuffer.member(s.requestId), "Request not queued");
      assert(!heightAtRequest.member(s.requestId), "Request already flushed");
      heightAtRequest.insert(s.requestId, lastSeen);
    } else if (s.channel == FlushChannel.attestation) {
      assert(inputAttestationBuffer.member(s.requestId), "Attestation not queued");
      const record = inputAttestationBuffer.lookup(s.requestId);
      inputAttestationBuffer.remove(s.requestId);
      lastSeen = record.blockHeight > lastSeen ? record.blockHeight : lastSeen;
      outputAttestationBuffer.insert(s.requestId, record);
    }
  }
}
```

A flush fails only on the items its caller names, and a failed flush commits nothing, so what one user queues can never fail another user's flush. Two flushes built against the same state conflict when they share an item or when one raises `lastSeen` and the other read it. One lands, the other is rebuilt from the new state and resubmitted, and only the flusher ever retries. Submit the flush with its transcript in the fallible section: the wallet's fee payment pushes even a one-item flush past the guaranteed section's cheap-rejection budget, and a lost race then lands as a failure that pays its fee, the whole cost of losing.

A round trip is six Midnight transactions, with the two flushes the only ones that touch `lastSeen`:

```
1. queueRequest(...)               user    inputRequestBuffer.insert(requestId, request)
            |
            v
2. flushQueue([request slot])      anyone  heightAtRequest.insert(requestId, lastSeen)      <- reads lastSeen
            |
            v
3. sendRequest(requestId)          anyone  inputRequestBuffer -> signBidirectionalEventMap
            |                              signetSigner.signBidirectional(...)
            |
            .  MPC signs, the transaction executes on the target chain, the MPC attests it
            |
            v
4. queueAttestation(event)         anyone  verify signature, request sent, blockHeight > heightAtRequest
            |                              inputAttestationBuffer.insert(requestId, record)
            v
5. flushQueue([attestation slot])  anyone  inputAttestationBuffer -> outputAttestationBuffer
            |                              lastSeen = max(lastSeen, record.blockHeight)       <- writes lastSeen
            v
6. complete(requestId, output)     anyone  blockHeight > heightAtRequest, remove the request, its snapshot
                                           and the record, check the output at the kind's width, run the handler
```

Users' own transactions never fail because of each other or because of a flush, and the ordering keeps the height check sound: a request's bound is taken when it is flushed, and an attestation is consumed only after its height is folded. The sketches leave out the ownership commitment and the one-size buffer entry a real contract wants. The ERC20 vault implements all of it: [`erc20-vault.compact`](https://github.com/sig-net/midnight-examples/blob/main/examples/erc20-vault/contract/src/erc20-vault.compact) is the contract and [`vault-queue.ts`](https://github.com/sig-net/midnight-examples/blob/main/examples/erc20-vault/contract/src/vault-queue.ts) the client side of the flush, with the retry loop and the fallible-section submission.

## EVM Type 2 Transactions and ABI Calldata Words

An `EvmType2TxParams` request decomposes the EVM transaction into typed fields, so your contract can enforce each field in-circuit. Its optional `calldata` is an `EvmCalldata<maxWords>`: the 4-byte function selector plus a list of 32-byte ABI words, per the [Solidity ABI spec](https://docs.soliditylang.org/en/latest/abi-spec.html). Slots past `noWords` are unused capacity and never reach the transaction.

The request names its target network in two fields, for two different readers:

- **`txParams.chainId`** is the EIP-155 chain id the signed transaction is valid on: `11155111` for Sepolia, `31337` for a bare local anvil. It is the only field that differs between Ethereum networks.
- **`executionDest`** is the MPC's routing key for the target chain, in CAIP-2 form, zero-padded to 64 bytes (a CAIP-2 id is at most 41). For Ethereum it is `eip155:1` on every Ethereum network, whichever one (mainnet, Sepolia or a local anvil) the MPC deployment watches. Build it with the module's `ethereumCaip2Id()` circuit (`pureCircuits.ethereumCaip2Id()` off chain). The MPC routes on that exact string and rejects the request for any other value, the network's own CAIP-2 id (`eip155:11155111`) included, so never derive it from the chain id.

`ethereumCaip2Id()` is for Ethereum targets only. Another EVM chain, such as BNB Smart Chain (`eip155:56`), is a separate chain to the MPC, never one of Ethereum's networks.

The request id does not hash the parameters struct itself. It hashes the digest `calculateEvmType2TxParamsDigestV1` computes over the bytes that reach the signed transaction: the scalar fields, then the calldata words, access-list entries and storage keys up to their declared counts, each count hashed beside its entries. Slots past a count never enter, and an absent calldata contributes only its absence, so one transaction has one request id whatever capacities your contract compiled its struct with and whatever bytes sit in unused slots. The counts must fit their capacities. The TS twin `calculateEvmType2TxParamsDigest` is what `calculateRequestId` hashes off chain.

Every word must be stored in canonical ABI form (big-endian). The MPC signs a transaction whose calldata is exactly `selector || words[0..noWords]`, byte for byte. A word stored in any other form becomes a signed transaction that calls the foreign contract with garbage arguments. Compact's integer casts are little-endian, so do not hand-roll the byte order. Build every word with the module's helper circuits, and read words back with the matching readers.

| Solidity type | Build with | Read back with |
|---|---|---|
| `address` | `evmAddressAbiWord(addr: Bytes<20>)` | |
| unsigned integers up to `uint128` (amounts, ids) | `numericAbiWord(value: Uint<128>)` | `abiWordToUint128(word)` |
| `bool` | `boolAbiWord(value: Boolean)` | `abiWordToBool(word)` |

### Example: An ERC20 Transfer

`transfer(address,uint256)`, selector `0xa9059cbb`, takes an address word and a numeric word:

```compact
const calldata = EvmCalldata<2> {
  selector: Bytes[0xa9, 0x05, 0x9c, 0xbb],
  noWords: 2 as Uint<16>,
  words: [
    evmAddressAbiWord(recipient),  // address argument (Bytes<20>)
    numericAbiWord(amount)         // uint256 argument (from a Uint<128>)
  ]
};
```

### Example: A Bool Argument, and Decoding a Bool Result

`setApprovalForAll(address,bool)`, selector `0xa22cb465`:

```compact
const calldata = EvmCalldata<2> {
  selector: Bytes[0xa2, 0x2c, 0xb4, 0x65],
  noWords: 2 as Uint<16>,
  words: [
    evmAddressAbiWord(operator),
    boolAbiWord(true)
  ]
};
```

The readers run the same rules in the other direction. They reject any non-canonical word outright (no silent truncation or coercion).

The builders and readers apply to CALLDATA words only. The serialised output a settle circuit verifies (the explicit `serializedOutput` argument `verifyRespondBidirectionalEventV1` checks against the attested width and hash) is NOT ABI words. It is Midnight's serialisation of the struct the MPC derives from the request's output schema under the mapping in [Output Recovery and Serialisation](#output-recovery-and-serialisation): two version bytes, then each field (a `bool` is 1 byte, a `uint256` is its value as 32 little-endian bytes, a `bytesN` is N bytes). The circuit passes it unchanged to a single stdlib `deserialize<T, N>` call, where `T` is a struct that mirrors the schema field for field in the mapped Compact types and `N` is 2 plus the sum of their widths. For an ERC20 `transfer`'s `bool` return under a one-field bool schema:

```compact
struct TransferResult {
  success: Boolean;
}

const result = deserialize<TransferResult, 3>(serializedOutput);
assert(result.success, "Remote transfer failed");
```

**Numeric outputs:** a `uint256` output reaches the circuit whole, as `Bytes<32>` holding the value little-endian. Nothing narrows it off chain. To use it as a number, narrow it in-circuit with `checkedTruncationU128`, which reads the low 16 bytes as a `Uint<128>` and aborts unless the high 16 are zero:

```compact
struct CheckAndDoubleResult {
  success: Boolean;
  amount: Bytes<32>;
}

const result = deserialize<CheckAndDoubleResult, 35>(serializedOutput);
assert(result.success, "Remote call reported failure");
const amount = checkedTruncationU128(result.amount);
```

An attested amount at or above 2^128 therefore fails the settle circuit, with a valid signature, at the narrowing: decide in your contract whether that is the outcome you want before choosing `Uint<128>` as the stored type. Off chain, the number is the 32 bytes read little-endian (`bytesToBigint` in `@sig-net/midnight`), not the ABI word.

`checkedTruncationU128` is cheap: measured on the pinned compiler with `zkir-v3 mock-compile -v`, narrowing a bare `Bytes<32>` and writing the result costs 167 rows at k=9, against 4,552 for a byte-by-byte fold and 9,583 for a stdlib `deserialize` split. Inside the test caller's `verifyCheckAndDoubleResponse` the circuit is dominated by signature verification and sits at k=17.

The same builders and readers exist as TypeScript twins under identical names, for composing expected words off-chain (UIs, expected-record builders, tests). The `@sig-net/midnight` test suite keeps them in lockstep with the compiled circuits.

## Tron Request Time Windows

A Tron request carries a `timestamp` and an `expiration`, in milliseconds, and the Tron node and the MPC judge them differently:

- **A Tron node** refuses a transaction whose `expiration` is at or before its head block's time, or more than 24 hours after it.
- **The MPC** applies no upper limit: it attests a transaction that did not land as `unviable` only once the finalised Tron block time has passed the transaction's `expiration`.

A request whose `expiration` lies further ahead than a node accepts is therefore dropped on broadcast, and stays open, with whatever your contract holds for it, until that `expiration` passes. Set both fields with `tronRequestTimeWindow`, which measures the window from the solidified reference block and throws on a duration above `TRON_MAX_REQUEST_WINDOW_MS` (24 hours):

```ts
import { getSolidifiedTronReferenceBlock, tronRequestTimeWindow } from "@sig-net/midnight";

const reference = await getSolidifiedTronReferenceBlock(tronRpcUrl);
const { timestamp, expiration } = tronRequestTimeWindow(reference.timestamp, 3_600_000n);
```

Choose the shortest window your flow allows, since a transaction that does not land is refunded only after it closes, and keep it well above a minute: the solidified block trails the head by about a minute, so a shorter window is expired before the transaction is broadcast.

## More Examples

For full integration examples (such as an ERC20 cross chain vault) see the [`sig-net/midnight-examples`](https://github.com/sig-net/midnight-examples) repository.

# Contributor Guide

First install the [Prerequisites](#prerequisites), then get set up for contributing by getting both test layers green: the offline unit tests, then the end to end integration suites.

Every change must also pass the linter and the formatter, which CI enforces on every pull request. One ESLint flat config (`eslint.config.js`) and one Prettier config (`.prettierrc.json`) at the repo root cover all packages, so there is nothing to configure per package. In VS Code, install the two recommended extensions the editor offers on first open (`dbaeumer.vscode-eslint` and `esbenp.prettier-vscode`) and both run on save.

## Compiling, Building and Running Unit Tests

Packages can be compiled (with or without generating zk keys), built and unit tested either independently or together. Only the packages with contracts that run in integration tests have a zk compile option. Unit tests run offline against a simulated Midnight runtime. One package needs zk output: the test caller's unit tests read the signet signer's and the test caller's own verifier keys, so run `yarn compile:zk` before them. 

From the root of the repository:

```sh
# Install all dependencies for all workspace members once to start.
# Run this from the repository root.
yarn install

# Everything CI's unit and rust jobs check, in CI's order: format check, compile, the
# signet-responder MinoCrab crate, zk keys, lint, build, unit tests, the Rust serde crate.
# Needs the compact toolchain and Rust (see Prerequisites).
yarn verify

## --- Compile, build or test: All Packages (whole workspace, from repository root) ---

# Quick compile: all packages (checks syntax and generates circuits)
# Runs the compact compiler for each package without generating zk keys (compiler output in the package's src/managed/, or managed/ for midnight-serde-conformance)
yarn compile

# Full compile: everything 'yarn compile' does, plus zk keys
# Runs 'yarn compile' for all packages, then each package's :zk option: the compact compiler with zk keys,
# or for signet-responder its MinoCrab zk bundle (needs Rust)
# (compiler output in the package's src/managed/). On its own it leaves the whole workspace ready to build and deploy.
yarn compile:zk

# Test: all packages (unit tests: offline simulator-only)
# Requires 'yarn compile:zk' (a superset of 'yarn compile'): the test caller's unit tests read zk verifier keys.
yarn test

# Build: all packages
# Requires 'yarn compile:zk': packages that ship zk keys refuse to build
# without them.
yarn build

## --- Linting and formatting: All packages (whole workspace, from repository root) ---

# Check formatting (Prettier). Needs nothing compiled.
yarn format:check
yarn format        # rewrite files in place

# Lint (ESLint + typescript-eslint, type-aware).
# Requires 'yarn compile': the rules read the generated src/managed/ types,
# the same reason 'yarn build' needs it.
yarn lint
yarn lint:fix      # apply every autofix

## --- Compile, build or test a single package independently ---

# The @sig-net/midnight-signer package:
yarn compile:signet-signer
yarn compile:signet-signer:zk  # generates signet-signer zk keys
yarn test:signet-signer        # requires 'yarn compile:signet-midnight' and 'yarn compile:signet-signer'
yarn build:signet-signer       # requires 'yarn compile:signet-midnight' and 'yarn compile:signet-signer:zk'

# The @sig-net/midnight-responder package:
yarn compile:signet-responder
yarn compile:signet-responder:zk  # builds the MinoCrab zk bundle (needs Rust, see Prerequisites)
yarn test:signet-responder        # requires 'yarn compile:signet-midnight' and 'yarn compile:signet-responder'
yarn build:signet-responder       # requires 'yarn compile:signet-midnight' and 'yarn compile:signet-responder:zk'
yarn test:signet-responder:minocrab  # the MinoCrab crate's parity tests: they compile the contract themselves, so any compile state works

# The @sig-net/midnight SDK package:
yarn compile:signet-midnight  # NOTE: no :zk option
yarn test:signet-midnight     # requires 'yarn compile:signet-midnight'
yarn build:signet-midnight    # requires 'yarn compile:signet-midnight'
```

> **NOTE:** A build error about missing prover keys (for example "no prover keys in src/managed/keys") means the package has no zk keys: run `yarn compile:zk` (or the associated `compile:...:zk` script) to generate them. A plain `yarn compile` deletes the keys of every package it recompiles, so run the zk compile again after it, before `yarn test` as well.

## Integration Tests

Three end to end suites run against the local docker stack. The generic suite drives the smallest possible client (the test caller [contract](./packages/test-caller-contract/src/test-caller-contract.compact)) through the protocol: submit a signature request, get discovered via the signet signer's notification events, receive the MPC signature and check it against the caller's derived account, then verify in-circuit a respond-bidirectional attestation that the suite signs itself with the caller's response key, derived from the setup's MPC root key. The real-EVM suite carries on past signing: it broadcasts the signed call to the local anvil chain, lets the fakenet observe the mined execution and post its attestation, recomputes the attested bytes from the mined call's trace, checks the fakenet's output cache holds the same bytes, picks the attestation that verifies over them, and settles it in-circuit, for an executed call, a reverted one (`failed`) and a request whose nonce another transaction took (`unviable`). The Tron suite does the same on a local Tron chain (TRE): it broadcasts the MPC-signed `TriggerSmartContract` call, lets the fakenet watch the solidified receipt, and settles the attested verdict in-circuit for an executed call, a reverted one (`failed`) and a request that expired unbroadcast (`unviable`). A Tron request carries the single-bool output schema of the EVM `isEven` and `revertIf` requests, so for the executed call the Tron suite rebuilds the attested bytes (the two version bytes, then the bool) from the receipt's `contractResult` with `evmTraceOutputFromTronReceipt` and `executedEvmRespondOutput`. Get them running locally:

1. Ensure you have all of the [prerequisites](#prerequisites) installed.
2. Install the pinned Compact compiler as [Installing the Compact compiler](#installing-the-compact-compiler) shows. Then, from the repository root, install workspace dependencies and compile:
   ```sh
   corepack enable
   yarn install
   compact compile --version    # 0.38.0 (d542da7d7 2026-12-18)
   yarn compile
   ```
3. Start the local stack (Midnight node, indexer, proof server, anvil EVM, TRE Tron) with `docker compose up -d`. The fakenet MPC responder is started automatically by the test setup once the signet signer and the responder are deployed.
4. Run the suites and watch them go. The first run can take **~10–25 minutes** (it generates zk proving keys for every contract, deploys them and hands off to the fakenet responder, all automatically, no `.env` inserts needed):
   ```sh
   yarn test:integration-tests                          # all three suites, requires 'yarn compile'
   yarn test:integration-tests:signet-caller-e2e        # generic caller flow only, requires 'yarn compile'
   yarn test:integration-tests:signet-caller-evm-e2e    # real-EVM flow only, requires 'yarn compile'
   yarn test:integration-tests:signet-caller-tron-e2e   # Tron flow only, requires 'yarn compile'
   ```
   Whichever selection you run, the setup pipeline runs first (narrowing the selection never skips setup). Green looks like every test in the selected flow files passing. Afterwards, save the printed `MIDNIGHT_CALLER_CONTRACT_ADDRESS` into `.env` so the next run skips compile and deploy (~2 minutes). The signet signer and responder addresses are appended to `.env` automatically.

**TIP:** If you are using Claude Code you can ask it to do all of this for you using this [skill](.claude/skills/e2e/SKILL.md), for example:
```
Use your /e2e skill to get the integration suite running for me, from fresh clone to green. Recover the run yourself if anything fails along the way.
```

**NOTE:** The most common reason that a run fails is the proof server hanging or crashing when it exhausts memory on a proving leg. This most often presents as the test failing with `connect ECONNREFUSED 127.0.0.1:6300`, with `docker ps -a` showing the proof server container as `Exited (137)`, i.e. OOM-killed. If this happens, restart the proof server and rerun. With the contract addresses kept in `.env` the rerun skips straight to the flow.

## Releases and Contract Deployment

> **NOTE:** this release and deployment process is a draft under discussion. Expect it to change.

The signet signer and the signet responder are deployed with **no contract maintenance authority**: the deploy flow samples the maintenance key and drops it (see [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml), which deploys one of them per run), so a deployed contract can never be upgraded. Every deployment creates a fresh, permanent contract at a new address, and that address reaches integrators only through the SDK: the deploy workflow opens a pull request that records it in the per-network table behind `getSignerContractAddress` or `getResponderContractAddress` in `@sig-net/midnight`, a human reviews it, and the next version bump release publishes it. A new responder address changes no client contract, as clients read it from the SDK. A new signet signer address has these consequences:

- **preview, preprod:** client contracts redeploy against the new signet signer address. The MPC stops monitoring the old address.
- **mainnet:** client contracts upgrade their signet signer reference to the new address. The MPC keeps monitoring the old address for an announced period.

The flow from a change to a release:

1. Every pull request merges to `dev`.
2. Release candidates are tagged from `dev` as `v*.*.*-rc.N`, each with an associated GitHub release. The tag push runs [`.github/workflows/publish.yml`](.github/workflows/publish.yml), which publishes the `@sig-net/*` packages to npm under the `rc` dist-tag.
   - When the release carries a concrete contract change, the [`deploy`](.github/workflows/deploy.yml) workflow is dispatched by hand with that tag as its `tag` input, once per changed contract, to preview and preprod. A new signet signer address makes dependent contracts redeploy, and a new responder address reaches clients through the SDK release that records it.
   - Every other release candidate is an SDK-only npm publish.
3. `dev` merges to `main`, and a stable `v*.*.*` tag is made from `main` with an associated GitHub release. The publish workflow publishes the packages to npm under `latest`, and the deploy workflow is dispatched with that tag once per changed contract. A new signet signer address makes dependent contracts redeploy (on mainnet, by upgrading their signet signer reference as above), and a new responder address reaches clients through the SDK.

Two guards in the workflows back this flow: a stable tag must point at a commit on `main` (both workflows refuse one that does not), and the deploy workflow refuses a prerelease tag for mainnet.

# Prerequisites

| Prerequisite | Version | Check With | Where to Get It |
| ------- | ------| ------  |----------- |
| Node | ≥ 22.13 (24 recommended) | `node --version` | [nodejs.org](https://nodejs.org) or your version manager (nvm, fnm, …) |
| Yarn 4 (via Corepack) | 4.x | `corepack enable && yarn --version` | Corepack ships with Node, and the repo's `packageManager` field pins the Yarn version |
| Compact toolchain | launcher 0.6.0, compiler 0.38.0 | `compact --version` → `compact 0.6.0`, `compact compile --version` → `0.38.0 (d542da7d7 2026-12-18)` | Install the `compact` launcher per [Midnight's docs](https://docs.midnight.network/), then the compiler as [Installing the Compact compiler](#installing-the-compact-compiler) shows |
| Rust (via rustup) | pinned per crate in `rust-toolchain.toml` | `cargo --version` | [rustup.rs](https://rustup.rs); `yarn compile:zk` builds signet-responder's zk bundle with it |
| A docker environment | any recent engine | `docker --version` | [Docker Desktop](https://www.docker.com/products/docker-desktop/) (macOS/Windows) or your distro's engine, with **≥ 16 GB RAM allocated** (see note) |
| Docker Compose v2 | ≥ 2.x | `docker compose version` | Included with Docker Desktop (plugin package on Linux) |

**NOTE:** the compiler is part of the pinned ledger-9 matched set (compiler, node, indexer, proof server). Compile your own contracts with exactly that release: the Compact runtime accepts a cross-contract callee only when its compiled verifier keys match the keys deployed on chain.

**NOTE:** the Midnight proof server is quite heavy. It is recommended that you allocate at least 16 GB of RAM to your docker environment, otherwise expect to have to restart the tests as the proof server hangs.

## Installing the Compact compiler

Install the pinned compiler with the `compact` launcher, then check it:

```sh
compact update 0.38.0
compact compile --version
```

The last line prints `0.38.0 (d542da7d7 2026-12-18)`. Never run a bare `compact update`: it installs the latest stable compiler, whatever it is, and the compile scripts use the launcher's default. On a machine you share, export `COMPACT_DIRECTORY` (a directory of your own) before installing and compiling, so that the launcher default of other users stays where it is. The signet-responder zk bundle (`yarn compile:signet-responder:zk`, which `yarn compile:zk` runs) is the one build that does not go through `compact compile`: it takes `zkir-v3` from `ZKIR_V3`, else from beside `~/.compact/bin/compactc`, else from beside the first `compactc` on `PATH`, so putting `$COMPACT_DIRECTORY/bin` first on `PATH` does not reach it while `~/.compact/bin/compactc` exists. Export `ZKIR_V3` too, set to the `zkir-v3` in the one platform folder under `$COMPACT_DIRECTORY/versions/0.38.0/`: `export ZKIR_V3="$(echo "$COMPACT_DIRECTORY"/versions/0.38.0/*/zkir-v3)"`.

## Matched Set

These versions move together. Bumping one alone produces a stack that compiles but does not interoperate, and the failure is usually silent: a responder that does not recognise a request simply never answers it.

Each component sits at the newest stable version that serves ledger 9 with compactc 0.38.0, and where no stable version does, at the newest release candidate. The table gives the reason for each version.

Nothing of the `@sig-net/*` 0.27 line interoperates with this set: its contracts, verifier keys, wire format and package APIs are all incompatible with 0.28's.

| Component | Version | Pinned in | Why this version |
| ------- | ------ | ------ | ------ |
| `@sig-net/*` npm packages and the `signet-midnight-serde` crate | 0.28.0-rc.3 | [`packages/*/package.json`](packages), [`packages/midnight-serde-rs/Cargo.toml`](packages/midnight-serde-rs/Cargo.toml) | This repository's release. |
| fakenet MPC responder | `ghcr.io/sig-net/fakenet:0.48.0` | [`docker-compose.yaml`](docker-compose.yaml) | It meets this set only through the chain and the deployed contracts. |
| Compact compiler | 0.38.0 | [`.github/workflows/ci.yml`](.github/workflows/ci.yml), [`.github/workflows/publish.yml`](.github/workflows/publish.yml), [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml) | The newest compiler release. |
| Compact launcher | 0.6.0 | [`.github/workflows/ci.yml`](.github/workflows/ci.yml), [`.github/workflows/publish.yml`](.github/workflows/publish.yml), [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml) | The newest launcher release. It installs compactc 0.38.0 with `compact update 0.38.0`. |
| Midnight node | 2.1.300 | [`docker-compose.yaml`](docker-compose.yaml) | The version Preview and Preprod run. Node 2.2.0-rc.1 is a release candidate that no public network runs. |
| Midnight indexer | 4.4.200 | [`docker-compose.yaml`](docker-compose.yaml) | The newest stable indexer that serves ledger 9. |
| Midnight proof server | 9.0.2 | [`docker-compose.yaml`](docker-compose.yaml) | The newest stable proof server that serves ledger 9. Proof server 10.0.0-rc.2 serves ledger 10. |
| `@midnightntwrk/compact-runtime-v1` | 0.23.0 | [`packages/*/package.json`](packages), `RUNTIME_VERSION` in [`packages/midnight-serde-conformance/src/toolchain.ts`](packages/midnight-serde-conformance/src/toolchain.ts) | The runtime that compactc 0.38.0's generated code imports and checks for. |
| midnight-js (`@midnightntwrk/midnight-js` and its `midnight-js-*` packages) | 7.0.0-rc.1 | [`packages/*/package.json`](packages) | The newest tagged release that binds `@midnightntwrk/compact-runtime-v1` 0.23.0. The stable midnight-js 6.0.0 binds `@midnight-ntwrk/compact-runtime` 0.22.0. |
| compact-js (`@midnightntwrk/compact-js`, `@midnightntwrk/compact-js-node`) | 6.2.0-rc.0 | [`packages/signet-contract-deploy/package.json`](packages/signet-contract-deploy/package.json) | The version midnight-js 7.0.0-rc.1 pins, and the newest release that binds `@midnightntwrk/compact-runtime-v1` 0.23.0. The stable compact-js 6.1.0 binds `@midnight-ntwrk/compact-runtime` 0.22.0. |
| `@midnightntwrk/platform-js` | 4.0.0 | [`packages/signet-contract-deploy/package.json`](packages/signet-contract-deploy/package.json) | The newest release, and the version midnight-js 7.0.0-rc.1 pins. |
| `@midnightntwrk/ledger-v9` | 1.0.2 | [`package.json`](package.json) resolutions | The newest release, and the version midnight-js 7.0.0-rc.1 pins. |
| `@midnightntwrk/onchain-runtime-v4` | 4.0.2 | [`package.json`](package.json) resolutions | The newest release, and the version midnight-js 7.0.0-rc.1 pins. |
| Midnight wallet SDK (`@midnightntwrk/wallet-sdk-*`) | per package, `wallet-sdk-facade` 5.0.1 | [`packages/signet-contract-deploy/package.json`](packages/signet-contract-deploy/package.json), [`packages/lib/package.json`](packages/lib/package.json), [`package.json`](package.json) resolutions (`wallet-sdk-address-format` 4.0.1) | The newest stable wallet SDK that serves ledger 9. `wallet-sdk-facade` 6.0.0-rc.0 serves ledger 10. |
| `effect` | 3.22.6 | [`package.json`](package.json) resolutions | The newest 3.x release: midnight-js 7.0.0-rc.1 and compact-js 6.2.0-rc.0 require `effect` ^3.22.1. |
| MinoCrab | `sig-net/minocrab` rev `b41babe`, with the `midnight-*` crates it locks (`midnight-ledger-v9` 1.0.2, `midnight-zkir` 3.2.0) | [`packages/signet-responder/minocrab/Cargo.toml`](packages/signet-responder/minocrab/Cargo.toml) | `midnight-zkir` 3.2.0 is the version of the `zkir-v3` that compactc 0.38.0 ships, and the other `midnight-*` crates are the versions midnight-node 2.1.300 locks. |

**NOTE:** the real MPC ([sig-net/mpc](https://github.com/sig-net/mpc)) serves contracts built from this set only once it adopts `signet-midnight-serde` 0.28, the crate that writes the attested output in Midnight's serialisation. Until then this set runs against the fakenet MPC responder alone.

**NOTE:** each fakenet release names the `@sig-net` version it was built against ([`fakenet-v*` tags](https://github.com/sig-net/solana-signet-program/tags)). The real-EVM integration flow reads the responder's output cache simulation on port 3040 (mapped by [`docker-compose.yaml`](docker-compose.yaml)), the fakenet twin of the MPC's output storage bucket (see [Output Recovery and Serialisation](#output-recovery-and-serialisation)).

# Packages

| Package | npm | What it is |
|---|---|---|
| [`packages/signet-midnight`](packages/signet-midnight) | `@sig-net/midnight` | Client-agnostic signet protocol library: shared Compact modules, TS twins of the wire structs, state readers, event decoders, request feed, crypto (epsilon derivation, secp256k1 ECDSA attestations) |
| [`packages/signet-signer`](packages/signet-signer) | `@sig-net/midnight-signer` | The signet signer: emits unverified request-notification events |
| [`packages/signet-responder`](packages/signet-responder) | `@sig-net/midnight-responder` | The response contract: `respond` and `respondBidirectional` emit unverified response events, proven with MinoCrab-compiled circuits checked against its Compact source |
| [`packages/signet-contract-deploy`](packages/signet-contract-deploy) | `@sig-net/midnight-contract-deploy` | Deploy tooling for the signet signer and the responder + the generic deploy/wallet plumbing |
| [`packages/midnight-serde-ts`](packages/midnight-serde-ts) | `@sig-net/midnight-serde` | Midnight's Compact serialisation in TypeScript (`compactSerialize`, `compactDeserialize`): the version bytes, then the value, for a documented type subset |
| [`packages/midnight-serde-conformance`](packages/midnight-serde-conformance) | repo-private | Checks both serde packages against compactc's own `serialize` and `deserialize`, and records the shared Rust replay corpus |
| [`packages/midnight-serde-rs`](packages/midnight-serde-rs) | `signet-midnight-serde` (crates.io) | Midnight's Compact serialisation in Rust (`serialize`, `deserialize`): the version bytes, then the value, for the same type subset |
| [`packages/test-caller-contract`](packages/test-caller-contract) | repo-private | Integration-testing caller contract: submit signature requests, verify the MPC's attestations in-circuit and settle every outcome kind (`executed`, `failed`, `unviable`), the smallest thing that drives the protocol. Testing only, not an integration example |
| [`packages/test-caller-contract-20-field`](packages/test-caller-contract-20-field) | repo-private | Integration-testing caller contract: the 20-field lockstep fixture proving the raw ledger readers resolve field numbers through the compiler's chunked (>15-field) state layout. Testing only |
| [`packages/integration-tests`](packages/integration-tests) | repo-private | The three e2e suites, the generic flow (submit → notification → MPC signature → in-circuit verify), the real-EVM flow (broadcast → attestation → in-circuit settlement of every outcome kind) and the Tron flow (the same verdicts on a local Tron chain), against the local docker stack (`docker-compose.yaml`: midnight node/indexer/proof server + anvil EVM + TRE Tron + fakenet MPC responder) |
| [`packages/lib`](packages/lib) | repo-private | Shared midnight-js provider adapters |
