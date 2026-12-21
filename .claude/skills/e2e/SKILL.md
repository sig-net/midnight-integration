---
name: e2e
description: Run the integration e2e suite (packages/integration-tests), the
  signet-caller flows (generic and real-EVM) against the local docker stack.
  From a fresh clone to a green suite, reruns against kept contract
  addresses, or clean redeploys after a circuit change, including the
  fakenet MPC responder hand-off. Use whenever running, re-running, or
  re-deploying the e2e stack.
---

# e2e: run the integration suite

This runbook is plain markdown on purpose: any agent or human can follow it.
The pipeline itself (the globalSetup steps + the flow
file) is documented in `packages/integration-tests/README.md`. This file is
the *operational* knowledge around it. Setup (wallet seeds and funding, MPC keys,
compile, deploy, fakenet hand-off) runs in vitest globalSetup before ANY
test, including single-file runs.

The default run covers THREE flow files: the generic flow (broadcast-free: its
request exists to be SIGNED, never broadcast, 5 online tests) and the
real-EVM flow (38 online tests), which broadcasts the MPC-signed
transactions on the compose `evm` service (anvil, :8545), recomputes each
attested output from its trace and checks the fakenet's output cache
simulation on :3040 (`MPC_OUTPUT_CACHE_URL`, default
`http://localhost:3040/v1/fakenet`) holds the same bytes. The real-EVM
flow drives all three outcome kinds to in-circuit settlement: `executed`
(isEven, checkAndDouble, and requireEven, which returns nothing), `failed` (revertIf mines reverted) and
`unviable` (a signed request whose nonce the isEven broadcast spends).
The Tron flow (22 online tests) drives the same three verdicts on the
compose `tron` service (TRE, :9090): it broadcasts the MPC-signed Tron
transactions, and a signed request that expires unbroadcast is the
`unviable` leg. It needs a fakenet image with Tron support
(`FAKENET_IMAGE`, see `packages/integration-tests/README.md`), and TRE
only produces blocks while the flow's block pusher sends filler transfers.

## Fresh-clone quickstart (zero to green)

```sh
corepack enable
yarn install
compact compile --version    # must print 0.38.0-rc.1; if not, install it (ground rules)
cargo --version              # Rust via rustup: setup builds signet-responder's MinoCrab bundle
yarn compile                 # run before the suites
docker compose up -d          # node :9944, indexer :8088, proof server :6300, anvil :8545, TRE :9090
cd <repo-root>
yarn test:integration-tests > /tmp/caller-e2e.log 2>&1 &
```

Watch the log. No pre-existing `.env` is required: the setup creates it when
it appends the generated wallet seeds, then appends the fakenet hand-off
values (`MPC_ROOT_KEY`, `MIDNIGHT_SIGNER_CONTRACT_ADDRESS`,
`MIDNIGHT_RESPONDER_CONTRACT_ADDRESS`). Appends never
modify existing lines, and a value that conflicts with the shell
environment is a hard error, never an overwrite. The first run zk-compiles EVERY contract (~10–25 min of
keygen, machine-dependent: background the run and never diagnose a hang
from duration alone), deploys them, starts the responder mid-setup, and the
flow files run to the end (generic flow 5/5, real-EVM flow 38/38, Tron
flow 22/22). Save the
printed
`MIDNIGHT_CALLER_CONTRACT_ADDRESS` into `.env` so the next run skips
compile + deploy (the signet and responder addresses are appended
automatically).

## Modes

- **`/e2e`** (default): rerun against the addresses already in `.env`.
  Every skippable setup step logs `SKIPPED`, then the flow runs (~2 min).
  The `SignetEvmTarget` deploy still runs unless `EVM_TARGET_CONTRACT_ADDRESS`
  is set to an address with code (setup never appends it to `.env`), and the
  funding checks run every time.
- **`/e2e redeploy`**: a circuit changed (any `.compact` edit that alters a
  circuit, struct layout, or the request-id hash domain): comment out
  `MIDNIGHT_SIGNER_CONTRACT_ADDRESS`, `MIDNIGHT_RESPONDER_CONTRACT_ADDRESS`,
  `MIDNIGHT_CALLER_CONTRACT_ADDRESS`, `MPC_RESPONSE_KEY` and any `CALLER_*`
  resume ids in `.env` (delete the appended lines or comment them; a
  responder-only change needs only its own line out), then run as in
  the quickstart. The setup re-keygens, redeploys, and **recreates the
  responder itself** (`--force-recreate` exactly when hand-off values newly
  land in `.env`: that re-reads `.env` AND resets the responder's LevelDB
  private state). One run, no manual hand-off. The local loop funds the
  derived EVM sender only with free anvil ETH, so there is nothing to sweep.

