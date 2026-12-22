# 001: Moving the sign bidirectional library into SDK modules

Status: Discussion

## Summary

The protocol documents describe three parties on the source chain: the application contract, the Signet contracts and **the library**, code we ship that is embedded in the application contract and that keeps the state the guarantees G1 to G5 depend on. On Midnight today the library is mostly a written recipe. `@sig-net/midnight` ships the wire types and the pure circuits (the request id, the attestation check), and every integrating contract writes the stateful half by hand: the outstanding requests, the last seen height, the acceptance checks, the removal on settle.

That half exists in at least three different tellings (the integrator guide in this repository, the test caller contract, and the two vaults in `sig-net/midnight-examples`), and they do not agree with each other.

This proposal looks at how OpenZeppelin ships stateful, initialisable Compact modules, confirms by compiling prototypes what Compact lets a library module own, and sets out four approaches:

- **A. A stateless toolkit.** More pure helpers and typed builders. The contract still declares all the state.
- **B. Stateful request modules.** The library owns the request state and the acceptance rules, as one shared core module plus one module per target chain. The contract writes its start and complete logic and nothing else.
- **C. A vault preset on top of B.** Deposit and withdraw of a foreign token as shielded coins, as an importable module, with swap and lend as optional extensions.
- **D. A generator.** A tool that writes the Compact glue and the TypeScript bindings from a declarative description of each action.

**Recommendation:** build B, with the stateless parts of A as its first pull request. Treat C as a second step that is decided once both vaults run on B, and keep it to deposit and withdraw. Take from D only a check that pins ledger paths.

## Sources

Every statement about existing code below was read at these commits:

