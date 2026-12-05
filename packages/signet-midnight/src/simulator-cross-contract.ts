import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  type CircuitSignatures,
  ContractOperation,
  type ContractState,
  type CrossContractInputs,
  type Module,
} from "@midnight-ntwrk/compact-runtime";

/**
 * The cross-contract inputs of an in-process simulator run whose every cross-contract call
 * reaches one callee, such as a client contract notifying the Signet signer. Pass the result as
 * `createCircuitContext`'s `crossContract`.
 *
 * @param calleeModule - The callee's generated `contract/index.js` module.
 * @param deployCallee - Builds the callee's freshly deployed state, called on every state fetch.
 * @param verifierKeys - The callee's verifier key per circuit id, from {@link readVerifierKeys}:
 *   the runtime refuses a call whose deployed key does not match the module's `expectedVk`.
 * @returns The state and module providers, resolving every address to the callee.
 */
export function soleCalleeCrossContract(
  calleeModule: Module,
  deployCallee: () => Promise<ContractState>,
  verifierKeys: ReadonlyMap<string, Uint8Array>,
): CrossContractInputs {
  return {
    stateProvider: {
      getContractState: async (): Promise<ContractState> => {
        const state = await deployCallee();
        for (const [circuitId, verifierKey] of verifierKeys) {
          const operation = new ContractOperation();
          operation.verifierKey = verifierKey;
          state.setOperation(circuitId, operation);
        }
        return state;
      },
    },
    moduleProvider: { resolve: () => () => Promise.resolve(calleeModule) },
  };
}

/**
 * Read the verifier key a zk compile wrote for each provable circuit of a compiled contract.
 * Call it at module load, so a missing key fails the whole test file with one message.
 *
 * @param circuitSignatures - The compiled contract's `circuitSignatures` export.
 * @param keysDirectory - The compiled contract's `keys/` directory, with a trailing slash.
 * @param zkCompile - The command that writes the keys, named when one is missing.
 * @returns Each provable circuit's verifier key, by circuit id.
 * @throws {Error} If a provable circuit's `.verifier` file is missing, naming `zkCompile`.
 */
export function readVerifierKeys(
  circuitSignatures: CircuitSignatures,
  keysDirectory: URL,
  zkCompile: string,
): ReadonlyMap<string, Uint8Array> {
  const keys = new Map<string, Uint8Array>();
  for (const [circuitId, signature] of Object.entries(circuitSignatures)) {
    if (!signature.provable) continue;
    const keyUrl = new URL(`${circuitId}.verifier`, keysDirectory);
    if (!existsSync(keyUrl)) {
      throw new Error(
        `${fileURLToPath(keyUrl)} is missing: this test needs the contract's verifier keys, so run \`${zkCompile}\` first`,
      );
    }
    keys.set(circuitId, readFileSync(keyUrl));
  }
  return keys;
}