## Ground rules (violating these wastes 10+ minutes per mistake)

- Run from the repo root: `yarn test:integration-tests` (or the file-scoped
  `yarn test:integration-tests:signet-caller-e2e`, the setup pipeline runs
  first either way).
- **NEVER run a bare `compact update`**: it installs whatever stable is
  latest, which drifts from the pin and changes every compiled key.
  Launcher 0.5.3 does not list 0.38.0-rc.1, so `compact update 0.38.0-rc.1`
  alone fails with `Couldn't find version 0.38.0-rc.1`. Install it with the
  README's "Installing the Compact compiler" recipe (unpack the release zip
  into `${COMPACT_DIRECTORY:-$HOME/.compact}/versions/0.38.0-rc.1/<target>/`,
  then `compact update 0.38.0-rc.1`). That moves the launcher default for
  everything sharing that directory: on a shared machine export
  `COMPACT_DIRECTORY` (a directory of your own) before the recipe and every
  compile, and `ZKIR_V3` to the `zkir-v3` in its
  `versions/0.38.0-rc.1/<target>/`, since the MinoCrab build otherwise takes
  the one beside `~/.compact/bin/compactc`.
- Background any run that may zk-compile: redirect to a log file and watch
  it. Never sit on a foreground call with a 2-minute timeout.
- **Never set `STEP_THROUGH=1` in an unattended run**: it pauses for stdin
  before every step/test and hangs forever.
- `TRUST_PREBUILT_ZK_KEYS=1` is CI-only (its key cache is keyed on the
  contract sources). Locally, stale prover keys poison deploys: let the
  address-var skip logic decide instead.
- The suite is `vitest --bail 1`: it stops at the first failure. vitest's
  `No test files found, exiting with code 1` after a failure means
  globalSetup THREW: read the `Unhandled Error` block below it, not the
  test-discovery message.

## Fakenet responder hand-off

The setup manages the responder by default: after deploying the signet
contract and the signet responder it appends `MPC_ROOT_KEY`,
`MIDNIGHT_SIGNER_CONTRACT_ADDRESS` and `MIDNIGHT_RESPONDER_CONTRACT_ADDRESS`
to `.env` (docker compose interpolates the `fakenet` service's environment from
that file) and runs
`docker compose --profile fakenet up -d [--force-recreate] fakenet`
(`ghcr.io/sig-net/fakenet:0.48.0`, built from
sig-net/solana-signet-program, Midnight-only via `DISABLE_SOLANA`).

- Healthy startup (`docker logs -f fakenet-responder`) prints
  `MidnightMonitor: polling signet signer events at <signet address>`.
  The responder DISCOVERS requester contracts through the signet signer,
  no caller address needed, and posts its responses to the signet
  responder.
- `FAKENET_MANAGED=0` = you run the responder yourself (responder
  development: `yarn response` in a solana-signet-program checkout with the
  current signet and responder addresses in its `.env`). The setup then leaves the container
  alone and appends no hand-off values to `.env`. That checkout consumes the
  published `@sig-net/midnight` / `@sig-net/midnight-responder` from npm — the same releases the pinned
  image bundles — so by default no linking of any kind is involved. Rotate
  the responder's `fakenet-signer/midnight-level-db` aside, set its `.env`
  `MPC_ROOT_KEY` / `MIDNIGHT_WALLET_SEED` (the funded `MPC_RESPONDER_SEED`)
  / `MIDNIGHT_SIGNER_CONTRACT_ADDRESS` / `MIDNIGHT_RESPONDER_CONTRACT_ADDRESS`
  from this repo's values, and start it AFTER the deploys print the fresh
  addresses. Only one responder may
  run: the output cache simulation binds :3040.
