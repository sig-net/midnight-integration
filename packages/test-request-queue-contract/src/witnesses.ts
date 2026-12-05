// Handwritten witnesses live beside the contract they serve.

import type { Witnesses } from "./managed/contract/index.js";

/** Private state carried through test-request-queue-contract circuit calls. */
export interface RequesterPrivateState {
  /** The requester's 32-byte secret: every queued request commits to it, and settling proves it. */
  readonly secretKey: Uint8Array;
}

/**
 * The witness implementations: `callerSecretKey` answers with the private state's secret.
 */
export const witnesses: Witnesses<RequesterPrivateState> = {
  callerSecretKey: ({ privateState }): [RequesterPrivateState, Uint8Array] => [
    privateState,
    privateState.secretKey,
  ],
};
