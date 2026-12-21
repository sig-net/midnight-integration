import {
  buildDeployTransaction,
  type FacadeState,
  type WalletFacade,
  withSyncedWalletFacade,
} from "@sig-net/midnight-contract-deploy";
import { afterEach, describe, expect, it, vi } from "vitest";

import { deployCaller } from "../src/deploy-caller.ts";

vi.mock(import("@sig-net/midnight-contract-deploy"), async (importOriginal) => ({
  ...(await importOriginal()),
  buildDeployTransaction: vi.fn(),
  withSyncedWalletFacade: vi.fn(),
}));

afterEach(() => vi.restoreAllMocks());

const ENV = {
  NETWORK_ID: "undeployed",
  DEPLOYER_SEED: "01".repeat(32),
  MIDNIGHT_SIGNER_CONTRACT_ADDRESS: "5e".repeat(32),
};

// A deployer holding no NIGHT and 1000 SPECKs of DUST, above the 300 SPECK fee
// before balancing, so the deploy neither registers NIGHT nor waits for DUST.
function setupDeploy() {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const dust: Partial<FacadeState["dust"]> = { balance: (): bigint => 1000n, availableCoins: [] };
  const unshielded: Partial<FacadeState["unshielded"]> = { balances: {}, availableCoins: [] };
  const state = {
    dust: dust as FacadeState["dust"],
    unshielded: unshielded as FacadeState["unshielded"],
  } as FacadeState;
  const facade = {
    adoptTransaction: vi.fn(),
    calculateTransactionFee: vi
      .fn<WalletFacade["calculateTransactionFee"]>()
      .mockResolvedValue(300n),
    estimateTransactionFee: vi.fn<WalletFacade["estimateTransactionFee"]>(),
    balanceUnprovenTransaction: vi.fn().mockResolvedValue({ type: "UNPROVEN_TRANSACTION" }),
    signRecipe: vi.fn().mockResolvedValue({ type: "UNPROVEN_TRANSACTION" }),
    finalizeRecipe: vi.fn().mockResolvedValue({}),
    submitTransaction: vi.fn<WalletFacade["submitTransaction"]>().mockResolvedValue("tx-1"),
  };
  const partialWallet: Partial<WalletFacade> = facade;
  vi.mocked(withSyncedWalletFacade).mockImplementation((_keys, _config, _label, _env, fn) =>
    fn(partialWallet as WalletFacade, state),
  );
  vi.mocked(buildDeployTransaction).mockResolvedValue({
    contractAddress: "ab".repeat(32),
    serializedTransaction: new Uint8Array([1]),
  });
  return facade;
}

describe("deployCaller", () => {
  it("submits only after the whole-fee estimate succeeded", async () => {
    const facade = setupDeploy();
    facade.estimateTransactionFee.mockResolvedValue(350n);

    const deployment = await deployCaller(ENV);

    expect(deployment).toEqual({ contractAddress: "ab".repeat(32), txId: "tx-1" });
    expect(facade.estimateTransactionFee).toHaveBeenCalledOnce();
    expect(facade.submitTransaction).toHaveBeenCalledOnce();
    const [estimateOrder] = facade.estimateTransactionFee.mock.invocationCallOrder;
    const [balanceOrder] = facade.balanceUnprovenTransaction.mock.invocationCallOrder;
    expect(estimateOrder).toBeLessThan(balanceOrder ?? 0);
  });

  it("submits nothing when the whole-fee estimate fails", async () => {
    const facade = setupDeploy();
    const failure = new Error("indexer unreachable");
    facade.estimateTransactionFee.mockRejectedValue(failure);

    await expect(deployCaller(ENV)).rejects.toBe(failure);
    expect(facade.balanceUnprovenTransaction).not.toHaveBeenCalled();
    expect(facade.signRecipe).not.toHaveBeenCalled();
    expect(facade.finalizeRecipe).not.toHaveBeenCalled();
    expect(facade.submitTransaction).not.toHaveBeenCalled();
  });
});
