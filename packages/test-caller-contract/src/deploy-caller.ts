// Caller deploy flow: builds, balances, proves and submits the caller's
// deploy transaction using the generic plumbing in
// @sig-net/midnight-contract-deploy. Everything contract-specific lives HERE:
// the constructor args (the deployer commitment and the signet signer
// reference) and the private state (the deployer's identity secret).
// Requires `yarn compile:zk` output (verifier keys) in src/managed.
//
// The MPC response key is NOT a deploy input: it is derived from THIS
// contract's address (which only exists once the deploy transaction is
// built), so it is pinned afterwards via the contract's one-shot
// `initialise` circuit — see the integration-tests flow.

import {
  contractAddressFromHex,
  hexToBytes,
  redactUrlToOrigin,
  stripHexPrefix,
} from "@sig-net/midnight";
import { envOrUndefined } from "@sig-net/midnight-contract-deploy";
import {
  accountFunding,
  buildDeployTransaction,
  coverBalancedTransactionFee,
  deriveAccountKeys,
  deriveAddresses,
  formatFunding,
  formatUtxoBreakdown,
  getDeployConfig,
  getFaucetUrl,
  resolveSignerContractAddress,
  submitUnprovenTransaction,
  type TransactionIdentifier,
  withSyncedWalletFacade,
} from "@sig-net/midnight-contract-deploy";

import { pureCircuits } from "./managed/test-caller-contract/contract/index.js";
import { callerCompiledContract } from "./providers.ts";
import { createCallerPrivateState } from "./witnesses.ts";

/**
 * Resolve the deployer's 32-byte identity secret: `CALLER_DEPLOYER_SECRET_KEY`
 * when set, else the deployer wallet seed (same convention as the erc20-vault
 * example). Its commitment gates the contract's initialise circuit.
 *
 * @param env - The environment to read from.
 * @param fallbackSeed - The deployer wallet seed (32-byte hex).
 * @returns The 32-byte secret key.
 * @throws {Error} If the resolved value is not exactly 32 bytes of hex.
 */
export function resolveCallerDeployerSecretKey(
  env: Record<string, string | undefined>,
  fallbackSeed: string,
): Uint8Array {
  const raw = stripHexPrefix(envOrUndefined(env, "CALLER_DEPLOYER_SECRET_KEY") ?? fallbackSeed);
  if (!/^[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error(
      "the caller deployer identity secret must be exactly 32 bytes of hex (set CALLER_DEPLOYER_SECRET_KEY)",
    );
  }
  return hexToBytes(raw);
}

/** The outcome of a successful caller deployment. */
export interface CallerDeployment {
  /** Address of the deployed caller contract on Midnight. */
  contractAddress: string;
  /** Identifier of the submitted deploy transaction. */
  txId: TransactionIdentifier;
}

/**
 * Deploy the signet caller contract: read config from `env`, build/prove the
 * deploy transaction and submit it through a synced wallet. Progress is
 * logged to the console. The constructor takes the deployer's identity
 * commitment (which gates initialise) and the signet signer address,
 * sealed as the cross-contract notification target. The MPC
 * response key for the freshly deployed contract must then be pinned with a
 * separate `initialise` call (the NEW contract's attestation key, derived
 * from the MPC root public key + the NEW contract address).
 *
 * @param env - Environment map providing `DEPLOYER_SEED`,
 *   `MIDNIGHT_SIGNER_CONTRACT_ADDRESS` (the signet signer to seal as the
 *   cross-contract emitter, see `resolveSignerContractAddress`), optionally
 *   `CALLER_DEPLOYER_SECRET_KEY` (the
 *   identity secret whose commitment gates initialise; defaults to the
 *   deployer seed) and the shared Midnight node configuration (see
 *   `getMidnightNodeConfig`).
 * @returns The deployed contract address and deploy transaction id.
 * @throws {Error} If `MIDNIGHT_SIGNER_CONTRACT_ADDRESS` is malformed, disagrees
 *   with the published signet signer or is unset where none is published, the
 *   identity secret is malformed, the deployer wallet holds no NIGHT to pay
 *   fees with, its DUST does not come to cover the deploy's whole fee
 *   (see `coverBalancedTransactionFee`), or submission fails.
 */
export async function deployCaller(
  env: Record<string, string | undefined> = process.env,
): Promise<CallerDeployment> {
  const deployConfig = getDeployConfig(env);
  const { networkId } = deployConfig.midnightNodeConfig;

  // The deployer's identity commitment, sealed by the constructor: only the
  // holder of the secret may later call initialise (front-run protection for
  // the response-key pin).
  const deployerSecretKey = resolveCallerDeployerSecretKey(env, deployConfig.deployerSeed);
  const deployerCommitment = pureCircuits.deployerCommitment(deployerSecretKey);

  // Sealed into the caller as its SignetSigner reference, so the signet
  // signer must be deployed first.
  const signetSigner = contractAddressFromHex(resolveSignerContractAddress(env).value);

  const accountKeys = deriveAccountKeys(deployConfig.deployerSeed, networkId);

  console.log(
    `deploying test-caller-contract to ${networkId} (${redactUrlToOrigin(deployConfig.midnightNodeConfig.nodeUrl)})`,
  );

  const { contractAddress, txId } = await withSyncedWalletFacade(
    accountKeys,
    deployConfig.midnightNodeConfig,
    "deployer",
    env,
    async (facade, state) => {
      const funding = accountFunding(state, deriveAddresses(accountKeys, networkId));
      console.log(`deployer balance: ${formatFunding(funding)}\n${formatUtxoBreakdown(state)}`);

      const deployTransaction = await buildDeployTransaction(
        callerCompiledContract,
        networkId,
        accountKeys.shieldedSecretKeys.coinPublicKey,
        createCallerPrivateState(deployerSecretKey),
        deployerCommitment,
        signetSigner,
      );
      console.log(`contract address (pre-submit): ${deployTransaction.contractAddress}`);

      await coverBalancedTransactionFee(
        facade,
        accountKeys,
        state,
        networkId,
        getFaucetUrl(env, networkId),
        deployTransaction.serializedTransaction,
      );
      const submittedTxId = await submitUnprovenTransaction(
        facade,
        accountKeys,
        deployTransaction.serializedTransaction,
      );
      return { contractAddress: deployTransaction.contractAddress, txId: submittedTxId };
    },
  );

  console.log(`submitted deploy tx ${txId}`);
  console.log(`deployed test-caller-contract at ${contractAddress}`);
  console.log("NB: pin the MPC response key with initialise() before verifying responses");

  return { contractAddress, txId };
}
