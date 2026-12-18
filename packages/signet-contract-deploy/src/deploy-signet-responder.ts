// Signet-responder deploy flow: the shared protocol-contract flow over the
// responder's compiled assets. Like the signet signer, the responder has no
// constructor arguments and an empty private state. Requires its compiled
// assets to carry keys (its published dist/managed always does; an in-repo
// checkout needs `yarn compile:signet-responder:zk`).

import {
  type ContractDeployEstimate,
  type ContractDeployment,
  deployProtocolContract,
  type DeployTransactionBuilder,
  estimateProtocolContractDeploy,
} from "./deploy-protocol-contract.ts";
import { buildDeployTransaction } from "./plumbing/deploy.ts";
import type { WalletRegistry } from "./plumbing/wallet.ts";
import {
  createSignetResponderPrivateState,
  signetResponderCompiledContract,
} from "./signet-responder-binding.ts";

const buildSignetResponderDeployTransaction: DeployTransactionBuilder = (
  networkId,
  coinPublicKeyHex,
) =>
  buildDeployTransaction(
    signetResponderCompiledContract,
    networkId,
    coinPublicKeyHex,
    createSignetResponderPrivateState(),
  );

/**
 * Deploy the signet responder through {@link deployProtocolContract}, which
 * logs `deployed signet-responder at <address>` on success.
 *
 * @param env - Environment map providing `DEPLOYER_SEED` and the shared
 *   Midnight node configuration (see `getMidnightNodeConfig`).
 * @param wallets - A registry to take the deployer wallet from, when the caller
 *   keeps wallets open across steps. Without one, a private registry is opened
 *   for this deploy and closed after it.
 * @returns The deployed contract address and deploy transaction id.
 * @throws {WalletUnfundedError} As {@link deployProtocolContract} does.
 * @throws {Error} As {@link deployProtocolContract} does.
 */
export async function deploySignetResponder(
  env: Record<string, string | undefined> = process.env,
  wallets?: WalletRegistry,
): Promise<ContractDeployment> {
  return deployProtocolContract(
    "signet-responder",
    buildSignetResponderDeployTransaction,
    env,
    wallets,
  );
}

/**
 * Price the signet responder's deploy through {@link estimateProtocolContractDeploy},
 * which submits nothing.
 *
 * @param env - Environment map providing `DEPLOYER_SEED` and the shared
 *   Midnight node configuration (see `getMidnightNodeConfig`).
 * @param wallets - A registry to take the deployer wallet from. Without one,
 *   a private registry is opened for this estimate and closed after it.
 * @returns The estimate.
 * @throws {Error} As {@link estimateProtocolContractDeploy} does.
 */
export async function estimateSignetResponderDeploy(
  env: Record<string, string | undefined> = process.env,
  wallets?: WalletRegistry,
): Promise<ContractDeployEstimate> {
  return estimateProtocolContractDeploy(
    "signet-responder",
    buildSignetResponderDeployTransaction,
    env,
    wallets,
  );
}
