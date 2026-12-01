# Decisions

Rationale behind choices in this repository that the code alone cannot show.

## Wallet sync batch size is 1000

`SYNC_BATCH_SIZE` in `packages/signet-contract-deploy/src/plumbing/wallet.ts`
sets how many indexer events the shielded and DUST wallets apply per batch.
The wallet SDK defaults to 10, where per-batch overhead dominates a sync.
A full DUST sync measured:

| batch size | full DUST sync |
| ---------- | -------------- |
| 10         | 209 s          |
| 100        | 80 s           |
| 1000       | 72 s           |

At 1000 one core is saturated, so a larger batch buys nothing further.

## Bidirectional requests are key version 2 only

`constructSignBidirectionalEventV1` in `packages/signet-midnight/src/Signet.compact`
asserts `keyVersion == 2`, and `SIGNET_DEFAULT_KEY_VERSION` is `2n`.
The MPC serves bidirectional requests and attestation keys from key
version 2 only: it is the first key version whose derivation path names the
key's purpose (`sig.network derivation:2:{purpose}:...`), so a contract's
request signing keys (`bidirectional`) and its response key (`attestation`)
come from disjoint key sets of one root. The MPC drops a bidirectional request
naming any other key version, so the circuit refuses it before it is stored.

For an integrator:

- A contract deployed against key version 1 is redeployed. Every key derived
  for it changes: its request signing keys, the EVM addresses they control and
  the response key `initialise` pins.
- Every path is an ordinary request path. The response key takes no path, so
  no path is reserved for it.
- `keyVersion` stays an argument of the circuit and a field of the request
  record, hashed into the request id, so a later key version is adopted
  without changing the record's layout.
