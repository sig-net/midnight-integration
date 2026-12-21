---
name: contract-change
description: >
  Playbook for changing a Compact contract in this workspace and fully
  retesting it end-to-end. Use when extending or modifying a contract circuit
  or struct (packages/*-contract, packages/signet-responder), extending the
  generic caller e2e to drive it, or lifting shared protocol code into the
  signet-midnight seed. Covers
  the layer architecture, the MPC request/response pipeline (which stage maps
  to which circuit and test), the change→compile→retest decision tree (rerun
  vs redeploy), the TS-twin / descriptor lockstep that silently breaks
  proofs, and the infra failures that surface mid-retest. Defers RUNNING the
  stack to /e2e and the non-negotiable rules to AGENTS.md.
---

# contract-change: change a contract and retest it end to end

Plain markdown on purpose: any agent or human can follow it. This is the
*connective* knowledge: how a single change threads through the layers and
how to prove it. It does not restate what already has a home:

- **Non-negotiable rules** (seed lives once, never a TS twin of a pure circuit,
  simulator-only unit tests, the deploy split, no emitted JS, always
  `build && test`) → root [`AGENTS.md`](../../../AGENTS.md) and each package's own
  `AGENTS.md`. Read them: this skill assumes them.
- **Running / redeploying the stack** (fakenet responder hand-off, pacing,
  failure playbooks) → the [`/e2e`](../e2e/SKILL.md) skill.

## The five layers, and the one question that places any change

Every change belongs to exactly one layer. Ask: *is this protocol machinery,
the central notifier, the responder, a client contract, or the driver?*

| Layer | Package | Owns | NEVER holds |
|---|---|---|---|
| **Seed SDK** | `packages/signet-midnight` | Client-agnostic protocol: request/response structs, request-id hashing, secp256k1 ECDSA attestations, the `CompactType` descriptors and readers, `pureCircuits` (compiled `circuits.compact`) | Anything specific to one client contract |
| **Signet signer** | `packages/signet-signer` | The one central contract every client cross-contract-calls to emit a `SignBidirectionalEvent` event. The MPC discovers requesters by polling ITS events | Application logic, per-client state |
| **Responder** | `packages/signet-responder` | The contract the MPC posts its responses to: `respond` and `respondBidirectional` emit them as events clients poll. Its zk bundle comes from the MinoCrab twin in `minocrab/` | Anything a client calls |
| **Client contract** | `packages/test-caller-contract` | One requester's circuits + ledger. The caller is the SMALLEST possible client: submit requests (contract-fixed calldata, plus one circuit per real-EVM target method), verify the MPC's ECDSA attestation in-circuit and settle every outcome kind (`executed` at the schema's packed width, `failed` and `unviable` at width 0). Seals the signet signer address at deploy and pins the MPC response key once after deploy, through `initialise` | Reusable protocol code (that belongs in the seed). Business logic beyond what exercising the signet signer needs |
| **Driver** | `packages/integration-tests` | Orchestration a downstream app would do: build circuit args, submit calls via midnight-js, poll the signet responder, verify responses. The e2e drives the caller THROUGH these sequences | Rules a contract should enforce |

Placement rule of thumb: **if a second contract would ever want it, it goes in
the seed** (`signet-midnight`), never copied into a client. If it decides
what THIS client allows, it goes in the client contract. If it is
fetch/poll/submit sequencing, it goes in the integration tests (or a
downstream app). See AGENTS.md "Shared plumbing lives ONCE" and the
per-package `AGENTS.md`.

## The MPC request/response pipeline

A request is a round trip across all five layers. Each stage maps to a
concrete circuit or e2e leg (see
`packages/integration-tests/tests/signet-caller-e2e.test.ts` for the broadcast-free
flow and `signet-caller-evm-e2e.test.ts` for the broadcast flow). Know this
map before touching any stage:

1. **Request**: the client circuit (`submitSignatureRequest`) builds the
   contract-enforced calldata, inserts the request into its request index,
   and cross-contract-calls the signet signer to emit a
   `SignBidirectionalEvent` event. The e2e recomputes the
   request id off-chain (`calculateRequestId`) and asserts it landed on the
   ledger.
2. **Discover + sign**: the MPC responder (external, `/e2e` starts it) polls
   the **signet signer's** notification events, resolves the request from
   the requester's RAW ledger, signs the EVM tx, and posts a signature
   response to the signet responder.
3. **Poll signed tx**: the e2e reconstructs a typed ethers `Transaction`
   from the request + response and verifies it recovers to the caller's
   epsilon-derived account.
4. **Settle**: the client's verify circuits (`verifyBoolResponse`,
   `verifyCheckAndDoubleResponse`, `verifyEmptyResponse`,
   `verifyFailureResponse`) verify a
   secp256k1 ECDSA attestation IN-CIRCUIT against the response key pinned at
   initialise, over the request id, block height, output kind and the
   attested output, route on the verified kind, and **remove the request**
   (double-settle protection). The fakenet only attests after observing a
   broadcast, so the generic e2e signs its attestation in-test from the
   suite's `MPC_ROOT_KEY` (the same key material the fakenet holds), while
   the real-EVM e2e settles the fakenet's own posts, `failed` (a reverted
   call) and `unviable` (a nonce another transaction took) included.

The reader that stages 2–4 lean on (`SignetRequestResponseReader`) reads RAW
ledger/state exactly as the MPC does: the same view on both sides is the point.

## The change → retest decision tree

**1. Classify the change.**

- **TS-only** (reader, descriptor, seed TS helper, e2e sequencing): no
  recompile of circuits. `yarn compile` is still needed once if
  `src/managed/` is absent.
- **`.compact` edit that does NOT alter a circuit's proof** (comment, a
  non-hashed rename): `yarn compile` (default `--skip-zk`) regenerates
  `src/managed/`. Simulator tests and typecheck are enough.
- **`.compact` edit that alters a circuit, a struct layout, or the request-id
  hash domain**: the proving keys change. This forces a **redeploy**.

**2. Verify in-process first (fast, no stack).**

- `yarn build && yarn test` in the member you touched (AGENTS.md: `tsx`
  and vitest do NOT typecheck, so "it runs" is not verification). Root
  `yarn compile` (skip-zk) wipes prover keys, the `build` of signet-signer
  and signet-responder gates on their keys, and the test caller's unit tests
  read the signet and test-caller verifier keys: restore with `yarn compile:zk`
  before a root build or test, and never build while a zk compile is still
  running.
- Contract packages carry simulator unit tests (`tests/contract.test.ts`)
  that exercise circuits in-process via `compact-runtime`. Add the happy
  path AND the reject cases there: it is the cheapest place to prove a
  circuit change.

**3. Retest end to end.** Hand off to [`/e2e`](../e2e/SKILL.md):

- **TS-only or skip-zk change** → `/e2e` (rerun): setup steps skip against
  the kept addresses, and only the flow re-runs. ~2 min. A skip-zk compile
  deletes the prover keys the flow proves with: restore them first with
  `yarn compile:signet-signer:zk` and `yarn compile:test-caller-contract:zk`.
- **Circuit/struct/hash change** → `/e2e redeploy`: zk keygen (~10+ min) +
  the responder hand-off, all in one run. Background it.
- **signet-responder circuit change**: change the circuit in
  `src/signet-responder.compact` and `minocrab/src/circuits.rs` together.
  `yarn compile:signet-responder:zk` refuses to build until both accept the
  MPC's call with the same public inputs. That call is built by the pinned
  `minocrab-publisher`, so a changed argument or payload layout also needs
  a minocrab rev bump (part of the matched set). The build then fails on
  `minocrab/artifacts.sha256` until the lock is regenerated deliberately
  (new keys mean a redeploy). The pinned fakenet only joins a
  responder with the published keys, so an end-to-end retest also needs a
  release, a rebuilt fakenet image and a pin bump (see the parity bullet in
  [`/e2e`](../e2e/SKILL.md)).

**4. Reuse completed work to iterate on a late stage.** To exercise only the
settle leg without re-proving a submit, set `CALLER_REQUEST_ID=<an existing
request id>` before `/e2e` (the real-EVM flow's legs have their own
`CALLER_EVM_REQUEST_ID_*` vars, listed in the integration-tests README):
the submit leg short-circuits and the suite reaches your stage on real state
(the run prints the id as it goes).

## Sharp edges that fail silently

- **TS twins and hand-composed descriptors must move in lockstep with the
  `.compact` structs.** The seed's readers decode ledger bytes with hand-written
  `CompactType` descriptors (field order + alignment) and reconstruct request
  ids with `calculateRequestId`. These are the *sanctioned* exception to
  AGENTS.md's "never a TS twin of a pure circuit" rule: they exist only because
  the generic request circuits are type-parameterized and cannot be compiled.
  Change a struct's fields or order in Compact and you MUST change its descriptor
  to match byte-for-byte. A mismatch does not throw at the boundary: it decodes
  garbage or breaks proof agreement downstream. Everything that CAN be compiled
  must instead be called as `pureCircuits.<name>`, never re-ported in TS.
- **Ledger field ordering is load-bearing.** A client contract's request maps
  can sit at ANY ledger field: each notification the contract registers names
  the ledger-tree path of the map (`requestsPathDepth` and `requestsPath`), and the MPC reads
  the authenticated request from that position knowing only the contract
  address. The test caller keeps its two per-schema-width maps at fields 3 and
  6 (its `requestLog` List deliberately occupies field 0), so the positions its
  submit circuits pass in the notification are 3 and 6. Reordering ledger
  declarations changes those positions: the notification literals (and any
  reader configured with a `requesterRequestsPath`) must move with them.
- **Keep enums in hashed structs ≥ 2 variants**: a 1-variant enum hashes as a
  zero-width atom and desynchronizes the compiler from the ledger (see the
  `TxParamType` padding variant in `packages/signet-midnight/src/signet-requests.ts`).
- **A client seals the signet signer address at deploy and pins the MPC
  response key once after it, through `initialise`.**
  Its EVM accounts are epsilon-derived from its contract address, so a
  redeploy moves them. On the local loop the derived EVM sender holds only
  free anvil ETH, so this costs nothing.

## Infra failures that surface during retest (not your change)

- **Proof server OOM: container `Exited (137)`.** Heavy circuits can exhaust
  its memory. Symptom: `ECONNREFUSED 127.0.0.1:6300` mid-proving. Fix:
  `docker restart midnight-proof-server`, re-run the stage (reuse the request
  id per step 4).
- **`DustDoubleSpend` (node `Custom error: 196`)** on a contract call. A stale
  local wallet dust view spent an already-consumed dust nullifier. Transient:
  a fresh wallet session (rerun) resyncs and picks unspent dust. Confirm in
  `docker logs midnight-node`.
- **Stages 2–4 hang** if the MPC responder is down or watching a stale signet
  contract or responder address. `/e2e` covers the hand-off.

## Worked shape: add a circuit + its test

1. Decide the layer (usually: circuit in a client contract, any reusable
   struct/helper in the seed).
2. Write the circuit in the `.compact`. If it consumes/produces a signet struct,
   confirm the seed already models it, and add/extend the struct AND its
   descriptor together if not.
3. `yarn compile` in the contract package, then add simulator tests for the
   happy path and every reject.
4. `yarn build && yarn test` in each touched member.
5. Extend the flow file that fits (`signet-caller-e2e.test.ts` for an
   broadcast-free leg, `signet-caller-evm-e2e.test.ts` for one that broadcasts) with a
   leg that drives the new circuit and asserts a publicly-observable effect (a
   ledger insert/removal is stronger than a return value).
6. Retest per the decision tree. Assert on RAW ledger state read back through
   the same reader the MPC uses.
