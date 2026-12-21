// The generic setup steps shared by the caller pipeline: MPC key derivation,
// the dust-spend rejection translation, the protocol contracts' compile +
// deploy (signet signer and responder), and the fakenet responder
// hand-off. Each step keeps its skip-if-env-var-set semantics (presence of
// the canonical env var doubles as the skip signal) and mutates the shared
// env accumulator. Run by setup/caller-global-setup.ts in vitest's
// main process, so no `vitest` imports here — failed checks are plain throws.

import { readdirSync } from "node:fs";
import { join } from "node:path";

import { deriveMidnightResponseKey, formatSecp256k1PublicKey } from "@sig-net/midnight";
import {
  type ContractDeployment,
  deploySignetResponder,
  deploySignetSigner,
  type WalletRegistry,
} from "@sig-net/midnight-contract-deploy";

import { requireEnv } from "../e2e-env.ts";
import { appendRepoDotEnv, loadRepoDotEnv } from "../env-file.ts";
import { logSkip } from "../output.ts";
import { assertCommandAvailable } from "../preflight.ts";
import { REPO_ROOT, runCommand, runRootScript } from "../subprocess.ts";
import { deriveMpcKeys, generateMpcRootKey } from "./mpc-keys.ts";

const MINUTE = 60_000;

/**
 * A protocol contract the setup compiles with proving keys and deploys once
 * per stack. Its address env var doubles as the skip signal for both steps.
 */
interface ProtocolContract {
  /** The package directory name, the suffix of its root scripts. */
  name: string;
  /** The env var holding the deployed contract's address. */
  addressVar: string;
  /** How long the zk compile may take: the responder's includes a Rust build. */
  compileTimeoutMs: number;
  /** The deploy flow from `@sig-net/midnight-contract-deploy`. */
  deploy: (env: NodeJS.ProcessEnv, wallets: WalletRegistry) => Promise<ContractDeployment>;
  /** What the contract is, for the post-deploy log. */
  role: string;
}

const SIGNET_SIGNER: ProtocolContract = {
  name: "signet-signer",
  addressVar: "MIDNIGHT_SIGNER_CONTRACT_ADDRESS",
  compileTimeoutMs: 14 * MINUTE,
  deploy: deploySignetSigner,
  role: "the central signet signer on Midnight: records signature requests",
};

const SIGNET_RESPONDER: ProtocolContract = {
  name: "signet-responder",
  addressVar: "MIDNIGHT_RESPONDER_CONTRACT_ADDRESS",
  compileTimeoutMs: 30 * MINUTE,
  deploy: deploySignetResponder,
  role: "the signet responder on Midnight — emits the MPC's responses",
};

/**
 * Compile a protocol contract, including proving keys when they are absent.
 *
 * @param env - The suite's env accumulator.
 * @param contract - The contract to compile.
 */
async function compileProtocolContract(
  env: NodeJS.ProcessEnv,
  contract: ProtocolContract,
): Promise<void> {
  const script = `compile:${contract.name}:zk`;
  const address = env[contract.addressVar];
  if (address) {
    logSkip(script, `${contract.addressVar} is set (${address})`);
    return;
  }
  if (trustsPrebuiltZkKeys(env, `packages/${contract.name}/src/managed/keys`)) {
    logSkip(
      script,
      "TRUST_PREBUILT_ZK_KEYS=1 and prover keys are present (restored from a cache keyed on the contract sources, or built earlier in this run)",
    );
    return;
  }
  await runRootScript(script, env, contract.compileTimeoutMs);
}

/**
 * Deploy a protocol contract and record its address in the accumulator.
 *
 * @param env - The suite's env accumulator, mutated with the address.
 * @param wallets - The pipeline's registry, holding the deployer wallet the funding step synced.
 * @param contract - The contract to deploy.
 */
