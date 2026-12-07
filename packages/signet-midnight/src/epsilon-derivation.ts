// Key derivation by purpose: a key is `root + epsilon * G` on secp256k1, epsilon being
// keccak256 of `sig.network derivation:<keyVersion>:<purpose>:midnight:mainnet:<fields>`.
//
// This belongs in github.com/sig-net/signet.js, kept here until upstreamed.

import { secp256k1 } from "@noble/curves/secp256k1.js";
import { computeAddress, keccak256, toUtf8Bytes } from "ethers";

import { bigintToBytes32BE, bytesToBigintBE, bytesToHex, stripHexPrefix } from "./byte-codecs.ts";
import { SIGNET_DEFAULT_KEY_VERSION } from "./constants.ts";
import {
  formatSecp256k1PublicKey,
  parseSecp256k1PublicKeyToNoblePoint,
  SECP256K1_ORDER,
  type Secp256k1Point,
} from "./ecdsa-attestation.ts";
import type { SignBidirectionalEvent } from "./signet-requests.ts";

/**
 * The purpose segment of a derivation string
 * `sig.network derivation:<keyVersion>:<purpose>:<caip2>:<fields>`, which the
 * MPC (`signet-crypto/src/kdf.rs`) separates keys by: each purpose derives a
 * disjoint key set from the same root.
 */
export enum KeyPurpose {
  /** Signs a contract's requested transactions. Fields: `<requester>:<path>`. */
  Bidirectional = "bidirectional",
  /** Signs the MPC's responses to one contract. Fields: `<requester>`. */
  Attestation = "attestation",
}

/**
 * CAIP-2 chain id component of every Midnight derivation string. The MPC
 * renders `Chain::Midnight` as this one literal for every Midnight network
 * (sig-net/mpc signet-primitives/src/chain.rs), so it never varies with the
 * network a contract is deployed on.
 */
export const MIDNIGHT_CAIP2_ID = "midnight:mainnet";

/**
 * The two fields of a request record that, with the MPC root key, select
 * its request signing key. The record's tx-params
 * decomposition plays no part, so a record over any decomposition satisfies
 * it.
 */
export type SignBidirectionalEventKeySelector = Pick<SignBidirectionalEvent, "sender" | "path">;

/**
 * Normalise a Midnight contract address for use as the requester component
 * of the derivation string: strip an optional `0x` prefix and lowercase.
 * Both sides of the protocol (the deploy pinning a key and the MPC signing
 * with it) derive through this, so the rendering always agrees.
 *
 * @param contractAddress - The Midnight contract address, with or without `0x`.
 * @returns The address as lowercase hex with no prefix.
 */
function normaliseRequesterAddress(contractAddress: string): string {
  return stripHexPrefix(contractAddress).toLowerCase();
}

/**
 * Derive the REQUEST SIGNING key: the public key the MPC network signs a
 * Midnight contract's requested transactions with,
 * `mpcRootPubKey + epsilon * G` on secp256k1 with the epsilon of
 * {@link deriveBidirectionalEpsilon}. The MPC treats `path` as an opaque
 * string. For a request record already in hand,
 * {@link deriveSignBidirectionalEventSigningKey} renders the two record
 * fields itself.
 *
 * @param mpcSecp256k1PublicKey - The MPC root secp256k1 public key, in any
 *   spelling `parseSecp256k1PublicKey` accepts (SEC1 hex or NEAR
 *   `secp256k1:<base58>`).
 * @param contractAddress - The Midnight contract address the request
 *   originates from (`0x` prefix optional, case-insensitive: it enters the
 *   derivation string through {@link normaliseRequesterAddress}).
 * @param path - The derivation path string. For a key derived from an
 *   on-ledger request record, this is the MPC's rendering of the record's
 *   `path: Bytes<32>`: the lowercase hex of the FULL 32 bytes, no `0x`
 *   prefix and no trimming ({@link bytesToHex} of the raw bytes), so
 *   `0xab..00` and `0xab..` derive different keys.
 * @returns The request signing public key as a Compact-runtime
 *   `Secp256k1Point`.
 */
export function deriveMidnightRequestSigningKey(
  mpcSecp256k1PublicKey: string,
  contractAddress: string,
  path: string,
): Secp256k1Point {
  return deriveChildKey(
    mpcSecp256k1PublicKey,
    deriveBidirectionalEpsilon(normaliseRequesterAddress(contractAddress), path),
  );
}

