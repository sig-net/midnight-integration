import { afterEach, describe, expect, it, vi } from "vitest";

import {
  deployProtocolContract,
  type DeployTransactionBuilder,
} from "../src/deploy-protocol-contract.ts";
import { getMidnightNodeConfig } from "../src/plumbing/midnight-node-config.ts";
import {
  deriveAccountKeys,
  type FacadeState,
  type WalletFacade,
  WalletRegistry,
} from "../src/plumbing/wallet.ts";

afterEach(() => vi.restoreAllMocks());

// A deployer holding no NIGHT and 1000 SPECKs of DUST, above the 300 SPECK fee
// before balancing, so the deploy neither registers NIGHT nor waits for DUST.
function setupDeploy() {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "table").mockImplementation(() => undefined);
  const env = { NETWORK_ID: "preview", DEPLOYER_SEED: "01".repeat(32) };
  const keys = deriveAccountKeys("01".repeat(32), "preview");
  const dust: Partial<FacadeState["dust"]> = { balance: (): bigint => 1000n, availableCoins: [] };
  const unshielded: Partial<FacadeState["unshielded"]> = { balances: {}, availableCoins: [] };
  const state = {
    dust: dust as FacadeState["dust"],
    unshielded: unshielded as FacadeState["unshielded"],
  } as FacadeState;
  const facade = {
    waitForSyncedState: vi.fn<WalletFacade["waitForSyncedState"]>().mockResolvedValue(state),
    adoptTransaction: vi.fn(),
    calculateTransactionFee: vi
      .fn<WalletFacade["calculateTransactionFee"]>()
      .mockResolvedValue(300n),
    estimateTransactionFee: vi.fn<WalletFacade["estimateTransactionFee"]>(),
    registerNightUtxosForDustGeneration: vi.fn(),
    balanceUnprovenTransaction: vi.fn().mockResolvedValue({ type: "UNPROVEN_TRANSACTION" }),
    signRecipe: vi.fn().mockResolvedValue({ type: "UNPROVEN_TRANSACTION" }),
    finalizeRecipe: vi.fn().mockResolvedValue({}),
    submitTransaction: vi.fn<WalletFacade["submitTransaction"]>().mockResolvedValue("tx-1"),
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
  return { env, facade, registry, buildTransaction };
}

describe("deployProtocolContract", () => {
  it("submits only after the whole-fee estimate succeeded, and logs that fee", async () => {
    const { env, facade, registry, buildTransaction } = setupDeploy();
    facade.estimateTransactionFee.mockResolvedValue(350n);

    const deployment = await deployProtocolContract(
      "signet-signer",
      buildTransaction,
      env,
      registry,
    );

    expect(deployment).toEqual({ contractAddress: "ab".repeat(32), txId: "tx-1" });
    expect(facade.estimateTransactionFee).toHaveBeenCalledOnce();
    expect(facade.submitTransaction).toHaveBeenCalledOnce();
    const [estimateOrder] = facade.estimateTransactionFee.mock.invocationCallOrder;
    const [balanceOrder] = facade.balanceUnprovenTransaction.mock.invocationCallOrder;
    expect(estimateOrder).toBeLessThan(balanceOrder ?? 0);
    expect(console.log).toHaveBeenCalledWith(
      "estimated fee, balancing included: 0.00000000000035 DUST",
    );
  });

  it("submits nothing when the whole-fee estimate fails", async () => {
    const { env, facade, registry, buildTransaction } = setupDeploy();
    const failure = new Error("indexer unreachable");
    facade.estimateTransactionFee.mockRejectedValue(failure);

    await expect(
      deployProtocolContract("signet-signer", buildTransaction, env, registry),
    ).rejects.toBe(failure);
    expect(facade.balanceUnprovenTransaction).not.toHaveBeenCalled();
    expect(facade.signRecipe).not.toHaveBeenCalled();
    expect(facade.finalizeRecipe).not.toHaveBeenCalled();
    expect(facade.submitTransaction).not.toHaveBeenCalled();
  });
});
