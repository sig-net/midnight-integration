# Integration Tests: the signet-caller e2e suites

Everything that needs a **running stack** lives here (nowhere else in the
repo touches a network from tests). The pipeline has a shared setup half
and three flow files:

- **Setup** (`src/setup/`, run by vitest **globalSetup** — see
  `vitest.config.ts`): environment preflight → deploy the `SignetEvmTarget`
  EVM contract → deploy the `SignetTronTarget` contract on TRE → resolve or
  generate the wallet seeds → preflight root
  funding + fund the role wallets → MPC key derivation → zk-compile + deploy
  the signet signer and the signet responder → persist the fakenet
  hand-off values to `.env`
  (append-only) + start the responder container → zk-compile + deploy the
  caller contract → derive `MPC_RESPONSE_KEY` → fund the caller's derived
  EVM sender → fund the caller's derived Tron account. Runs ONCE
  in vitest's main process before ANY test file, including single-file runs.
  Every step that produces a value skips itself when its env var is already
  set (the hand-off steps: when the values are already in `.env` / the
  responder already runs with them); the funding steps check balances and
  top up only a shortfall. The setup pipeline also prepares the EVM side for the
  real-EVM flow: it deploys the `SignetEvmTarget` contract (hardhat compile
  + anvil deploy) and funds the caller's derived EVM sender from the anvil
  dev funder account. It prepares the Tron side the same way for the Tron
  flow: it deploys the `SignetTronTarget` contract (the same hardhat
  compile, paris EVM target, deployed through TRE's `deploycontract`) and
  funds the caller's derived Tron account with TRX from TRE's dev funder
  account (private key `0x00…01`). The generic flow itself never
  broadcasts: its request exists to be SIGNED, and it reads the EVM chain
  only for the derived sender's nonce.
- **The generic flow file** (`tests/signet-caller-e2e.test.ts`, `--bail 1`): one
  ordered pipeline whose tests run in source order and feed each other
  through module-scoped state —
  1. `initialise` — pin the caller's MPC response key on-chain. The key is
     derived from the caller contract's OWN address (the MPC's key version 2
     attestation key, which signs respond-bidirectional events), so it only
     exists after the deploy and cannot be a constructor argument: the
     contract pins the key via this one-shot circuit instead. Idempotent
     across reruns.
  2. `submitSignatureRequest` — drive the caller contract's request circuit
     (contract-fixed minimal calldata) and read the request back MPC-style
     from the raw ledger.
  3. Golden notification: the submit emitted a decodable
     `SignBidirectionalEvent` event on the signet signer declaring
     the stored request's id, read through the indexer's contract-events
     query and the shared event decoders, exactly as the MPC reads it.
  4. `pollSignatureResponse` — the fakenet's ECDSA response arrives on the
     signet responder and verifies against the caller's epsilon-derived
     account.
  5. `verifyBoolResponse`: verify an ECDSA respond-bidirectional attestation
     (the MPC's signature over the digest of the request id, block height,
     output kind, output width and output hash) in-circuit and consume
     the request. The event never carries the
     output, so the circuit takes the output bytes as an argument
     and checks them against the width and hash the signature covers. The
     fakenet only attests after observing a broadcast on the target
     chain (a leg this generic exercise deliberately omits), so the
     attestation is signed in-test with the MPC response key derived from
     the suite's shared `MPC_ROOT_KEY` and the caller contract address (the
     same derivation the fakenet uses).
- **The real-EVM flow file** (`tests/signet-caller-evm-e2e.test.ts`): the
  continuation past signing. The caller contract requests calls against the
  `SignetEvmTarget` Solidity contract, the suite broadcasts the MPC-signed
  transaction on the local anvil chain, the fakenet observes the mined
  execution and posts its attestation, and the suite recomputes the attested
  bytes from the mined call's trace, checks the fakenet's output cache holds
  exactly those bytes, picks the attestation that verifies over them, and
  verifies it in-circuit. Every outcome kind reaches settlement:
  - `executed`: `isEven` and `checkAndDouble` mine and return data, settled
    by the verify circuit of the width their output schema derives (3 and
    35 bytes, the two version bytes included). `checkAndDouble`'s verify
    deserialises the output in-circuit, narrows the attested uint256 to
    `Uint<128>` with `checkedTruncationU128`, and the suite checks the
    amount it recorded on the ledger. `requireEven(6)` mines and returns
    nothing under the empty output schema `[]`, so the fakenet attests the
    two version bytes alone and `verifyEmptyResponse` deserialises and
    settles them at width 2.
  - `failed`: `revertIf(true)` mines reverted (status 0). The fakenet
    attests it over an EMPTY output and the suite settles it with the
    caller's width-0 `verifyFailureResponse`, checking the recorded verdict.
  - `unviable`: a request signed at the nonce the `isEven` broadcast then
    spends, never broadcast itself. Once `isEven` mines, the fakenet attests
    the request unviable at the block that spent the nonce (the suite finds
    that block independently) and the same width-0 circuit settles it.

  Self-sufficient (its own idempotent initialise stage), so it
  never depends on the generic flow file having run first.