/**
 * Derive the EVM address of the request signing key (see
 * {@link deriveMidnightRequestSigningKey}): the account the MPC network
 * signs from for a given Midnight contract and derivation path.
 *
 * @param mpcSecp256k1PublicKey - The MPC root secp256k1 public key, in any
 *   spelling `parseSecp256k1PublicKey` accepts (SEC1 hex or NEAR
 *   `secp256k1:<base58>`).
 * @param contractAddress - The Midnight contract address the request
 *   originates from (`0x` prefix optional, case-insensitive: it enters the
 *   derivation string through {@link normaliseRequesterAddress}).
 * @param path - The derivation path string. For an account derived from an
 *   on-ledger request record, this is the MPC's rendering of the record's
 *   `path: Bytes<32>`: the lowercase hex of the FULL 32 bytes, no `0x`
 *   prefix and no trimming ({@link bytesToHex} of the raw bytes), so
 *   `0xab..00` and `0xab..` derive different accounts.
 * @returns The derived EVM address as a 0x-prefixed EIP-55 checksummed string.
 */
export function deriveEvmAddress(
  mpcSecp256k1PublicKey: string,
  contractAddress: string,
  path: string,
): string {
  return computeAddress(
    formatSecp256k1PublicKey(
      deriveMidnightRequestSigningKey(mpcSecp256k1PublicKey, contractAddress, path),
    ),
  );
}

/**
 * Derive the request signing key of an on-ledger request record: the public
 * key the MPC signs THAT request's transaction with. Owns the MPC's
 * rendering of the record into the derivation string: the requester is the
 * record's `sender`, and the path is the lowercase hex of its FULL 32
 * `path` bytes.
 *
 * @param mpcSecp256k1PublicKey - The MPC root secp256k1 public key, in any
 *   spelling `parseSecp256k1PublicKey` accepts (SEC1 hex or NEAR
 *   `secp256k1:<base58>`).
 * @param request - The on-ledger request record, or its `sender` and `path`.
 * @returns The request signing public key as a Compact-runtime
 *   `Secp256k1Point`.
 */
export function deriveSignBidirectionalEventSigningKey(
  mpcSecp256k1PublicKey: string,
  request: SignBidirectionalEventKeySelector,
): Secp256k1Point {
  return deriveMidnightRequestSigningKey(
    mpcSecp256k1PublicKey,
    bytesToHex(request.sender.bytes),
    bytesToHex(request.path),
  );
}

/**
 * Derive the EVM address of an on-ledger request record's request signing
 * key (see {@link deriveSignBidirectionalEventSigningKey}): the signer a
 * signature response (SignatureRespondedEvent) to that request must recover
 * to.
 *
 * @param mpcSecp256k1PublicKey - The MPC root secp256k1 public key, in any
 *   spelling `parseSecp256k1PublicKey` accepts (SEC1 hex or NEAR
 *   `secp256k1:<base58>`).
 * @param request - The on-ledger request record, or its `sender` and `path`.
 * @returns The derived EVM address as a 0x-prefixed EIP-55 checksummed string.
 */
export function deriveSignBidirectionalEventSignerEvmAddress(
  mpcSecp256k1PublicKey: string,
  request: SignBidirectionalEventKeySelector,
): string {
  return computeAddress(
    formatSecp256k1PublicKey(
      deriveSignBidirectionalEventSigningKey(mpcSecp256k1PublicKey, request),
    ),
  );
}

/**
 * The epsilon scalar of a {@link KeyPurpose.Bidirectional} key:
 * `keccak256("sig.network derivation:2:bidirectional:midnight:mainnet:<requester>:<path>")`
 * reduced mod the secp256k1 curve order, the key version taken from
 * {@link SIGNET_DEFAULT_KEY_VERSION}. Child keys are `root + epsilon` (secret
 * side) and `rootPubKey + epsilon * G` (public side).
 *
 * @param requester - The requester component of the derivation string,
 *   verbatim (no normalisation: callers must agree on the exact rendering).
 * @param path - The derivation path string, verbatim.
 * @returns The epsilon scalar, in `[0, n)`.
 */
export function deriveBidirectionalEpsilon(requester: string, path: string): bigint {
  return epsilonOf(KeyPurpose.Bidirectional, `${requester}:${path}`);
}