- **Local library linking is opt-in ONLY.** Run the tarball flow below ONLY
  when the user explicitly asks for it ("yarn link", "local library
  linking", "link the local packages into the responder", or equivalent).
  Never adopt it on your own initiative, even when this repo carries
  `@sig-net/midnight` / `@sig-net/midnight-responder` changes the published
  packages lack (a decoder, event layout or hash): the default way to land
  such a change is to release the packages, re-release the image on them,
  and bump the pin (see prover/verifier parity below). When linking IS
  requested, link as PACKED TARBALLS, which is what makes yarn apply each
  package's `publishConfig` (the dev `exports` point at raw `src/*.ts`, the
  published ones at `dist`):

  ```sh
  # here, after any .compact or SDK edit
  yarn compile:signet-responder:zk  # REQUIRED once: the responder build
                                    # hard-fails without src/managed/keys
  yarn workspace @sig-net/midnight pack
  yarn workspace @sig-net/midnight-responder pack
  ```

  then in `fakenet-signer/package.json` point both deps at the tarballs
  (`"file:../../<this-repo>/packages/signet-{midnight,responder}/package.tgz"`)
  and `yarn install`. Verify with
  `node -e "console.log(require.resolve('@sig-net/midnight-responder/managed/compiler/contract-manifest.json'))"`:
  it must land under `dist/managed`, with `dist/managed/keys` beside it.
  Prefer this over `yarn link` on the raw directories even when the user
  says "yarn link": a symlinked package resolves its own
  `@midnightntwrk`/wasm deps from THIS repo's `node_modules`, giving two
  onchain-runtime instances across the boundary. Refresh cycle after each
  edit (classic yarn caches `file:` tarballs by name@version and pins their
  checksum):
  `yarn cache clean @sig-net/midnight @sig-net/midnight-responder && rm -rf node_modules/@sig-net && yarn install --update-checksums --check-files`.
  That refresh can silently keep the OLD tarball (yarn 1 reuses its
  `npm-@sig-net-<name>-<version>-<hash>` cache entry under an unchanged
  name@version, and the responder then runs the stale SDK with no error, its
  feed just never finds a request). Before `yarn install`, delete
  `"$(yarn cache dir)"/npm-@sig-net-*` and `"$(yarn cache dir)"/.tmp` and check
  `ls "$(yarn cache dir)" | grep sig-net` prints nothing. After it, confirm the
  installed copy is the one you packed:
  `diff -rq node_modules/@sig-net/midnight/dist <this-repo>/packages/signet-midnight/dist`
  (only `.map` files may differ). A rerun after a failed generic flow dies in
  submit with `Request already exists`: resume with
  `CALLER_REQUEST_ID=<id from the failed run>` instead.
  The tarball also gives prover/verifier parity for free: the responder
  proves with the same keys the deploy used.
- Prover/verifier parity: the image carries the responder's zk keys from
  the published `@sig-net/midnight-responder` npm package, and it joins the
  deployed responder through midnight-js `findDeployedContract`, which
  compares the verifier key of EVERY operation, not only the one it calls.
  The join throws `ContractTypeError: Following operations: … are undefined
  or have mismatched verifier keys` on any mismatch, no post ever happens,
  and the poll test times out with nothing in the test output to explain it.
  `packages/signet-responder/minocrab/artifacts.sha256` locks the bundle's
  hashes, so `yarn compile:signet-responder:zk` fails on any key the
  published release would not carry. To land a real responder change:
  update the lock, release the packages, rebuild and re-release the image on
  them, then bump the pin here. Only when the user has explicitly opted into
  local linking (see the opt-in bullet above), bind-mount
  `./packages/signet-responder/src/managed` over the container's key
  directory instead.
- The image tag is pinned in `docker-compose.yaml` (part of the matched
  set). On a `fakenet-v*` release, bump the tag there and
  `docker compose pull fakenet`.

## Reading failures

- **Proof server OOM (container `Exited (137)`, `OOMKilled=true`)** surfaces
  as `connect ECONNREFUSED 127.0.0.1:6300` mid-prove. Recover:
  `docker restart midnight-proof-server`, then rerun. If the submit prove
  already completed (the run printed the `CALLER_REQUEST_ID` banner), resume
  with `CALLER_REQUEST_ID=<id>` to skip the heavy submit prove. If the OOM
  killed the prove itself there is nothing to resume: rerun plain.
- **The signature-poll test times out** while setup and the submit passed:
  the responder is down, watching a stale signet or responder address, or
  refusing to join the responder on a verifier-key mismatch (see prover/verifier parity above).
  The test output distinguishes none of these. Check with `docker ps -a`,
  `docker logs fakenet-responder`. A responder killed
  mid-post (e.g. by a proof-server restart: it proves its posts through
  the same server) does not retry, but a plain
  `docker compose --profile fakenet restart fakenet` re-discovers
  unresponded requests via its startup backfill. Restart the proof server
  only while the responder log shows no in-flight post (every
  `respond … started` line has its `took Ns`/`FAILED` twin), bearing in
  mind the idle poll loop writes every few seconds, so raw log growth never
  stops.
- `Failed Proof Server response … /check … 400` with
  `Inputs did not match alignment` in the proof-server logs: a
  circuit/runtime encoding disagreement. Known cause: a 1-variant enum in a
  hashed struct. Keep every enum in hashed structs at ≥ 2 variants.
- `Wallet.InsufficientFunds` for the `dust` token ("declined the remaining N dust coin(s)") on a young dev
  chain is transient (dust generates block by block from genesis NIGHT).
  The deploy plumbing retries the balancing step for ~6 minutes before
  surfacing it.
- `DustDoubleSpend` (node `Custom error: 196`): stale local wallet dust
  view. Transient: rerun, and a fresh wallet session resyncs.