- **The Tron flow file** (`tests/signet-caller-tron-e2e.test.ts`): the
  same continuation on a local Tron chain (the compose `tron` service,
  TRE). The caller contract requests `TriggerSmartContract` calls against
  the `SignetTronTarget` Solidity contract through its Tron circuits
  (`submitTronIsEvenRequest`, `submitTronRevertIfRequest`, bool-schema
  requests in the map at field 9). Each submit names a fresh TaPoS window: the
  current head block as reference, its timestamp, an expiration and a fee
  limit. The MPC signs the transaction id (sha256 of the raw transaction
  it assembles with the derived Tron account as owner);
  `getSignedTronTransaction` attaches the verified signature and the suite
  broadcasts the result through `/wallet/broadcasthex`. The fakenet reads
  the solidified receipt and attests the verdict. An execution is attested
  over the receipt's `contractResult` decoded with the bool schema (three
  bytes: the two version bytes, then the bool). The suite rebuilds those
  bytes from the same receipt with `evmTraceOutputFromTronReceipt` and
  `executedEvmRespondOutput`.
  `verifyTronResponse` settles an execution at width 3 and
  `verifyTronFailureResponse` a failure at width 0; both record the verdict
  in `tronVerdicts`. One leg per outcome kind:
  - `executed`: `isEven(6)` returns true, attested at its receipt's block.
  - `failed`: `revertIf(true)` reverts, attested at its receipt's block.
  - `unviable`: an `isEven(7)` request whose window closes 180 seconds
    after its reference block is signed and never broadcast. The pinned
    fakenet signs a Tron request whatever its window; the window only has
    to close within the expiry stage's 8-minute poll. Once the
    solidified chain passes the expiration, the fakenet attests it
    unviable at the first solidified block at or past it (the suite finds
    that block independently).

  TRE produces a block only when a transaction arrives, and the fakenet
  never sends one. So every wait on a solidified receipt or an expiry runs
  inside the block pusher (`src/tron-block-pusher.ts`), which sends a
  1-sun TRX transfer from the dev funder every 2 seconds. Every run submits
  fresh requests (fresh windows), so the Tron flow has no request-id
  resume variables. Self-sufficient like the real-EVM flow.

The unit tests beside them (`tests/env-file.test.ts`,
`tests/funding-split.test.ts`, `tests/local-evm.test.ts`,
`tests/local-tron.test.ts`, `tests/mpc-keys.test.ts`) run offline under plain `yarn test`; each flow file
gates itself with `describe.skipIf(!process.env.RUN_INTEGRATION_TESTS)`.

## Prerequisites

- **Local dev stack**: `docker compose up -d` at the repo root — Midnight
  (node :9944, indexer :8088, proof server :6300) plus the `evm` service
  (anvil, :8545) and the `tron` service (TRE `tronbox/tre:2.0.0`, java-tron
  HTTP API on :9090). TRE is ready once `curl http://127.0.0.1:9090/admin/accounts`
  lists its "Available Accounts"; the setup refuses to run its Tron steps
  before that. The Tron flow deploys and broadcasts on this chain, and the
  fakenet reads solidified receipts from it (`FAKENET_TRON_RPC_URL`,
  defaulting to the in-network `http://tron:9090`). The real-EVM flow broadcasts on this chain (target
  contract deploy, signed-transaction broadcast, output tracing by the
  responder), and the fakenet responder's config also needs it reachable to
  boot (`FAKENET_EVM_RPC_URL`, defaulting to the in-network
  `http://evm:8545`).
- **compact compiler** on PATH, then `yarn install` + `yarn compile` from
  the root.