/**
 * The epsilon scalar of a contract's {@link KeyPurpose.Attestation} key:
 * `keccak256("sig.network derivation:2:attestation:midnight:mainnet:<requester>")`
 * reduced mod the secp256k1 curve order, the key version taken from
 * {@link SIGNET_DEFAULT_KEY_VERSION}.
 *
 * @param requester - The requester component of the derivation string,
 *   verbatim (no normalisation: callers must agree on the exact rendering).
 * @returns The epsilon scalar, in `[0, n)`.
 */
export function deriveAttestationEpsilon(requester: string): bigint {
  return epsilonOf(KeyPurpose.Attestation, requester);
}

/**
 * The epsilon scalar of one Midnight derivation string.
 *
 * @param purpose - The key purpose.
 * @param fields - The purpose's fields, already colon-joined.
 * @returns The epsilon scalar, in `[0, n)`.
 */
function epsilonOf(purpose: KeyPurpose, fields: string): bigint {
  const derivationPath = `sig.network derivation:${String(SIGNET_DEFAULT_KEY_VERSION)}:${purpose}:${MIDNIGHT_CAIP2_ID}:${fields}`;
  // Reduce mod n before using: noble throws on scalars >= n, whereas the
  // server's scalar arithmetic reduces implicitly.
  return BigInt(keccak256(toUtf8Bytes(derivationPath))) % SECP256K1_ORDER;
}

/**
 * Derive the child public key `rootPubKey + epsilon * G`.
 *
 * @param mpcSecp256k1PublicKey - The MPC root public key, any spelling
 *   `parseSecp256k1PublicKey` accepts.
 * @param epsilon - The epsilon scalar, in `[0, n)`.
 * @returns The derived child public key.
 */
function deriveChildKey(mpcSecp256k1PublicKey: string, epsilon: bigint): Secp256k1Point {
  const rootPoint = parseSecp256k1PublicKeyToNoblePoint(mpcSecp256k1PublicKey);
  const childPoint =
    epsilon === 0n ? rootPoint : rootPoint.add(secp256k1.Point.BASE.multiply(epsilon));
  return { x: childPoint.x, y: childPoint.y, identity: false };
}

/**
 * Derive the MPC's respond-bidirectional RESPONSE key for one client
 * contract, public side: what the client pins via its `initialise` circuit
 * and what response verification checks against. It is the key the MPC
 * calls the contract's attestation key, one per contract with no path
 * ({@link deriveAttestationEpsilon}).
 *
 * @param mpcSecp256k1PublicKey - The MPC root secp256k1 public key, in any
 *   spelling `parseSecp256k1PublicKey` accepts (SEC1 hex or NEAR
 *   `secp256k1:<base58>`).
 * @param clientContractAddress - The client contract's Midnight address
 *   (`0x` prefix optional, case-insensitive).
 * @returns The response public key as a Compact-runtime `Secp256k1Point`.
 */
export function deriveMidnightResponseKey(
  mpcSecp256k1PublicKey: string,
  clientContractAddress: string,
): Secp256k1Point {
  return deriveChildKey(
    mpcSecp256k1PublicKey,
    deriveAttestationEpsilon(normaliseRequesterAddress(clientContractAddress)),
  );
}

/**
 * Derive the MPC's respond-bidirectional RESPONSE key for one client
 * contract, secret side: `(rootSecret + epsilon) mod n`. MPC-side only
 * (the fakenet signer, test harnesses): a real client never holds the root
 * key.
 *
 * @param mpcRootSecretKey - The 32-byte MPC root secret key (big-endian).
 * @param clientContractAddress - The client contract's Midnight address
 *   (`0x` prefix optional, case-insensitive).
 * @returns The 32-byte response secret key (big-endian).
 * @throws {Error} If the root key is not 32 bytes or the derived scalar is 0.
 */
export function deriveMidnightResponseSecretKey(
  mpcRootSecretKey: Uint8Array,
  clientContractAddress: string,
): Uint8Array {
  if (mpcRootSecretKey.length !== 32) {
    throw new Error(`MPC root secret key must be 32 bytes, got ${String(mpcRootSecretKey.length)}`);
  }
  const root = bytesToBigintBE(mpcRootSecretKey);
  const epsilon = deriveAttestationEpsilon(normaliseRequesterAddress(clientContractAddress));
  const child = (root + epsilon) % SECP256K1_ORDER;
  if (child === 0n) {
    throw new Error("derived response secret key is zero (invalid scalar)");
  }
  return bigintToBytes32BE(child);
}