async function deployProtocolContractStep(
  env: NodeJS.ProcessEnv,
  wallets: WalletRegistry,
  contract: ProtocolContract,
): Promise<void> {
  const step = `deploy:${contract.name}`;
  const address = env[contract.addressVar];
  if (address) {
    logSkip(step, `${contract.addressVar} is set (${address})`);
    return;
  }
  const { contractAddress } = await explainDustSpendRejection(step, () =>
    contract.deploy(env, wallets),
  );
  env[contract.addressVar] = contractAddress;
  console.log(`deployed a fresh ${contract.addressVar}=${contractAddress}`);
  console.log(` ➜ ${contract.role}`);
  console.log(
    ` ➜ 💡 Set as ${contract.addressVar} in the environment to skip compile + deploy on the next run`,
  );
}

/**
 * Ensure `MPC_ROOT_KEY` is set, generating a fresh one when it is not.
 *
 * @param env - The suite's env accumulator, mutated with the key.
 */
export function ensureMpcRootKey(env: NodeJS.ProcessEnv): void {
  if (env.MPC_ROOT_KEY) {
    logSkip("check/derive MPC root key", `MPC_ROOT_KEY is set as ${env.MPC_ROOT_KEY}`);
    return;
  }
  env.MPC_ROOT_KEY = generateMpcRootKey();
  console.log(`generated a fresh MPC_ROOT_KEY=${env.MPC_ROOT_KEY}`);
  console.log(` ➜ seeds MPC key generation`);
  console.log(` ➜ 💡 Set as MPC_ROOT_KEY in the environment to skip this step on the next run`);
}

// Derive MPC keys for setting or checking public keys. Must be called INSIDE
// the steps below — after ensureMpcRootKey has a chance to generate
// MPC_ROOT_KEY.
const mpcKeys = (env: NodeJS.ProcessEnv) => deriveMpcKeys(requireEnv(env, "MPC_ROOT_KEY"));

/**
 * Ensure `MPC_SECP256K1_PUBKEY` matches the key derived from `MPC_ROOT_KEY`,
 * setting it when unset.
 *
 * @param env - The suite's env accumulator, mutated with the public key.
 * @throws {Error} If an already-set value disagrees with the derived one.
 */
export function ensureMpcSecp256k1Pubkey(env: NodeJS.ProcessEnv): void {
  const expectedSECP256k1CompressedPubkey = mpcKeys(env).secp256k1CompressedPubkey;
  if (env.MPC_SECP256K1_PUBKEY) {
    console.log(`Found MPC_SECP256K1_PUBKEY in the environment as ${env.MPC_SECP256K1_PUBKEY}`);
    if (env.MPC_SECP256K1_PUBKEY !== expectedSECP256k1CompressedPubkey) {
      throw new Error(
        `MPC_SECP256K1_PUBKEY should be derived from MPC_ROOT_KEY: expected ${expectedSECP256k1CompressedPubkey}, found ${env.MPC_SECP256K1_PUBKEY}`,
      );
    }
    logSkip(
      "check/derive MPC_SECP256K1_PUBKEY public key",
      `MPC_SECP256K1_PUBKEY is set correctly`,
    );
    return;
  }
  env.MPC_SECP256K1_PUBKEY = expectedSECP256k1CompressedPubkey;
  console.log(`generated a fresh MPC_SECP256K1_PUBKEY=${env.MPC_SECP256K1_PUBKEY}`);
  console.log(` ➜ used by contracts to validate signatures`);
  console.log(
    ` ➜ 💡 Set as MPC_SECP256K1_PUBKEY in the environment to skip this step on the next run`,
  );
}

// The protocol contracts are compiled + deployed FIRST: a client contract
// seals the signet signer's address as the cross-contract emitter, the
// client compile symlinks the signet's managed output (its ZK keys) for the
// cross-contract proof, and the fakenet needs both addresses to start.