- **Rust via rustup**: the setup builds signet-responder's MinoCrab zk
  bundle (`yarn compile:signet-responder:zk`) unless
  `MIDNIGHT_RESPONDER_CONTRACT_ADDRESS` is set; its
  `minocrab/rust-toolchain.toml` pins the toolchain.
- For the signature-response leg: the fakenet MPC responder — the `fakenet`
  compose service (image pinned in the root `docker-compose.yaml`, built from
  [sig-net/solana-signet-program](https://github.com/sig-net/solana-signet-program)).
  **The setup starts it for you**: right after deploying the signet signer
  and the responder it appends `MPC_ROOT_KEY`,
  `MIDNIGHT_SIGNER_CONTRACT_ADDRESS` and
  `MIDNIGHT_RESPONDER_CONTRACT_ADDRESS` to `.env`
  (append-only — existing lines are never touched; a conflicting value is a
  hard error, never an overwrite) and runs the compose command below —
  `--force-recreate` only when the values newly landed in `.env`, plain
  `up -d` (a no-op on a running responder) otherwise. Set `FAKENET_MANAGED=0`
  to manage the responder yourself (e.g. responder development via
  `yarn response` in a solana-signet-program checkout). Manual commands:

  ```sh
  docker compose --profile fakenet up -d --force-recreate fakenet
  docker logs -f fakenet-responder     # responder log
  docker compose pull fakenet          # pull the pinned image (bump its tag in docker-compose.yaml on a fakenet-v* release)
  ```

  The Tron flow needs a responder with Tron support (it signs Tron
  requests and watches their receipts on `TRON_RPC_URL`). The service's
  image is `FAKENET_IMAGE`, defaulting to the pinned tag. To run a locally
  built image, build it from a solana-signet-program checkout (from its
  repo root: `docker build -f fakenet-signer/Dockerfile -t fakenet:tron-local .`)
  and set `FAKENET_IMAGE=fakenet:tron-local` in the repo-root `.env` (or the
  shell) before the setup starts the responder. A responder without Tron
  support never signs a Tron request, and the Tron flow's signature poll
  times out.

  The container's config interpolates from the same repo-root `.env`
  (`MIDNIGHT_*`, `MPC_ROOT_KEY`, … with in-network defaults when unset), so
  pointing the stack at another environment is a `.env` change.

## Running

```sh
# All three from the repo root. Run 'yarn compile' first.
yarn test:integration-tests                            # all three flow files
yarn test:integration-tests:signet-caller-e2e          # just the generic (broadcast-free) caller flow file
yarn test:integration-tests:signet-caller-evm-e2e      # just the real-EVM flow file (broadcast, attestation, output cache, settlement)
yarn test:integration-tests:signet-caller-tron-e2e     # just the Tron flow file (TRE broadcast, verdict attestation, settlement)
```

Either way the globalSetup pipeline runs first — setup is never skipped by
narrowing the selection.

### Wallets: one root funds three roles

The suite runs from a single funded wallet. One **root** wallet holds the
funds and pays out to three **role** wallets — `deployer` (deploys the
contracts), `invoker` (drives the caller circuits) and `mpc responder` (the
fakenet responder's fee-paying wallet). Root itself does no test work.

Each wallet's seed is read from `.env` when present, otherwise generated and
persisted there (append-only), and every wallet's addresses are printed. So
reruns reuse the same wallets; deleting a seed line regenerates that wallet.

- **undeployed:** root defaults to the genesis mint wallet, so the roles are
  funded from genesis at runtime — a fresh run is fully automatic.
- **deployed (e.g. preview):** root is generated on the first run, which then
  **STOPS at the root preflight** and prints root's NIGHT address. Fund it via
  the faucet, then rerun: root funds the three roles and the suite proceeds.

### Against a deployed network (e.g. preview)

1. `NETWORK_ID=preview` is the whole configuration: the network's endpoints
   are built in (override one with `MIDNIGHT_NODE_URL` or
   `MIDNIGHT_NODE_INDEXER_URL` if needed, the WS twin derives from the
   latter). The proof server stays local, so keep one running at
   `MIDNIGHT_NODE_PROOF_SERVER_URL`, default `http://127.0.0.1:6300`.
2. First run: the setup generates root + the three role seeds into `.env`,
   then stops printing root's NIGHT address. Fund it at the network's faucet,
   which the stop message names (`MIDNIGHT_FAUCET_URL` overrides it).
3. Rerun: root funds the roles (a weighted split of root's balance: three
   shares to the deployer, one to every other role, one kept by root, or
   `FUND_CHILD_NIGHT` each) and
   the pipeline runs to the end. The fakenet responder needs its container
   endpoints pointed at preview too (the `MIDNIGHT_*` compose vars).

Every other setup step (MPC keys, compile/deploy, fakenet hand-off) behaves
exactly as on the local stack, and the same `.env`-skip rules apply: set a
contract address to skip its compile+deploy.

Every setup step that produces a value is **skippable via `.env`**: when
its variable is set, the
step verifies it and logs `SKIPPED`, so a populated `.env` goes straight to
the contract calls (~2 min total). Unset, the step does the work, prints
the value to save — and for the fakenet hand-off values
(`MPC_ROOT_KEY`, `MIDNIGHT_SIGNER_CONTRACT_ADDRESS` and
`MIDNIGHT_RESPONDER_CONTRACT_ADDRESS`) **appends them to `.env` itself and
starts the responder container**, so nothing blocks on a human between
deploy and the flow. A fresh deployment is ONE run: globalSetup
zk-compiles the contracts (~10+ min: background it), deploys them, hands off to the responder mid-setup, and the flow files run to the
end (5 tests in the generic flow, 30 in the real-EVM flow, 22 in the Tron
flow).

**Redeploying after a circuit change?** Any `.compact` edit that alters a
circuit, struct layout, or the request-id hash domain needs fresh deploys:

1. Comment out `MIDNIGHT_SIGNER_CONTRACT_ADDRESS`,
   `MIDNIGHT_RESPONDER_CONTRACT_ADDRESS` and
   `MIDNIGHT_CALLER_CONTRACT_ADDRESS` in `.env` (delete the appended lines
   or comment them). A change to the responder alone needs only its own
   line commented out.
2. Rerun the suite from the repo root:
   ```sh
   yarn test:integration-tests
   ```
3. The setup re-keygens, redeploys, and recreates the responder container
   itself (`--force-recreate` exactly when the hand-off values newly land in
   `.env`, which re-reads `.env` and resets the responder's LevelDB private
   state). One run, no manual hand-off.

**TIP:** If you are using Claude Code you can ask it to run this for you
using this [skill](../../.claude/skills/e2e/SKILL.md): it will comment out
the address vars, rerun the suite and watch the run for you.

## Environment variables

| Variable | Purpose | Default |
|---|---|---|
| `RUN_INTEGRATION_TESTS` | Opt-in gate (real env only, not `.env`); `test:integration-tests` sets it | unset (flow file skips) |
| `NETWORK_ID`, `MIDNIGHT_NODE_*` | Midnight endpoints (deploy-package config); `undeployed` \| `preview` \| `preprod` \| `mainnet` | `undeployed` (local stack) |
| `BLOCKFROST_PROJECT_ID` | Blockfrost project token for the network (deploy-package config), a secret | required on `preprod` and `mainnet` unless both the node and the indexer URL are set |
| `MIDNIGHT_FAUCET_URL` | The faucet the root-preflight stop message names when root needs funding on a deployed network (deploy-package config) | built in for `preview` and `preprod` (none otherwise) |
| `ROOT_SEED` | Funds the role wallets; does no test work. Faucet-funded on a deployed network | genesis seed `00…01` (undeployed); generated (deployed) |
| `DEPLOYER_SEED`, `INVOKER_SEED`, `MPC_RESPONDER_SEED` | The role wallets (deploy / invoke / fakenet responder); generated + persisted to `.env` and funded from root, or set to reuse | generated on the first run and persisted to `.env` (reused after that) |
| `FUND_CHILD_NIGHT` | NIGHT (base units) to move from root into each role wallet that needs funding | unset (split root's balance by weight: deployer 3 shares, every other role 1, root keeps 1) |
| `MIDNIGHT_SIGNER_CONTRACT_ADDRESS`, `MIDNIGHT_RESPONDER_CONTRACT_ADDRESS`, `MIDNIGHT_CALLER_CONTRACT_ADDRESS` | Deployed contracts: set to skip compile+deploy | deployed by setup (signet and responder appended to `.env` automatically, caller printed: save it to skip redeploys) |
| `MPC_ROOT_KEY` | Fakenet signer root key | generated (random) by setup, appended to `.env` |
| `MPC_SECP256K1_PUBKEY` | MPC root public key | derived from root key |
| `MPC_RESPONSE_KEY` | The MPC respond-bidirectional key for the caller contract (pinned on-chain by the flow's initialise leg) | derived from root key + caller contract address |
| `FAKENET_MANAGED` | `0` = setup neither writes the hand-off values to `.env` nor touches the responder container — you run the responder yourself (responder development) | unset (setup manages the responder) |
| `FAKENET_EVM_RPC_URL` | EVM endpoint as reachable from the fakenet CONTAINER (compose-only; not read by the tests) | `http://evm:8545` |
| `EVM_RPC_URL` | The host-side EVM JSON-RPC endpoint the tests and EVM setup steps use (anvil) | `http://127.0.0.1:8545` |
| `EVM_TARGET_CONTRACT_ADDRESS` | The deployed `SignetEvmTarget` Solidity contract: set with code at the address to skip hardhat compile + deploy (a codeless address redeploys) | deployed by setup |
| `FAKENET_IMAGE` | The fakenet responder image the compose `fakenet` service runs (compose-only; not read by the tests). The Tron flow needs one with Tron support | `ghcr.io/sig-net/fakenet:0.48.0` (the pinned tag) |
| `FAKENET_TRON_RPC_URL` | java-tron HTTP API as reachable from the fakenet CONTAINER, passed as its `TRON_RPC_URL` (compose-only; not read by the tests) | `http://tron:9090` |
| `TRON_RPC_URL` | The host-side java-tron HTTP API the tests and Tron setup steps use (TRE) | `http://127.0.0.1:9090` |
| `TRON_TARGET_CONTRACT_ADDRESS` | The deployed `SignetTronTarget` contract (base58 `T…`): set with code at the address to skip hardhat compile + TRE deploy (a codeless address redeploys) | deployed by setup |
| `MPC_OUTPUT_CACHE_URL` | The fakenet's output cache simulation, down to its object prefix: where the real-EVM flow reads each attestation's cached bytes through `MpcOutputCacheReader` | `http://localhost:3040/v1/fakenet` |
| `CALLER_EVM_REQUEST_ID_ISEVEN` | Resume the real-EVM `isEven` pipeline with an existing request id, skipping its submit prove | unset |
| `CALLER_EVM_REQUEST_ID_CHECKANDDOUBLE` | Resume the real-EVM `checkAndDouble` pipeline with an existing request id, skipping its submit prove | unset |
| `CALLER_EVM_REQUEST_ID_REQUIREEVEN` | Resume the real-EVM `requireEven` pipeline with an existing request id, skipping its submit prove | unset |
| `CALLER_EVM_REQUEST_ID_REVERTIF` | Resume the real-EVM `revertIf` pipeline with an existing request id, skipping its submit prove | unset |
| `CALLER_EVM_REQUEST_ID_SUPERSEDED` | Resume the real-EVM superseded-request (unviable) leg with an existing request id, skipping its submit prove | unset |
| `TRUST_PREBUILT_ZK_KEYS` | `1` = setup skips `compile:*:zk` when prover keys are already present. CI-only: the CI cache is keyed on the contract sources, so present ⇒ fresh; locally stale keys would poison deploys — never set it by hand | unset |
| `CALLER_REQUEST_ID` | Resume an in-flight request, skipping the (heavy) submit prove | unset |
| `STEP_THROUGH` | `1` pauses before each setup step and each test (hit enter) — interactive debugging only, never unattended | unset |

## Gotchas

- A Tron flow wait (receipt, expiry or attestation) timing out with
  `block pusher: filler transfer failed` warnings means TRE is down or its
  dev funder is drained: `docker logs local-tron`, or recreate the `tron`
  service (a fresh TRE also needs `TRON_TARGET_CONTRACT_ADDRESS` unset or
  it is redeployed automatically).

- The signature-poll test timing out while everything else passes means the
  MPC responder is down or watching a stale signet signer or responder
  address —
  `docker logs fakenet-responder`.
- Proof failures surface as `Failed Proof Server response … 400`; the real
  error is in `docker logs midnight-proof-server`.
- midnight-js persists private state in `midnight-level-db/` keyed by seed;
  `rm -rf midnight-level-db` resets it.
- In the `test:integration` script, `--bail 1` must stay LAST: the
  file-scoped script appends its `tests/<name>.test.ts` filter after it,
  and a trailing BOOLEAN flag (`--disable-console-intercept`) would swallow
  that filter as its value — vitest then silently runs EVERY test file.
