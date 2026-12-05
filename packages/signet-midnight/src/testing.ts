// Test-fixture surface of @sig-net/midnight (the `@sig-net/midnight/testing`
// entry point): mint a REAL respond-bidirectional attestation with a
// throwaway secret key, so a claim circuit can be unit tested in-process
// against the same record shape the MPC posts, and run a client contract's
// cross-contract call to the Signet signer in the simulator (Node only: the
// verifier keys are read from disk). Runtime integrations verify
// posts (root entry: `verifyRespondBidirectionalEvent`,
// `SignetRequestResponseReader`) and never sign. The fakenet responder, the
// MPC's test double, posts through these same helpers, which keeps its bytes
// pinned to this package's decoders.
//
// The canonical fixture:
//   respondBidirectionalEventToCircuitInput(attestRespondBidirectional({ requestId, blockHeight, outputKind, serializedOutput }, secretKey))
// verifies in-circuit against secp256k1PublicKeyOf(secretKey).

export {
  attestRespondBidirectional,
  calculateSignetAttestationDigest,
  type EcdsaSignature,
  ecdsaSignatureToMpcSignature,
  type RespondBidirectionalAttestation,
  secp256k1PublicKeyOf,
  signAttestationDigest,
  signatureToSignatureRespondedEvent,
} from "./ecdsa-attestation.ts";
export { deriveMidnightResponseSecretKey } from "./epsilon-derivation.ts";
export { readVerifierKeys, soleCalleeCrossContract } from "./simulator-cross-contract.ts";