/**
 * True when the CI zk-key cache contract is in force: `TRUST_PREBUILT_ZK_KEYS=1`
 * AND the given managed keys directory already holds prover keys. Local runs
 * never set the variable — key PRESENCE alone is not FRESHNESS (a circuit
 * edit leaves stale keys behind; locally the contract-address env vars are
 * the skip signal instead). Only a cache keyed on the contract sources, or a
 * build earlier in the same CI run (the responder's bundle, which is never
 * cached), can assert freshness, so trusting prebuilt keys is an explicit
 * opt-in by the environment that produced them (see .github/workflows/ci.yml).
 *
 * @param env - The suite's env accumulator.
 * @param keysDir - The managed keys directory, relative to the repo root.
 * @returns Whether the zk compile step may be skipped.
 */
export function trustsPrebuiltZkKeys(env: NodeJS.ProcessEnv, keysDir: string): boolean {
  if (env.TRUST_PREBUILT_ZK_KEYS !== "1") {
    return false;
  }
  try {
    return readdirSync(join(REPO_ROOT, keysDir)).some((file) => file.endsWith(".prover"));
  } catch {
    return false; // cache miss — the directory does not exist yet
  }
}

/**
 * Compile the signet signer, including proving keys when they are absent.
 *
 * @param env - The suite's env accumulator.
 */
export async function compileSignetSigner(env: NodeJS.ProcessEnv): Promise<void> {
  await compileProtocolContract(env, SIGNET_SIGNER);
}

/**
 * Compile the signet responder, including its MinoCrab zk bundle when its
 * proving keys are absent.
 *
 * @param env - The suite's env accumulator.
 */
export async function compileSignetResponder(env: NodeJS.ProcessEnv): Promise<void> {
  await compileProtocolContract(env, SIGNET_RESPONDER);
}

/**
 * Run a fee-paying call (a deploy, a root-to-child funding transfer) and
 * translate the one opaque node rejection a local stack produces. Waiting
 * for DUST is not this function's job: the deploy plumbing retries the
 * balancing step itself while dust generates, and a wallet with no NIGHT to
 * generate from fails fast with a funding hint, in `ensureFeeReady` when its
 * DUST is below the fee it is asked for and in `coverBalancedTransactionFee`
 * when its DUST is below a deploy's whole fee.
 *
 * @param what - Step label for the error message.
 * @param action - The fee-paying call.
 * @returns Whatever `action` resolves to.
 * @throws {Error} Node error 1010 / "Custom error: 170" (InvalidDustSpendProof)
 *   wrapped with the stack-reset hint, as the raw message is opaque. Any
 *   other error passes through unchanged.
 */
export async function explainDustSpendRejection<T>(
  what: string,
  action: () => Promise<T>,
): Promise<T> {
  try {
    return await action();
  } catch (error) {
    const message = String(error);
    if (
      message.includes("Custom error: 170") ||
      message.includes("InvalidDustSpendProof") ||
      /\b1010\b/.test(message)
    ) {
      throw new Error(
        `${what}: node rejected the dust spend (error 170 = InvalidDustSpendProof). ` +
          "The local chain has diverged from the wallet's dust state: reset the stack " +
          "(docker compose down and up, then redeploy) before rerunning. " +
          `Original error: ${message}`,
        { cause: error },
      );
    }
    throw error;
  }
}

/**
 * Deploy the signet signer and record its address in the accumulator.
 *
 * @param env - The suite's env accumulator, mutated with the address.
 * @param wallets - The pipeline's registry, holding the deployer wallet the funding step synced.
 */
export async function deploySignetSignerStep(
  env: NodeJS.ProcessEnv,
  wallets: WalletRegistry,
): Promise<void> {
  await deployProtocolContractStep(env, wallets, SIGNET_SIGNER);
}

/**
 * Deploy the signet responder and record its address in the accumulator.
 *
 * @param env - The suite's env accumulator, mutated with the address.
 * @param wallets - The pipeline's registry, holding the deployer wallet the funding step synced.
 */
export async function deploySignetResponderStep(
  env: NodeJS.ProcessEnv,
  wallets: WalletRegistry,
): Promise<void> {
  await deployProtocolContractStep(env, wallets, SIGNET_RESPONDER);
}

