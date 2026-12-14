// Setup steps specific to the generic signet-caller e2e pipeline (see
// caller-global-setup.ts). The steps HERE are EVM-free (Midnight stack
// checks, caller compile/deploy); the real-EVM flow's steps (target deploy,
// derived-sender funding) live in evm-steps.ts, and the generic steps (MPC
// keys, dust-spend rejection translation, signet compile/deploy, fakenet hand-off) in
// steps.ts.

import { deployCaller } from "@midnight-integration/test-caller-contract";
import { redactUrlToOrigin } from "@sig-net/midnight";
import { getMidnightNodeConfig, indexerWalletCacheChain } from "@sig-net/midnight-contract-deploy";

import { requireEnv } from "../e2e-env.ts";
import { logSkip } from "../output.ts";
import { assertCommandAvailable, assertHttpReachable } from "../preflight.ts";
import { runRootScript } from "../subprocess.ts";
import { explainDustSpendRejection, trustsPrebuiltZkKeys } from "./steps.ts";

const MINUTE = 60_000;

const INDEXED_GENESIS_TIMEOUT_MS = 3 * MINUTE;
const INDEXED_GENESIS_POLL_MS = 2_000;

/**
 * Wait until the indexer reports the genesis block, which a wallet anchors
 * its cache to: an indexer that answers GraphQL can still be catching up
 * with a node started moments ago.
 *
 * @param indexerUrl - The indexer's HTTP GraphQL endpoint.
 * @throws {Error} If the indexer reports no genesis block within {@link INDEXED_GENESIS_TIMEOUT_MS}.
 */
async function waitForIndexedGenesis(indexerUrl: string): Promise<void> {
  const chain = indexerWalletCacheChain(indexerUrl);
  const deadline = Date.now() + INDEXED_GENESIS_TIMEOUT_MS;
  while ((await chain.readBlock(0)) === undefined) {
    if (Date.now() > deadline) {
      throw new Error(
        `indexer ${redactUrlToOrigin(indexerUrl)} reported no genesis block within ${String(INDEXED_GENESIS_TIMEOUT_MS / MINUTE)} minutes`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, INDEXED_GENESIS_POLL_MS));
  }
}

/**
 * Assert the Midnight stack is reachable, its indexer has indexed the
 * genesis block, and the compact CLI is on PATH. Checks no EVM endpoint
 * here: the EVM steps (evm-steps.ts) check the local anvil themselves.
 *
 * @param env - The suite's env accumulator.
 * @throws {Error} If a stack endpoint is unreachable, the indexer reports no genesis block in time, or `compact` is missing.
 */
export async function assertCallerEnvironment(env: NodeJS.ProcessEnv): Promise<void> {
  const nodeConfig = getMidnightNodeConfig(env);
  const nodeHealthUrl = new URL(nodeConfig.nodeUrl);
  nodeHealthUrl.pathname = "/health";
  await assertHttpReachable("midnight node", nodeHealthUrl.href);
  await assertHttpReachable("indexer", nodeConfig.indexerUrl);
  await waitForIndexedGenesis(nodeConfig.indexerUrl);
  await assertHttpReachable("proof server", nodeConfig.proofServerUrl);
  await assertCommandAvailable("compact", ["--version"]);
  console.log(
    `targeting the ${nodeConfig.networkId} network at ${redactUrlToOrigin(nodeConfig.nodeUrl)}`,
  );
}

/**
 * zk-compile the caller contract (proving keys) unless a kept contract
 * address or the CI key cache makes the compile unnecessary.
 *
 * @param env - The suite's env accumulator.
 */
export async function compileCallerContract(env: NodeJS.ProcessEnv): Promise<void> {
  if (env.MIDNIGHT_CALLER_CONTRACT_ADDRESS) {
    logSkip(
      "compile:test-caller-contract:zk",
      `MIDNIGHT_CALLER_CONTRACT_ADDRESS is set (${env.MIDNIGHT_CALLER_CONTRACT_ADDRESS})`,
    );
    return;
  }
  if (
    trustsPrebuiltZkKeys(env, "packages/test-caller-contract/src/managed/test-caller-contract/keys")
  ) {
    logSkip(
      "compile:test-caller-contract:zk",
      "TRUST_PREBUILT_ZK_KEYS=1 and prover keys are present (restored from a cache keyed on the contract sources)",
    );
    return;
  }
  await runRootScript("compile:test-caller-contract:zk", env, 14 * MINUTE);
}

/**
 * Resolve the caller deployer's identity secret: the commitment sealed by
 * the caller's constructor gates its initialise circuit, and the flow's
 * initialise leg answers the deployerSecretKey witness with this value.
 * Defaults to the deployer wallet seed (the same convention the erc20-vault
 * example uses), so no fresh material is minted.
 *
 * @param env - The suite's env accumulator.
 */
export function ensureCallerDeployerIdentity(env: NodeJS.ProcessEnv): void {
  if (env.CALLER_DEPLOYER_SECRET_KEY) {
    logSkip("resolve caller deployer identity", "CALLER_DEPLOYER_SECRET_KEY is set");
    return;
  }
  env.CALLER_DEPLOYER_SECRET_KEY = requireEnv(env, "DEPLOYER_SEED");
  console.log(
    "defaulted CALLER_DEPLOYER_SECRET_KEY to the deployer wallet seed (initialise is deployer-gated)",
  );
  console.log(
    " ➜ its commitment is sealed by the caller's constructor; only its holder may pin the response key",
  );
}

/**
 * Deploy the caller contract (unless a kept address skips it), retrying while
 * deployer dust generates on a young chain, and record the address in the
 * accumulator under `MIDNIGHT_CALLER_CONTRACT_ADDRESS`.
 *
 * @param env - The suite's env accumulator.
 */
export async function deployCallerContractStep(env: NodeJS.ProcessEnv): Promise<void> {
  if (env.MIDNIGHT_CALLER_CONTRACT_ADDRESS) {
    logSkip(
      "deploy:test-caller-contract",
      `MIDNIGHT_CALLER_CONTRACT_ADDRESS is set (${env.MIDNIGHT_CALLER_CONTRACT_ADDRESS})`,
    );
    return;
  }
  const { contractAddress } = await explainDustSpendRejection("deploy:test-caller-contract", () =>
    deployCaller(env),
  );
  env.MIDNIGHT_CALLER_CONTRACT_ADDRESS = contractAddress;
  console.log(`deployed a fresh MIDNIGHT_CALLER_CONTRACT_ADDRESS=${contractAddress}`);
  console.log(
    ` ➜ the minimal signet caller on Midnight — records signature requests and verifies the MPC's ECDSA responses`,
  );
  console.log(
    ` ➜ 💡 Set as MIDNIGHT_CALLER_CONTRACT_ADDRESS in the environment to skip compile + deploy on the next run`,
  );
}
