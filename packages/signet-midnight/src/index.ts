// Midnight-side sig-net integration: the client-agnostic signet protocol
// library (wire structs, state readers, event decoders, event source,
// crypto) plus the compiled pure circuits of the shared Compact module.

export * from "./abi-serde.ts";
export {
  bigintToBytes32,
  bigintToBytes32BE,
  BLS_ORDER,
  bytesToBigint,
  bytesToBigintBE,
  bytesToHex,
  hexToBytes,
  stripHexPrefix,
} from "./byte-codecs.ts";
// Explicit lists for the request/state modules: the runtime descriptor
// toolkit (compact-descriptors.ts and the per-module record descriptors) is
// package-internal, consumed only through the reader and request functions,
// except the Tron record descriptors.
export * from "./constants.ts";
// Selective: deriveMidnightResponseSecretKey takes the MPC root secret, so
// it is exported through ./testing with the other secret-taking helpers.
export {
  deriveAttestationEpsilon,
  deriveBidirectionalEpsilon,
  deriveEvmAddress,
  deriveMidnightRequestSigningKey,
  deriveMidnightResponseKey,
  deriveSignBidirectionalEventSignerEvmAddress,
  deriveSignBidirectionalEventSigningKey,
  KeyPurpose,
  MIDNIGHT_CAIP2_ID,
  type SignBidirectionalEventKeySelector,
} from "./epsilon-derivation.ts";
export * from "./mpc-output-cache.ts";
export { type RawContractState, signetFieldNodeByPath } from "./raw-contract-state.ts";
export * from "./signature-requests-state-reader.ts";
export * from "./signature-response-verification.ts";
export * from "./signet-contract-events.ts";
export { decodeEvmType2SignBidirectionalEvent } from "./signet-evtype2tx-record-decoding.ts";
export {
  abiWordToBool,
  abiWordToUint128,
  assembleCalldata,
  boolAbiWord,
  calculateEvmType2TxParamsDigest,
  type EvmAccessListEntry,
  evmAddressAbiWord,
  type EvmCalldata,
  type EvmType2TxParams,
  numericAbiWord,
  signBidirectionalEventToSignedEvmTransaction,
  signBidirectionalEventToUnsignedEvmTransaction,
} from "./signet-evtype2tx-requests.ts";
export { calculateRequestId } from "./signet-request-id.ts";
export * from "./signet-request-response-reader.ts";
export {
  type AnySignBidirectionalEvent,
  type ContractAddress,
  contractAddressFromHex,
  isEvmRequest,
  isTronRequest,
  type Maybe,
  MPCDestination,
  MPCSignatureAlgorithm,
  parseRequestIdHex,
  PATH_BYTES,
  type RequestId,
  requestIdBytes,
  type RequestIdHex,
  requestIdHex,
  type RequestIdPreimage,
  type SignBidirectionalEvent,
  type SignBidirectionalEventIndex,
  type SignBidirectionalEventLedgerMap,
  toSignBidirectionalEventIndex,
  TxParamType,
} from "./signet-requests.ts";
export { decodeTronTriggerSmartContractSignBidirectionalEvent } from "./signet-tron-record-decoding.ts";
export {
  calculateTronTriggerSmartContractTxParamsDigest,
  tronSignBidirectionalEventDescriptor,
  type TronTriggerSmartContractTxParams,
  tronTriggerSmartContractTxParamsDescriptor,
} from "./signet-tron-requests.ts";
export * from "./tron-node-api.ts";
export * from "./tron-transactions.ts";
export * from "./url-redaction.ts";
export * from "./url-trailing-slashes.ts";
// Explicit list: ecdsa-attestation.ts also backs the ./testing entry point
// (the attestation-minting helpers that take a secret key live THERE), and
// its record decoder (mpcSignatureToEcdsaSignature) and noble-point parser
// (parseSecp256k1PublicKeyToNoblePoint) are package-internal.
export {
  calculateAttestedOutputHash,
  formatSecp256k1PublicKey,
  normaliseSecp256k1PublicKey,
  parseSecp256k1PublicKey,
  respondBidirectionalEventToCircuitInput,
  SECP256K1_ORDER,
  type Secp256k1Point,
  signatureRespondedEventToSignature,
  verifyAttestedOutput,
  verifyRespondBidirectionalAttestation,
  verifyRespondBidirectionalEvent,
} from "./ecdsa-attestation.ts";

/**
 * Compiled pure circuits and protocol enums of Signet.compact (run
 * `yarn compile` first). Off-chain code MUST use these instead of re-porting
 * the algorithms: they are the same compiled logic the contracts prove.
 */
export {
  HashDomain,
  OutputKind,
  type PureCircuits,
  pureCircuits,
} from "./managed/contract/index.js";