/**
 * Derive (or check) MPC_RESPONSE_KEY, the deployed CALLER contract's key
 * version 2 attestation key, from the MPC root public key and the caller
 * contract address alone by `deriveMidnightResponseKey`.
 * The key depends on the caller's address, so this step MUST run after the
 * caller deploy, and the flow file then pins it on-chain through the caller's
 * one-shot initialise circuit.
 * The fakenet responder derives the same key per request from its
 * MPC_ROOT_KEY and the request's sender, so nothing extra is handed off.
 *
 * @param env - The suite's env accumulator.
 * @throws {Error} If a pre-set MPC_RESPONSE_KEY disagrees with the derivation.
 */
export function ensureMpcResponseKey(env: NodeJS.ProcessEnv): void {
  const expected = formatSecp256k1PublicKey(
    deriveMidnightResponseKey(
      requireEnv(env, "MPC_SECP256K1_PUBKEY"),
      requireEnv(env, "MIDNIGHT_CALLER_CONTRACT_ADDRESS"),
    ),
  );
  if (env.MPC_RESPONSE_KEY) {
    console.log(`Found MPC_RESPONSE_KEY in the environment as ${env.MPC_RESPONSE_KEY}`);
    if (env.MPC_RESPONSE_KEY !== expected) {
      throw new Error(
        `MPC_RESPONSE_KEY should be derived from MPC_ROOT_KEY + MIDNIGHT_CALLER_CONTRACT_ADDRESS: ` +
          `expected ${expected}, found ${env.MPC_RESPONSE_KEY}`,
      );
    }
    logSkip("check/derive MPC_RESPONSE_KEY public key", `MPC_RESPONSE_KEY is set correctly`);
    return;
  }
  env.MPC_RESPONSE_KEY = expected;
  console.log(`derived a fresh MPC_RESPONSE_KEY=${env.MPC_RESPONSE_KEY}`);
  console.log(
    ` ➜ the MPC's respond-bidirectional key for the caller contract; the flow pins its hash via initialise`,
  );
  console.log(` ➜ 💡 Set as MPC_RESPONSE_KEY in the environment to skip this step on the next run`);
}

// The fakenet responder hand-off, automated. docker compose interpolates the
// fakenet service's environment from the repo-root .env, so the responder can
// only start once MPC_ROOT_KEY and both protocol contract addresses are IN
// THAT FILE — the two steps below persist them (append-only) and start the
// container, right after the protocol deploys so the responder boots and
// syncs while the (long) caller zk compile runs. Set FAKENET_MANAGED=0 to run
// the responder yourself (e.g. `yarn response` in a solana-signet-program
// checkout for responder development) — both steps then skip.

/** The env keys docker compose interpolates into the fakenet service — the hand-off payload. */
const FAKENET_HANDOFF_KEYS = [
  "MPC_ROOT_KEY",
  "MIDNIGHT_SIGNER_CONTRACT_ADDRESS",
  "MIDNIGHT_RESPONDER_CONTRACT_ADDRESS",
] as const;

/**
 * Whether {@link persistFakenetHandoffToDotEnv} appended hand-off values to
 * `.env` THIS run. Read by {@link startFakenetResponder} to decide between a
 * plain `up -d` (values were already in the file — a running responder is
 * already correct) and `--force-recreate` (values newly landed — the
 * responder must re-read `.env` and reset its private state).
 */
let fakenetHandoffAppended = false;

/**
 * Persist the fakenet hand-off values to the repo-root `.env`, append-only.
 * Each key is checked against the FILE (not the process env): already there
 * with the run's value → nothing to do; absent → appended under a provenance
 * comment; present with a DIFFERENT value → hard error, because docker
 * compose reads the file and would start the responder against the stale
 * value while this run uses another.
 *
 * @param env - The suite's env accumulator (holds the run's values).
 * @throws {Error} If a hand-off key in `.env` conflicts with the run's value.
 */
