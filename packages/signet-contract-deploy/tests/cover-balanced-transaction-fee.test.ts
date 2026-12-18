import { WalletError } from "@midnightntwrk/wallet-sdk-dust-wallet/v2";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { coverBalancedTransactionFee, WalletUnfundedError } from "../src/plumbing/funding.ts";
import {
  deriveAccountKeys,
  deriveAddresses,
  type FacadeState,
  type WalletFacade,
} from "../src/plumbing/wallet.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const SERIALIZED_TRANSACTION = new Uint8Array([1]);

// A wallet holding no NIGHT priced at a 300 SPECK fee before balancing, so
// ensureFeeReady never registers or waits: it passes or refuses the wallet.
function setupCover(dustBalance: bigint) {
  vi.useFakeTimers();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const keys = deriveAccountKeys("01".repeat(32), "preview");
  const dust: Partial<FacadeState["dust"]> = { balance: (): bigint => dustBalance };
  const unshielded: Partial<FacadeState["unshielded"]> = { balances: {} };
  const state = {
    dust: dust as FacadeState["dust"],
    unshielded: unshielded as FacadeState["unshielded"],
  } as FacadeState;
  const adopted = { stage: "Unproven" };
  const facade = {
    waitForSyncedState: vi.fn<WalletFacade["waitForSyncedState"]>().mockResolvedValue(state),
    adoptTransaction: vi.fn().mockReturnValue(adopted),
    calculateTransactionFee: vi
      .fn<WalletFacade["calculateTransactionFee"]>()
      .mockResolvedValue(300n),
    estimateTransactionFee: vi.fn<WalletFacade["estimateTransactionFee"]>(),
    registerNightUtxosForDustGeneration: vi.fn(),
    balanceUnprovenTransaction: vi.fn(),
    signRecipe: vi.fn(),
    finalizeRecipe: vi.fn(),
    submitTransaction: vi.fn(),
  };
  const partialWallet: Partial<WalletFacade> = facade;
  return { keys, state, adopted, facade, wallet: partialWallet as WalletFacade };
}

// The dust wallet's own refusal as `estimateTransactionFee` rejects with it:
// the typed failure inside the fiber wrapper `Effect.runPromise` throws.
async function dustEstimateRejection(): Promise<unknown> {
  const failure = new WalletError.InsufficientFundsError({
    message: "Insufficient Funds: could not balance dust",
    tokenType: "dust",
  });
  return Effect.runPromise(Effect.fail(failure)).catch((rejection: unknown) => rejection);
}

describe("coverBalancedTransactionFee", () => {
  it("returns the whole fee the facade estimates, with the TTL submission uses", async () => {
    const { keys, state, adopted, facade, wallet } = setupCover(1000n);
    facade.estimateTransactionFee.mockResolvedValue(350n);
    const expiry = new Date(Date.now() + 30 * 60 * 1000);

    const balancedFee = await coverBalancedTransactionFee(
      wallet,
      keys,
      state,
      "preview",
      undefined,
      SERIALIZED_TRANSACTION,
    );

    expect(balancedFee).toBe(350n);
    expect(facade.adoptTransaction).toHaveBeenCalledWith(SERIALIZED_TRANSACTION, "Unproven");
    expect(facade.estimateTransactionFee).toHaveBeenCalledExactlyOnceWith(adopted, {
      ttl: expiry,
    });
    expect(facade.balanceUnprovenTransaction).not.toHaveBeenCalled();
    expect(facade.submitTransaction).not.toHaveBeenCalled();
  });

  it("waits out an insufficient-DUST refusal and estimates again", async () => {
    const { keys, state, facade, wallet } = setupCover(1000n);
    const refusal = await dustEstimateRejection();
    facade.estimateTransactionFee.mockRejectedValueOnce(refusal).mockResolvedValueOnce(350n);

    const result = coverBalancedTransactionFee(
      wallet,
      keys,
      state,
      "preview",
      undefined,
      SERIALIZED_TRANSACTION,
    );
    await vi.advanceTimersByTimeAsync(15_000);

    await expect(result).resolves.toBe(350n);
    expect(facade.estimateTransactionFee).toHaveBeenCalledTimes(2);
    expect(console.warn).toHaveBeenCalledWith("DUST fee balancing failed, retrying:", refusal);
  });

  it("throws the uncovered-fee error with nothing balanced, signed or submitted once the budget is spent", async () => {
    const { keys, state, facade, wallet } = setupCover(1000n);
    const refusal = await dustEstimateRejection();
    facade.estimateTransactionFee.mockRejectedValue(refusal);

    const [outcome] = await Promise.allSettled([
      coverBalancedTransactionFee(
        wallet,
        keys,
        state,
        "preview",
        undefined,
        SERIALIZED_TRANSACTION,
      ),
      vi.advanceTimersByTimeAsync(6 * 60 * 1000),
    ]);

    expect(outcome.status).toBe("rejected");
    const error: unknown = outcome.status === "rejected" ? outcome.reason : undefined;
    expect(error).toBeInstanceOf(Error);
    expect(error).toHaveProperty(
      "message",
      expect.stringContaining(
        "spendable DUST did not cover the transaction's whole fee, balancing included",
      ),
    );
    expect(error).toHaveProperty("cause", refusal);
    expect(facade.balanceUnprovenTransaction).not.toHaveBeenCalled();
    expect(facade.signRecipe).not.toHaveBeenCalled();
    expect(facade.finalizeRecipe).not.toHaveBeenCalled();
    expect(facade.submitTransaction).not.toHaveBeenCalled();
  });

  it("throws any other estimate failure at once", async () => {
    const { keys, state, facade, wallet } = setupCover(1000n);
    // A plain error carrying the dust wallet's wording is not its typed failure.
    const failure = new Error("Insufficient Funds: could not balance dust");
    facade.estimateTransactionFee.mockRejectedValue(failure);

    await expect(
      coverBalancedTransactionFee(
        wallet,
        keys,
        state,
        "preview",
        undefined,
        SERIALIZED_TRANSACTION,
      ),
    ).rejects.toBe(failure);
    expect(facade.estimateTransactionFee).toHaveBeenCalledOnce();
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("refuses a wallet with no NIGHT and less DUST than the fee before balancing without estimating", async () => {
    const { keys, state, facade, wallet } = setupCover(299n);

    await expect(
      coverBalancedTransactionFee(
        wallet,
        keys,
        state,
        "preview",
        "https://faucet.example",
        SERIALIZED_TRANSACTION,
      ),
    ).rejects.toEqual(
      new WalletUnfundedError(
        deriveAddresses(keys, "preview").unshielded,
        "https://faucet.example",
      ),
    );
    expect(facade.estimateTransactionFee).not.toHaveBeenCalled();
  });
});