| Source                                    | Commit                                                                                                  |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| This repository, `dev`                    | `9f7aae0`                                                                                               |
| `sig-net/midnight-examples`, pull request 173 | [`397871d`](https://github.com/sig-net/midnight-examples/tree/397871d2fc02fa0cfbb93f61491486b219ad7f65) |
| `sig-net/mpc`, `develop`                  | [`423268c`](https://github.com/sig-net/mpc/tree/423268cffc5d3ce84c52c99e8d984dab8a910fc9)               |
| `OpenZeppelin/compact-contracts`, `main`  | [`153990b`](https://github.com/OpenZeppelin/compact-contracts/tree/153990b609a5ce78e28797c6dc607d76f4ae1627) |

The section [How this was checked](#how-this-was-checked) lists the experiments and what each one showed.

## The problem

### What the protocol assigns to the library

[bidirectional-design.md §1.1](https://github.com/sig-net/mpc/blob/423268cffc5d3ce84c52c99e8d984dab8a910fc9/doc/bidirectional-design.md#11-library-inside-the-application-contract) gives the library its own state and two handlers. It marks as `SDK` the lines that `@sig-net/midnight` supplies, and says of the rest that it is code the integrator guide gives each contract to include, and that C1 to C4 hold for a contract that does.

In that pseudocode exactly two lines are marked `SDK`: computing the request id and verifying the attestation signature. The table maps the rest onto the code that exists.

| Library duty in the design                                              | Property | Tron vault                                                                 | ERC20 vault                                                            | Supplied by `@sig-net/midnight`                    |
| ----------------------------------------------------------------------- | -------- | -------------------------------------------------------------------------- | ---------------------------------------------------------------------- | -------------------------------------------------- |
| `attestation_key: KeyVersion -> PublicKey`                              |          | `mpcResponseKey` and `mpcKeyVersion`, one key                              | the same                                                               | nothing                                            |
| `last_seen: ChainId -> Height`                                          |          | the counter of `lastSeen: NumberedSet<RequestId>`                          | the same                                                               | nothing                                            |
| `outstanding: RequestId -> Entry`                                       |          | `requests`, the six event maps and the numbers in `lastSeen`               | `sentRequests`, the seven event maps and the numbers in `lastSeen`     | the map's type                                     |
| compute the request id                                                  |          | calls the SDK                                                              | calls the SDK                                                          | `calculate...RequestIdV1`                          |
| refuse an outstanding request id, or an unknown key version             | C1       | an `Identical request in flight` assert in each of six start circuits      | `recordSentRequest`                                                    | the `keyVersion == 2` assert                       |
| record `last_seen` in the new entry                                     | C2       | `recordRequest`                                                            | `recordSentRequest`                                                    | nothing                                            |
| notify the signer                                                       |          | `recordRequest`                                                            | written out in each of seven circuits                                  | the notification constructor                       |
| accept only a verified attestation of an outstanding request            | C3a, C3b | `recordAttestation`                                                        | `recordAttestation`                                                    | `verifyRespondBidirectionalAttestationV1`          |
| accept only a height above the entry's, then raise `last_seen`          | C3c, C3d | `recordAttestation`                                                        | `recordAttestation`                                                    | nothing                                            |
| remove the entry on acceptance only                                     | C4       | `settleRequest`                                                            | `settleRequest`                                                        | nothing                                            |
| run the application's `on_response`                                     |          | the six complete circuits                                                  | the seven complete circuits                                            | `verifyAttestedOutputV1`                           |

Code: [`recordRequest`](https://github.com/sig-net/midnight-examples/blob/397871d2fc02fa0cfbb93f61491486b219ad7f65/examples/tron-vault/contract/src/tron-vault.compact#L441), [`recordAttestation`](https://github.com/sig-net/midnight-examples/blob/397871d2fc02fa0cfbb93f61491486b219ad7f65/examples/tron-vault/contract/src/tron-vault.compact#L454) and [`settleRequest`](https://github.com/sig-net/midnight-examples/blob/397871d2fc02fa0cfbb93f61491486b219ad7f65/examples/tron-vault/contract/src/tron-vault.compact#L486) in the Tron vault, and [`recordSentRequest`](https://github.com/sig-net/midnight-examples/blob/397871d2fc02fa0cfbb93f61491486b219ad7f65/examples/erc20-vault/contract/src/erc20-vault.compact#L403), [`recordAttestation`](https://github.com/sig-net/midnight-examples/blob/397871d2fc02fa0cfbb93f61491486b219ad7f65/examples/erc20-vault/contract/src/erc20-vault.compact#L411) and [`settleRequest`](https://github.com/sig-net/midnight-examples/blob/397871d2fc02fa0cfbb93f61491486b219ad7f65/examples/erc20-vault/contract/src/erc20-vault.compact#L440) in the ERC20 vault.

### Three tellings that disagree

The stateful half of the library is written out in three places, and each differs from the other two:

- **The integrator guide** in this repository's [README](../../README.md#integrator-guide) declares `lastSeen` as a plain cell, warns that this version must not be shipped because every request and every attestation contends on that one value, and points to a buffer and flush pattern as the one to ship.
- **The test caller contract**, the SDK's own reference client, [skips the last seen check](../../packages/test-caller-contract/README.md). It has no `lastSeen` at all, so the contract this repository's end to end suites run against does not hold C2 or C3c.
- **The two vaults** on pull request 173 use neither the cell nor the flush. They track the height in a `NumberedSet`, whose `insertWithoutAdvancing` and `raiseTo` change the counter without reading it, so no two transactions contend. `NumberedSet` appears nowhere in this repository.

The vaults also made choices the design document does not describe, and a new integrator would have to rediscover each one:

- A stale attestation (a height at or below the request's number) is **recorded as unviable and closes the request**, where the design says it is dropped.
- Acceptance is **two transactions**: a permissionless `recordAttestation` that verifies the signature, then an owner gated complete circuit that runs the application's logic.
- Every request carries an **ownership commitment**, proven at complete.

The same facts are copied between the two vaults by hand. The `AttestationRecord` struct and `outcomeRefunds` are the same code in both files, and `recordAttestation` and the ownership commitment differ only in an error message and a domain tag. The ten argument call to `constructSignBidirectionalEventV1` is written out seven times in the ERC20 vault, and the ledger path of an event map is typed as a literal such as `[2, 7, 0, 0]` at thirteen sites across the two vaults, each of which a test has to pin against the compiler's output.

The off chain half has the same shape. The loops that wait for the MPC's signature, broadcast, wait for the attestation, rebuild the attested output and submit it sit in each example's `integration-tests/src/flows/`. The eight files that do this across the two vaults come to 1,344 lines, built on the readers the SDK exports, and none of them is importable by an application.

### What this costs

- A contract that leaves out the height check still compiles, deploys and passes its tests. G1 and G2 fail silently for it.
- A fix to the library logic, such as the move from the flush to `NumberedSet`, has to be made once per contract and once more in the guide.
- An audit of the protocol's Midnight side has no single file to read.

## What OpenZeppelin does

[`OpenZeppelin/compact-contracts`](https://github.com/OpenZeppelin/compact-contracts) is a library of Compact modules that own ledger state. Its [ARCHITECTURE.md](https://github.com/OpenZeppelin/compact-contracts/blob/153990b609a5ce78e28797c6dc607d76f4ae1627/ARCHITECTURE.md) states the design, and these parts of it apply directly here:

- **A module owns its ledger fields and an `initialize` circuit.** [`Ownable`](https://github.com/OpenZeppelin/compact-contracts/blob/153990b609a5ce78e28797c6dc607d76f4ae1627/contracts/src/access/Ownable.compact) declares `_owner` and `_isInitialized` inside the module, and every circuit asserts the flag. The consuming contract declares none of that state.
- **Composition is by delegation.** A contract imports a module under a prefix, calls its circuits and exposes them through its own wrappers. Nothing is inherited.
- **Mechanism, not policy.** Building blocks carry no authorisation. A leading underscore marks a circuit the consumer must gate (`_mint`, `_transferOwnership`).
- **Three layers.** Modules, then presets that compose modules into a ready shape (for example [`ZOwnableNativeShieldedToken`](https://github.com/OpenZeppelin/compact-contracts/blob/153990b609a5ce78e28797c6dc607d76f4ae1627/contracts/src/token/presets/ZOwnableNativeShieldedToken.compact)), then example contracts that are a constructor and a list of wrappers.
- **Generic modules.** A module takes types and sizes at import, such as `import "../presets/NativeShieldedTokenIssuer"<2> prefix NativeShieldedTokenIssuer_;`, and those are part of the wire format.
- **Ledger fields are surfaced by named import and export**, so the consuming contract's generated TypeScript reads them under plain names.
- **Witnesses are untrusted** and belong to the consumer. Modules take a secret as a circuit argument.
- **Compatibility tests pin digests, ledger slots and the circuit surface.** A failure there is a decision, not a test to repair.
- **Fresh deploys only.** There is no ledger migration, so a layout change is a new deployment.

Two of their findings are warnings for us:

- The compiler can give two imports of one stateful module **either one shared ledger slot or two separate ones**, depending on how the imports are written ([compact#270](https://github.com/LFDT-Minokawa/compact/issues/270)). OpenZeppelin removed its shared `Initializable` from every module for that reason, and each module now keeps its own flag.
- Their modules do not use contract to contract calls yet. Ours must: the request path ends in a call to the Signet signer.

Their library also overlaps ours. [`utils/EvmAbi`](https://github.com/OpenZeppelin/compact-contracts/blob/153990b609a5ce78e28797c6dc607d76f4ae1627/contracts/src/utils/EvmAbi.compact) builds ABI words (`uint8Word`, `uint64Word`, `uint128Word`, `boolWord`) as `Signet.compact` does (`numericAbiWord`, `boolAbiWord`, `evmAddressAbiWord`), and `access/Ownable` covers what both vaults write as a deployer commitment. `utils/EvmAbi`, `access/Ownable` and `security/Pausable` compile unchanged under this repository's compiler, 0.38.0-rc.1.

## What Compact allows

Prototype modules were compiled with compactc 0.38.0-rc.1 to find out what a library module can own. These results shape every approach below.

| Question                                                                                           | Result                                                                                                                                                                    |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Can a module own a sealed `SignetSigner`, maps and a `NumberedSet`, and make the cross contract call? | Yes.                                                                                                                                                                      |
| Can a generic module own a `SignBidirectionalEventMapV1` whose capacities are its parameters?         | Yes.                                                                                                                                                                      |
| Can a contract export a module's impure circuit as its own entry point?                               | Yes. `export { Tron_recordAttestation };` exports it under that prefixed name, and a named import (`import { recordAttestation } from ...`) exports it under the plain name. |
| Can two modules share one instance of a third?                                                        | Yes, when both import it by the same string and the same generic arguments.                                                                                               |
| What happens when the two import strings differ?                                                      | The shared module's state is **duplicated without any diagnostic**. One prototype compiled with two disconnected copies of the whole core, seven fields each.              |
| What happens when one generic module is imported twice with the same arguments?                       | The two imports are **one instance**. Two actions of the same shape then share one event map.                                                                             |
| Can a module learn the ledger path of its own fields?                                                 | No. The path the MPC needs is known only after the whole contract is compiled, and it moves when a field is added or an import is reordered.                              |
| Can a module call back into the contract that imports it?                                             | No. Passing a circuit as a module argument is refused (`invalid context for reference to function name`), so the library cannot call `on_response`.                       |

Two consequences follow for any stateful design:

- **The handler is inverted.** The library cannot run the application's `on_response`. The application's complete circuit calls the library's settle, which returns the attestation record, and then runs its own logic in the same transaction. This is the shape both vaults already have.
- **The ledger path has to be handed to the library**, and a wrong one is not a compile error. Whatever the approach, a check against the compiler's `contract-info.json` has to exist.

Circuit sizes of the prototype, from a full compile with proving keys:

| Circuit                                             | k   | Rows   |
| --------------------------------------------------- | --- | ------ |
| record an attestation (the ECDSA check)             | 16  | 57,942 |
| start a Tron request, calldata capacity of 2 words  | 14  | 13,459 |
| start a Tron request, calldata capacity of 8 words  | 14  | 14,305 |
| start a Tron request, calldata capacity of 16 words | 14  | 15,433 |
| settle (remove the entries, return the record)      | 9   | 338    |

Two things are worth reading from it. Unused calldata capacity is cheap, about 141 rows a word, so one event map wide enough for a contract's largest action costs little in the circuit. And the signature check dominates everything else, which is the reason to keep it in one circuit the library owns and out of every complete circuit.

## Approaches

The naming follows the request that prompted this proposal: one area for the cross chain request flow and one for vaulting. In Compact a module is imported by file path, so the two areas are folders under the package's `src/`, with a TypeScript entry point beside each:

```compact
import "@sig-net/midnight/src/Signet";
import "@sig-net/midnight/src/crosschain/SignetRequests" prefix Signet_;
import "@sig-net/midnight/src/crosschain/SignetTronRequests"<8, 38, 1, 4, 0, 0, 0> prefix Tron_;
```

```ts
import { awaitAttestation, submitAttestation } from "@sig-net/midnight/crosschain";
```

`Signet.compact` keeps its path and its content: it is the wire format, and every deployed client's source names it.

### A. A stateless toolkit

Add to the SDK everything that needs no ledger state, and leave the state in the contract.

- The record a verified attestation is stored as, with the stale rule and the output check beside it.
- Typed request builders, one per transaction kind, that take the application's fields and return the event with its request id. This is the Tron vault's own [`vaultSignedRequest`](https://github.com/sig-net/midnight-examples/blob/397871d2fc02fa0cfbb93f61491486b219ad7f65/examples/tron-vault/contract/src/tron-vault.compact#L668) made general.
- An ERC20 and TRC-20 module: `transfer` and `approve` calldata, the bool output schema and its Compact mirror.
- The off chain flows, described under [The off chain half](#the-off-chain-half).

A sketch of the module (not compiled):

```compact
module SignetAttestations {
  import CompactStandardLibrary;
  import "@sig-net/midnight/src/Signet";

  export struct AttestationRecord {
    blockHeight: Uint<64>;
    outputKind: OutputKind;
    serializedOutputLength: Uint<64>;
    outputHash: Bytes<32>;
  }

  // The record of a verified attestation, which is unviable with the empty output when stale.
  export pure circuit attestationRecord(attestation: RespondBidirectionalEventV1, stale: Boolean): AttestationRecord { ... }

  export pure circuit requireAttestedOutput<#n>(record: AttestationRecord, serializedOutput: Bytes<n>): [] { ... }

  export pure circuit outcomeRefunds(outputKind: OutputKind): Boolean { ... }
}
```

The contract after A still declares `signetSigner`, `mpcResponseKey`, `lastSeen`, `requests`, `attestations` and every event map, and still writes `recordRequest`, `recordAttestation` and `settleRequest`, now out of library parts:

```compact
export circuit recordAttestation(respondBidirectionalEvent: RespondBidirectionalEventV1): [] {
  const attestation = disclose(respondBidirectionalEvent);
  assert(verifyRespondBidirectionalAttestationV1(attestation, mpcResponseKey), "Invalid attestation signature");
  assert(lastSeen.member(attestation.requestId), "Request not started");
  assert(!attestations.member(attestation.requestId), "Attestation already recorded");
  attestations.insert(
    attestation.requestId,
    attestationRecord(attestation, attestation.blockHeight <= lastSeen.lookup(attestation.requestId))
  );
  lastSeen.raiseTo(attestation.blockHeight);
}
```

- **Moves into the SDK:** the repeated structs and pure rules, the calldata, the builders, the client flows.
- **Stays in the contract:** all the state and the order of the checks, which is where C1 to C4 live.
- **For it:** no change to any ledger layout, nothing breaking, and no exposure to the two import hazards. It can ship in a minor release.
- **Against it:** the library is still a recipe. A contract can still leave out the height check and compile, and the three tellings stay three.

### B. Stateful request modules

The library owns the request state and the acceptance rules. It is two kinds of module:

- **`SignetRequests`**, imported once: the signer, the attestation key of each key version, the outstanding entries and the recorded attestations. This is the design's `attestation_key` and `outstanding`.
- **One module per target chain**, `SignetTronRequests` and `SignetEvmRequests`: the chain's event map and its `lastSeen`. This is the design's `last_seen`, one per chain as the design requires, and the home of everything chain specific (Tron's admission checks, the EVM account nonce).

The snippets in this section were compiled with compactc 0.38.0-rc.1, both chain modules in one contract over one shared core.

The core, abridged to its ledger and its three state changes:

```compact
module SignetRequests {
  import CompactStandardLibrary;
  import "@sig-net/midnight/src/Signet";

  export sealed ledger _signer: SignetSigner;
  export ledger _attestationKeys: Map<Uint<8>, Secp256k1Point>;
  export ledger _outstanding: Map<RequestId, Outstanding>;
  export ledger _attestations: Map<RequestId, AttestationRecord>;

  export struct Outstanding {
    keyVersion: Uint<8>;
    owner: Bytes<32>;
    action: Uint<8>;
  }

  // C1, then the notification.
  export circuit _open(requestId: RequestId, entry: Outstanding, notification: SignBidirectionalEventNotification): [] {
    assert(!_outstanding.member(requestId), "SignetRequests: request outstanding");
    assert(_attestationKeys.member(entry.keyVersion), "SignetRequests: no attestation key for key version");
    _outstanding.insert(requestId, disclose(entry));
    _signer.signBidirectional(requestId, notification);
  }

  // C3a and C3b. The chain module decides `stale` (C3c) and raises its height (C3d).
  export circuit _record(respondEvent: RespondBidirectionalEventV1, stale: Boolean): [] {
    const requestId = respondEvent.requestId;
    assert(_outstanding.member(requestId), "SignetRequests: request not outstanding");
    assert(!_attestations.member(requestId), "SignetRequests: attestation already recorded");
    assert(
      verifyRespondBidirectionalAttestationV1(
        respondEvent, _attestationKeys.lookup(_outstanding.lookup(requestId).keyVersion)
      ),
      "SignetRequests: invalid attestation signature"
    );
    _attestations.insert(requestId, stale ? /* unviable, empty output */ : /* as attested */);
  }

  // C4.
  export circuit _close(requestId: RequestId, owner: Bytes<32>, action: Uint<8>): AttestationRecord {
    assert(_outstanding.member(requestId), "SignetRequests: request not outstanding");
    assert(_attestations.member(requestId), "SignetRequests: attestation not recorded");
    const entry = _outstanding.lookup(requestId);
    assert(entry.action == action, "SignetRequests: wrong action");
    assert(entry.owner == owner, "SignetRequests: not the requester");
    const record = _attestations.lookup(requestId);
    _outstanding.remove(requestId);
    _attestations.remove(requestId);
    return record;
  }
}
```

The Tron module, whole apart from one helper:

```compact
module SignetTronRequests<#maxCalldataWords, #lenOutputSchema, #pathDepth, #path0, #path1, #path2, #path3> {
  import CompactStandardLibrary;
  import "@sig-net/midnight/src/Signet";
  import "@sig-net/midnight/src/crosschain/SignetRequests" prefix Requests_;

  export ledger _requests: SignBidirectionalEventMapV1<TronTriggerSmartContractTxParams<maxCalldataWords>, lenOutputSchema>;
  export ledger _lastSeen: NumberedSet<RequestId>;

  export circuit request(
    keyVersion: Uint<8>,
    keyPath: Bytes<32>,
    owner: Bytes<32>,
    action: Uint<8>,
    txParams: TronTriggerSmartContractTxParams<maxCalldataWords>,
    outputSchema: Bytes<lenOutputSchema>
  ): RequestId {
    assertTronTriggerSmartContractTxParamsV1<maxCalldataWords>(txParams);
    const signEvent = disclose(
      constructSignBidirectionalEventV1<TronTriggerSmartContractTxParams<maxCalldataWords>, lenOutputSchema>(
        keyVersion, kernel.self(), keyPath, MPCSignatureAlgorithm.ecdsa,
        TxParamType.tronTriggerSmartContract, txParams, tronCaip2Id(),
        MPCDestination.unused, pad(64, ""), outputSchema
      )
    );
    const requestId = calculateTronTriggerSmartContractRequestIdV1<maxCalldataWords, lenOutputSchema>(signEvent);
    _requests.insert(requestId, signEvent);
    _lastSeen.insertWithoutAdvancing(requestId);
    Requests__open(
      requestId,
      Requests_Outstanding { keyVersion: signEvent.keyVersion, owner: owner, action: action },
      constructSignBidirectionalEventNotificationV1(
        kernel.self(),
        pathDepth as Uint<8>,
        [path0 as Uint<8>, path1 as Uint<8>, path2 as Uint<8>, path3 as Uint<8>]
      )
    );
    return requestId;
  }

  export circuit recordAttestation(respondEvent: RespondBidirectionalEventV1): [] {
    const attestation = disclose(respondEvent);
    assert(_lastSeen.member(attestation.requestId), "SignetTronRequests: request not outstanding");
    Requests__record(attestation, attestation.blockHeight <= _lastSeen.lookup(attestation.requestId));
    _lastSeen.raiseTo(attestation.blockHeight);
  }

  export circuit settle(requestId: RequestId, owner: Bytes<32>, action: Uint<8>): Requests_AttestationRecord {
    const id = disclose(requestId);
    const record = Requests__close(id, owner, action);
    _requests.remove(id);
    _lastSeen.remove(id);
    return record;
  }
}
```

A contract that uses it, whole:

```compact
import CompactStandardLibrary;
import "@sig-net/midnight/src/Signet";
import "@sig-net/midnight/src/crosschain/SignetRequests" prefix Signet_;
import "@sig-net/midnight/src/crosschain/SignetTronRequests"<8, 38, 1, 4, 0, 0, 0> prefix Tron_;

import { recordAttestation } from "@sig-net/midnight/src/crosschain/SignetTronRequests"<8, 38, 1, 4, 0, 0, 0>;
export { recordAttestation };

export enum Action { deposit, withdraw }
export ledger initialised: Boolean;
export ledger deposits: Map<RequestId, Uint<64>>;
witness callerSecretKey(): Bytes<32>;

pure circuit ownership(salt: Bytes<32>, sk: Bytes<32>): Bytes<32> {
  return upgradeFromTransient(transientHash<Vector<2, Bytes<32>>>([sk, salt]));
}

constructor(signer: SignetSigner) {
  Signet_setSigner(signer);
}

export circuit initialise(attestationKey: Secp256k1Point, tronHeight: Uint<64>): [] {
  assert(!initialised, "Already initialised");
  initialised = true;
  Signet__setAttestationKey(2, attestationKey);
  Tron__raiseLastSeen(tronHeight);
}

export circuit startDeposit(salt: Bytes<32>, amount: Uint<64>, tx: TronTriggerSmartContractTxParams<8>): RequestId {
  const requestId = Tron_request(
    2, pad(32, "vault"), disclose(ownership(salt, callerSecretKey())), Action.deposit as Uint<8>,
    disclose(tx), pad(38, "[{\"name\":\"success\",\"type\":\"bool\"}]")
  );
  deposits.insert(requestId, disclose(amount));
  return requestId;
}

export circuit completeDeposit(requestId: RequestId, salt: Bytes<32>, serializedOutput: Bytes<3>): [] {
  const record = Tron_settle(requestId, disclose(ownership(salt, callerSecretKey())), Action.deposit as Uint<8>);
  if (record.outputKind == OutputKind.executed) {
    Signet_requireAttestedOutput<3>(record, disclose(serializedOutput));
  }
  // The application's own on_response: mint, refund, release.
  deposits.remove(disclose(requestId));
}
```

The compiled contract's ledger is the core's four fields, then `_requests` at index 4 and `_lastSeen` at index 5, then the application's own. The `1, 4, 0, 0, 0` in the import is that path of `_requests`.

The EVM module is the same shape with one addition, the vault account's nonce. The ERC20 vault's `vaultNonces` and its start and send split move into the module as a reservation:

```compact
  export ledger _accountNonces: NumberedSet<Uint<64>>;
  export ledger _reservations: Map<RequestId, Uint<64>>;

  // Takes the account's next nonce under a caller chosen key, without reading the counter.
  export circuit reserveNonce(reservation: Uint<64>): [] {
    assert(!_accountNonces.member(disclose(reservation)), "SignetEvmRequests: reservation in use");
    _accountNonces.insert(disclose(reservation));
  }

  // The request at the nonce the reservation took. `settle` releases the reservation.
  export circuit requestAtReservedNonce(
    reservation: Uint<64>, keyVersion: Uint<8>, keyPath: Bytes<32>, owner: Bytes<32>, action: Uint<8>,
    call: EvmCall<maxCalldataWords>, outputSchema: Bytes<lenOutputSchema>
  ): RequestId { ... }
```

The ERC20 vault's `startReplaceNonce` belongs here as well. The design document names it as the general way out of a request that is never answered: "A cancel transaction that uses up the replay protection, itself requested through `sign_bidirectional`". It needs nothing of the vault except the nonce, which the module holds.

#### One instance per chain, or one per action

A chain module can be imported once per target chain, as above, or once per action, as the earlier branch described under [Earlier work](#earlier-work) did.

|                         | One instance per chain                                                    | One instance per action                                                 |
| ----------------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Event maps and paths    | one map and one path per chain                                            | one map and one path per action (six in the Tron vault)                 |
| Calldata capacity       | the largest action's, with smaller ones padded, at about 141 rows a word  | exact per action                                                        |
| Telling actions apart   | an `action` tag in the outstanding entry                                  | membership of the action's own map                                      |
| `recordAttestation`     | one circuit per chain                                                     | one circuit per chain, in the core                                      |
| Same arguments hazard   | does not arise: one import per chain                                      | two actions of one shape silently share a map unless their paths differ |

This proposal recommends one instance per chain: fewer paths to pin, no silent sharing, and a cost the measurement shows to be small. It rests on one thing still to be confirmed end to end, that the MPC reads a request whose calldata capacity and schema width exceed what the action uses. `Signet.compact` documents both (the digest walks used slots only, and the schema is NUL padded to its width), and the vaults already run capacity 2 and capacity 8 maps.

#### Handing the path to the library

Three ways, all workable:

- **Generic sizes at import**, as in the snippets. The path is a compile time constant and costs nothing at runtime. The import line carries magic numbers.
- **A sealed ledger field** set in the constructor. Readable from outside, one cell read a request.
- **A circuit argument** from the application at each request, as today.

Whichever is chosen, the SDK should ship the check: a function that takes the compiler's `contract-info.json` and fails when the path the contract passes is not the path of `_requests`, and when any library field appears more than once. Both vaults already keep a `ledger-paths.test.ts` that does the first half by hand.

#### What B changes

- **Moves into the SDK:** all of C1 to C4, the event maps, `lastSeen`, the attestation record, the stale rule, the signer notification, the EVM account nonce and its replacement.
- **Stays in the contract:** which requests it makes, what it stores beside each, who may complete one, and what a verdict means for its own state.
- **For it:**
  - The design's library exists as code. A contract that imports it holds C1 to C4 without its author reading the proof.
  - One telling. The guide shrinks to "import these and write your handler", and the test caller holds the height check because it cannot leave it out.
  - Key versions and several target chains are supported by construction, where each vault has one of each.
  - One place to audit and to fix.
- **Against it:**
  - The library owns part of the contract's ledger layout, so a library upgrade that adds a field is a redeploy of every client. This is already the rule for both vaults, and it should be said in the SDK's release notes.
  - The two import hazards are real and silent. The mitigation is one canonical import string, written in the module's header, and the shipped check.
  - Policy has to be chosen once for everyone: whether a stale attestation closes the request, and whether ownership is the library's concept or the application's. See [Open questions](#open-questions).
  - The examples lose some of their value as a text that shows the whole protocol in one file. The modules' headers have to carry that.

### C. A vault preset on top of B

The two vaults share far more than the request machinery. Both hold a registry of allowed tokens, mint a shielded coin whose colour is derived from the token, take a flat fee in the token's own coin at start, and refund the surrendered amount on a failed or unviable verdict. C packages that as a module, the way OpenZeppelin packages a token as a preset over its building blocks.

Which actions are general enough to belong in it:

| Action                | General?                                                                                                                                                     | Where it goes                                                   |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| Deposit               | Yes. `transfer(vault, amount)` signed by the depositor's derived account, mint on success. The same on EVM and Tron.                                         | the vault module                                                |
| Withdraw              | Yes. Burn, `transfer(dest, amount)` signed by the vault's account, re-mint on failure.                                                                       | the vault module                                                |
| Approve               | Partly. Needed only because the vault's account lets another contract spend, which is a swap and lend concern. The calldata is general.                      | the ERC20 calldata module, called by an extension               |
| Replace nonce         | Yes for EVM, and not vault specific.                                                                                                                         | `SignetEvmRequests` (approach B)                                |
| Swap                  | No. `exactOutputSingle` on a Uniswap V3 style router, with a pool fee, a slippage cap and change. Another venue is another circuit.                          | an optional extension, `vault/extensions/UniswapV3Swap`         |
| Supply and redeem     | Partly. ERC-4626 `deposit` and `redeem` are a standard, so one extension serves any compliant share token, but the choice of token is the application's.     | an optional extension, `vault/extensions/Erc4626Lend`           |

So the answer to whether swap and lend belong in the general set is no: they are extensions over a deposit and withdraw core, and an application imports the ones it wants.

A sketch of the consuming contract (not compiled):

```compact
import "@sig-net/midnight/src/crosschain/SignetRequests" prefix Signet_;
import "@sig-net/midnight/src/crosschain/SignetTronRequests"<8, 38, 1, 4, 0, 0, 0> prefix Tron_;
import "@sig-net/midnight-vault/src/SignetTronTokenVault"<8, 38, 1, 4, 0, 0, 0> prefix Vault_;
import "@sig-net/midnight-vault/src/extensions/Erc4626Lend"<8, 38, 1, 4, 0, 0, 0> prefix Lend_;

constructor(signer: SignetSigner, deployer: Bytes<32>) {
  Signet_setSigner(signer);
  Vault_setDeployer(deployer);
}

export circuit addAllowedToken(token: Bytes<20>, fees: Vault_TokenFees, factor: Uint<64>): [] {
  Vault_assertDeployer(callerSecretKey());
  Vault__addAllowedToken(token, fees, factor);
}

export circuit startDeposit(tx: Vault_TxFields, request: Vault_DepositRequest): RequestId {
  return Vault_startDeposit(callerSecretKey(), tx, request);
}

export circuit completeDeposit(requestId: RequestId, serializedOutput: Bytes<3>, mintNonce: Bytes<32>): [] {
  Vault_completeDeposit(callerSecretKey(), requestId, serializedOutput, mintNonce);
}
```

The vault contract becomes a constructor, its administration wrappers and one wrapper per action it offers, as OpenZeppelin's example contracts are.

What the two vaults do differently today, which a shared module has to settle or take as a parameter:

- The Tron vault counts coins in units of a per token `factor`. The ERC20 vault mints base units.
- The Tron vault treats one token (`usdtAddress`) as successful whatever its `transfer` returns. The ERC20 vault reads the bool.
- The ERC20 vault keeps an `Action` enum and two ownership commitments. The Tron vault has one commitment and tells actions apart by their maps.
- Fee limits (Tron) and gas parameters (EVM) are different administration surfaces.

- **For it:** an application that wants "hold this foreign token as a shielded coin" imports a module. The two vault examples stop being 1,279 and 1,546 line contracts.
- **Against it:**
  - It is application logic, and `@sig-net/midnight` is chain plumbing that has to serve any client contract. C belongs in a package of its own (shown above as `@sig-net/midnight-vault`), with its own version and audit scope, so that a change to fee policy never forces a release of the protocol package.
  - Money handling in a shared module raises the bar: every application inherits its mint and refund rules.
  - The examples repository exists to show integrators the whole integration. A vault that is twelve wrappers shows them a library.
  - The differences listed above are unsettled. Building C before B has run in both vaults would freeze them by accident.

### D. A generator

Describe each action once in TypeScript and generate the Compact glue, the path constants and the typed client from it.

```ts
export default defineSignetContract({
  name: "tron-vault",
  chains: { tron: { kind: "tronTriggerSmartContract" } },
  actions: {
    withdraw: {
      chain: "tron",
      signer: { path: "vault" },
      call: { signature: "transfer(address,uint256)", returns: "bool" },
    },
    supply: {
      chain: "tron",
      signer: { path: "vault" },
      call: { signature: "deposit(uint256,address)", returns: "uint256" },
    },
  },
});
```

`signet-midnight generate` would then write a Compact file with one event map, one request circuit and one settle circuit per action, at each action's exact calldata capacity and schema width, the ledger paths read back from a trial compile, and a TypeScript client with `startWithdraw`, `awaitWithdrawAttestation` and so on.

- **For it:**
  - It removes the path problem and both import hazards, since it emits plain top level code with no shared module instances.
  - Selectors, schemas and output widths come from the ABI signature, which removes a class of hand typed constants (`Bytes<34>`, `Bytes<3>`, the four selector bytes).
  - The typed client comes for free.
- **Against it:**
  - Generated Compact is what gets proved and audited, and nobody wrote it. Every generator release changes it.
  - A new build step and a new tool to maintain, in a workspace that otherwise has none.
  - The library logic would live in templates, a fourth telling, unless the generator emits calls into B's modules, in which case B is needed anyway.
  - It moves further from how OpenZeppelin's users, and so Midnight developers generally, expect to consume a library.

One piece of D is worth taking whatever else is chosen: reading the selector, the schema, the widths and the ledger paths from the compiler's output and the ABI signature, as checks and as TypeScript helpers.

## Comparison

|                                              | A. Toolkit     | B. Request modules          | C. Vault preset            | D. Generator              |
| -------------------------------------------- | -------------- | --------------------------- | -------------------------- | ------------------------- |
| C1 to C4 held by the library                 | No             | Yes                         | Yes (through B)            | Depends on the templates  |
| Protocol code left in a vault                | most of it     | start and complete logic    | wrappers                   | a description file        |
| Changes a client's ledger layout             | No             | Yes                         | Yes                        | Yes                       |
| Exposed to the import hazards                | No             | Yes, with a shipped check   | Yes                        | No                        |
| Reads like OpenZeppelin's library            | Partly         | Yes                         | Yes                        | No                        |
| Evidence it compiles                         | builds on existing code | prototype compiled, both chains | not prototyped     | not prototyped            |
| Size of the work                             | small          | medium                      | large, and after B         | large                     |

## Recommendation

Build B with one module instance per target chain, in this order:

1. **The stateless parts of A.** The attestation record and its pure rules, the ERC20 calldata module, and the off chain flows. Nothing breaks, and B uses all of it.
2. **`SignetRequests` and `SignetTronRequests`**, with the test caller contract moved onto them (which gives it the height check it lacks), simulator tests for C1 to C4, the replay tests for contention that the Tron vault has, a compatibility test that pins the ledger fields and the circuit surface, and the path check.
3. **`SignetEvmRequests`**, with the account nonce reservation and the nonce replacement.
4. **Both vaults moved onto the modules** in `sig-net/midnight-examples`, and the integrator guide rewritten around the import. The measure of success is that neither vault declares `lastSeen`, `attestations` or an event map, and that every circuit's k is no higher than it is today.
5. **Then decide C**, with the differences between the two vaults in front of us, and as a separate package.

D is not recommended beyond the checks named above.

## The off chain half

The contract is half of what an integrator copies. The other half is the client: wait for the signature, verify it, assemble and broadcast the transaction, wait for the attestation, rebuild the attested output and submit both. The SDK exports the parts (the readers, the verifiers, the transaction assemblers) and each example composes them in its test package.

With B the SDK knows the shape of the library's ledger fields in any client contract, so it can ship the composition, typed against those fields and a small interface for the contract's own circuits:

```ts
import { awaitAttestation, awaitSignedTransaction, submitAttestation } from "@sig-net/midnight/crosschain";

const signed = await awaitSignedTransaction({ reader, requestId, mpcRootPublicKey });
await broadcast(signed);
const outcome = await awaitAttestation({ reader, requestId, attestationKey, chain: tron });
const recordedKind = await submitAttestation({ contract: vault, outcome });
```

Candidates, each of which exists today in an example: the attestation poll with output recovery, the submit that tolerates another wallet landing the same attestation first, the Tron window with its retry on an identical request, and the read of an attested `uint256`. This work does not depend on the choice between A and B and can start first.

Two packaging facts to change with it: the package's `exports` name `.` and `./testing` only, and its `files` ship `src/*.compact`, which does not reach a subfolder.

## Open questions

1. **A stale attestation: drop it, or close the request as unviable?** The design drops it (C3c). The vaults close the request and refund, so that an identical request made again after its first answer does not stay open for ever. The library has to choose one, and the design document should then say the same.
2. **Is ownership the library's concept?** The design has no owner: any accepted response runs the handler. Both vaults gate completion on a commitment. B as sketched stores an opaque `owner` the application computes, which keeps witnesses out of the library. The alternative is to leave it out of the core.
3. **Does the MPC accept padded capacity and schema width** in every case the one instance per chain layout produces? To be confirmed in the end to end suite before step 2 is merged.
4. **Which way does the path reach the library**, of the three under [Handing the path to the library](#handing-the-path-to-the-library)?
5. **Should the SDK reuse OpenZeppelin's modules** where they overlap (`EvmAbi`, `Ownable`)? They compile under our compiler, and their package is an alpha whose own build pins compiler 0.36.0.
6. **Where does C live**, if it is built: a new package in this repository, or the examples' published contract packages?

## Earlier work

The branch `bernard/sdk-stateful-modules` of this repository (`9a2decf`, five commits from 5 December 2026) and the branch of the same name in `sig-net/midnight-examples` (`ef89f43`) built an earlier form of B: a `SignetRequestQueue<Action>` core and a `SignetQueuedEvmRequests` module imported once per action, with a fixture contract and simulator tests, and the ERC20 vault moved onto them (39 files, 835 lines added and 1,523 removed).

It is built on the buffer and flush design, which the vaults have since replaced with `NumberedSet`, and it is 168 commits behind `dev`, so it is a source of ideas and not a base to continue from. What it established and this proposal keeps:

- A stateful, generic module that makes the cross contract call works in practice.
- Passing the ledger path as generic sizes at import.
- The rule that a module instance is identified by its import string and its generic arguments, which the experiments here confirmed on the current compiler.

## How this was checked

All experiments used compactc 0.38.0-rc.1, the compiler this repository pins, in a scratch folder outside the repository. The prototype sources are the snippets under approach B, with imports resolved through `COMPACT_PATH`.

| Claim                                                              | Check                                                                                                                                                                      |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The modules of approach B compile                                  | `compact compile --skip-zk` of a contract importing the core, the Tron module and the EVM module. Ten ledger fields, the core's four appearing once.                       |
| Differing import strings duplicate a module's state                | The same sources with the core imported as `"./SignetRequests"` from the chain module and `"../lib/SignetRequests"` from the contract: seventeen ledger fields, the core's seven twice. |
| Identical generic arguments are one instance                       | Two imports of one generic module with the same arguments under two prefixes: one `_requests` field.                                                                        |
| A module's circuit can be a contract entry point                   | `contract-info.json` lists `Signet_accept` and, with a named import, `recordAttestation`.                                                                                   |
| A circuit cannot be a module argument                              | The compiler refuses `import M<Field, h>;` with "invalid context for reference to function name h".                                                                         |
| Circuit sizes                                                      | A full compile, with proving keys, of the prototype at calldata capacities 2, 8 and 16.                                                                                     |
| OpenZeppelin's `EvmAbi`, `Ownable` and `Pausable` compile for us   | `compact compile --skip-zk` of a contract importing the three from their checkout.                                                                                          |
| `NumberedSet` is absent from this repository                       | `git grep -c NumberedSet` on `dev` returns no file.                                                                                                                         |
| Counts of repeated code in the vaults                              | `grep -c` over the two contract sources at the commit above.                                                                                                                |

Not checked: nothing here was run on a simulator or a live stack. The prototypes show what compiles and what it costs to prove, not that the modules behave correctly, which is what step 2 of the recommendation has to establish with tests.
