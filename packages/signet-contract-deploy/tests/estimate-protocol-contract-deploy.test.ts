import * as ledger from "@midnightntwrk/ledger-v9";
import { WalletError } from "@midnightntwrk/wallet-sdk-dust-wallet/v2";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  type DeployTransactionBuilder,
  estimateProtocolContractDeploy,
} from "../src/deploy-protocol-contract.ts";
import { formatNightToGenerateDust } from "../src/plumbing/dust-generation.ts";
import { formatNightToGenerateFeeBeforeBalancing } from "../src/plumbing/funding.ts";
import { getMidnightNodeConfig } from "../src/plumbing/midnight-node-config.ts";
import {
  deriveAccountKeys,
  deriveAddresses,
  type FacadeState,
  type WalletFacade,
  WalletRegistry,
} from "../src/plumbing/wallet.ts";

afterEach(() => vi.restoreAllMocks());

const ESTIMATE_ONLY_LINE =
  "estimate only (DEPLOY_ESTIMATE_ONLY=1): signet-signer was not deployed and nothing was submitted";

// A deployer holding NIGHT and no DUST, whose deploy is priced at 300 SPECKs
// before balancing.
function setupEstimate() {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "table").mockImplementation(() => undefined);
  const env = { NETWORK_ID: "preview", DEPLOYER_SEED: "01".repeat(32) };
  const keys = deriveAccountKeys("01".repeat(32), "preview");
  const dust: Partial<FacadeState["dust"]> = { balance: (): bigint => 0n, availableCoins: [] };
  const unshielded: Partial<FacadeState["unshielded"]> = {
    balances: { ["00".repeat(32)]: 7n },
    availableCoins: [],
  };
  const state = {
    dust: dust as FacadeState["dust"],
    unshielded: unshielded as FacadeState["unshielded"],
  } as FacadeState;
  const facade = {
    waitForSyncedState: vi.fn().mockResolvedValue(state),
    adoptTransaction: vi.fn(),
    calculateTransactionFee: vi.fn().mockResolvedValue(300n),
    estimateTransactionFee: vi.fn<WalletFacade["estimateTransactionFee"]>(),
    registerNightUtxosForDustGeneration: vi.fn(),
    transferTransaction: vi.fn(),
    balanceUnprovenTransaction: vi.fn(),
    signRecipe: vi.fn(),
    finalizeRecipe: vi.fn(),
    submitTransaction: vi.fn(),
  };
  const partialWallet: Partial<WalletFacade> = facade;
  const registry = new WalletRegistry(getMidnightNodeConfig(env), env);
  vi.spyOn(registry, "wallet").mockResolvedValue({
    label: "deployer",
    facade: partialWallet as WalletFacade,
    keys,
  });
  const buildTransaction = vi.fn<DeployTransactionBuilder>().mockResolvedValue({
    contractAddress: "ab".repeat(32),
    serializedTransaction: new Uint8Array([1]),
  });
  return { env, keys, facade, registry, buildTransaction };
}

describe("estimateProtocolContractDeploy", () => {
  it("reports the whole fee as balancedFee when the wallet's DUST covers it", async () => {
    const { env, keys, facade, registry, buildTransaction } = setupEstimate();
    facade.estimateTransactionFee.mockResolvedValue(350n);

    const estimate = await estimateProtocolContractDeploy(
      "signet-signer",
      buildTransaction,
      env,
      registry,
    );

    expect(estimate).toStrictEqual({
      contractAddress: "ab".repeat(32),
      feeBeforeBalancing: 300n,
      balancedFee: 350n,
      funding: { addresses: deriveAddresses(keys, "preview"), night: 7n, dust: 0n },
    });
    expect(vi.mocked(console.log).mock.calls.slice(-4)).toStrictEqual([
      ["fee before balancing: 0.0000000000003 DUST for 1 transaction"],
      ["estimated fee, balancing included: 0.00000000000035 DUST for 1 transaction"],
      [formatNightToGenerateDust(350n, ledger.LedgerParameters.initialParameters().dust)],
      [ESTIMATE_ONLY_LINE],
    ]);
    expect(facade.estimateTransactionFee).toHaveBeenCalledOnce();
    expect(facade.registerNightUtxosForDustGeneration).not.toHaveBeenCalled();
    expect(facade.transferTransaction).not.toHaveBeenCalled();
    expect(facade.balanceUnprovenTransaction).not.toHaveBeenCalled();
    expect(facade.signRecipe).not.toHaveBeenCalled();
    expect(facade.finalizeRecipe).not.toHaveBeenCalled();
    expect(facade.submitTransaction).not.toHaveBeenCalled();
  });

  it("reports feeBeforeBalancing alone after one insufficient-DUST refusal", async () => {
    const { env, keys, facade, registry, buildTransaction } = setupEstimate();
    // The dust wallet's own refusal, the typed failure inside the fiber wrapper.
    const refusal = await Effect.runPromise(
      Effect.fail(
        new WalletError.InsufficientFundsError({
          message: "Insufficient Funds: could not balance dust",
          tokenType: "dust",
        }),
      ),
    ).catch((rejection: unknown) => rejection);
    facade.estimateTransactionFee.mockRejectedValue(refusal);

    const estimate = await estimateProtocolContractDeploy(
      "signet-signer",
      buildTransaction,
      env,
      registry,
    );

    expect(estimate).toStrictEqual({
      contractAddress: "ab".repeat(32),
      feeBeforeBalancing: 300n,
      funding: { addresses: deriveAddresses(keys, "preview"), night: 7n, dust: 0n },
    });
    expect(vi.mocked(console.log).mock.calls.slice(-4)).toStrictEqual([
      ["fee before balancing: 0.0000000000003 DUST for 1 transaction"],
      [
        "estimated fee, balancing included: not priced, because this wallet's DUST does not cover it. Balancing adds its own fee to the fee before balancing.",
      ],
      [formatNightToGenerateFeeBeforeBalancing(300n)],
      [ESTIMATE_ONLY_LINE],
    ]);
    expect(formatNightToGenerateFeeBeforeBalancing(300n)).toMatch(
      /^computed from the fee before balancing, so balancing is extra:\n/,
    );
    expect(facade.estimateTransactionFee).toHaveBeenCalledOnce();
    expect(facade.registerNightUtxosForDustGeneration).not.toHaveBeenCalled();
    expect(facade.balanceUnprovenTransaction).not.toHaveBeenCalled();
    expect(facade.submitTransaction).not.toHaveBeenCalled();
  });

  it("throws any other estimate failure", async () => {
    const { env, facade, registry, buildTransaction } = setupEstimate();
    const failure = new Error("indexer unreachable");
    facade.estimateTransactionFee.mockRejectedValue(failure);

    await expect(
      estimateProtocolContractDeploy("signet-signer", buildTransaction, env, registry),
    ).rejects.toBe(failure);
    expect(facade.estimateTransactionFee).toHaveBeenCalledOnce();
    expect(facade.submitTransaction).not.toHaveBeenCalled();
  });
});