export function persistFakenetHandoffToDotEnv(env: NodeJS.ProcessEnv): void {
  if (env.FAKENET_MANAGED === "0") {
    logSkip(
      "persist fakenet hand-off to .env",
      "FAKENET_MANAGED=0 — you manage the responder and its config yourself",
    );
    return;
  }
  const fileEnv = loadRepoDotEnv();
  const toAppend: Record<string, string> = {};
  for (const key of FAKENET_HANDOFF_KEYS) {
    const runValue = requireEnv(env, key);
    const fileValue = fileEnv[key];
    if (fileValue === runValue) {
      continue;
    }
    if (fileValue !== undefined) {
      throw new Error(
        `${key} conflicts: this run uses ${runValue} (from your shell environment) but .env holds ${fileValue}.` +
          ` docker compose reads .env, so the fakenet responder would start against the stale value.` +
          ` Reconcile the two (usually: update .env and unset the shell override), then rerun.`,
      );
    }
    toAppend[key] = runValue;
  }
  if (Object.keys(toAppend).length === 0) {
    logSkip(
      "persist fakenet hand-off to .env",
      `${FAKENET_HANDOFF_KEYS.join(", ")} are already in .env`,
    );
    return;
  }
  appendRepoDotEnv(
    toAppend,
    `appended by the integration-tests setup (${new Date().toISOString()}) — fakenet responder hand-off`,
  );
  fakenetHandoffAppended = true;
  for (const [key, value] of Object.entries(toAppend)) {
    console.log(`appended ${key}=${value} to .env`);
  }
  console.log(` ➜ docker compose interpolates the fakenet service's environment from .env`);
  console.log(` ➜ append-only: existing .env lines are never modified`);
}

/**
 * Start (or recreate) the fakenet responder compose service. Recreates the
 * container only when {@link persistFakenetHandoffToDotEnv} appended values
 * this run — a recreate re-reads `.env` and resets the responder's private
 * state, which is required after a fresh key/deploy and disruptive otherwise.
 * Container readiness here means `running`; hard readiness is confirmed by
 * the first signature poll in the flows (poll loops tolerate startup lag).
 *
 * @param env - The suite's env accumulator (passed to docker compose, whose
 *   interpolation lets process env win over `.env` — same values by the time
 *   this runs, so the two sources agree).
 * @throws {Error} If docker compose fails or the container is not `running` after `up`.
 */
export async function startFakenetResponder(env: NodeJS.ProcessEnv): Promise<void> {
  if (env.FAKENET_MANAGED === "0") {
    logSkip(
      "start fakenet responder",
      "FAKENET_MANAGED=0 — start it yourself: `docker compose --profile fakenet up -d --force-recreate fakenet`," +
        " or `yarn response` in a solana-signet-program checkout (responder development)",
    );
    return;
  }
  await assertCommandAvailable("docker", ["compose", "version"]);
  console.log(
    fakenetHandoffAppended
      ? "hand-off values newly landed in .env — recreating the responder so it re-reads .env and resets its private state"
      : "hand-off values were already in .env — plain up: a running responder is left untouched",
  );
  const args = [
    "compose",
    "--profile",
    "fakenet",
    "up",
    "-d",
    "--no-deps",
    ...(fakenetHandoffAppended ? ["--force-recreate"] : []),
    "fakenet",
  ];
  console.log(`$ docker ${args.join(" ")}   (cwd: repo root)`);
  await runCommand("docker", args, env, 10 * MINUTE);
  const status = (
    await runCommand(
      "docker",
      ["inspect", "-f", "{{.State.Status}}", "fakenet-responder"],
      env,
      MINUTE,
    )
  ).trim();
  if (status !== "running") {
    throw new Error(
      `fakenet-responder container is "${status}", expected "running" — check \`docker logs fakenet-responder\``,
    );
  }
  console.log("fakenet-responder container is running");
  console.log(" ➜ watch it: `docker logs -f fakenet-responder` — healthy startup prints");
  console.log('   "MidnightMonitor: polling signet signer events at <signet address>"');
}
