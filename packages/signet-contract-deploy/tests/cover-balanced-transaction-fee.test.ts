import { WalletError } from "@midnightntwrk/wallet-sdk-dust-wallet/v2";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { formatNightToGenerateFeeBeforeBalancing } from "../src/plumbing/dust-generation.ts";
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

// A wallet priced at a 300 SPECK fee before balancing whose NIGHT is all
// registered, so ensureFeeReady registers nothing.
function setupCover(dustBalance: bigint, night: bigint) {
  vi.useFakeTimers();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const keys = deriveAccountKeys("01".repeat(32), "preview");
  const dust: Partial<FacadeState["dust"]> = { balance: (): bigint => dustBalance };
  const unshielded: Partial<FacadeState["unshielded"]> = {
    balances: night === 0n ? {} : { ["00".repeat(32)]: night },
    availableCoins: [],
  };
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
    const { keys, state, adopted, facade, wallet } = setupCover(1000n, 7n);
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
    expect(console.log).toHaveBeenCalledWith(formatNightToGenerateFeeBeforeBalancing(300n));
    expect(facade.adoptTransaction).toHaveBeenCalledWith(SERIALIZED_TRANSACTION, "Unproven");
    expect(facade.estimateTransactionFee).toHaveBeenCalledExactlyOnceWith(adopted, {
      ttl: expiry,
    });
    expect(facade.balanceUnprovenTransaction).not.toHaveBeenCalled();
    expect(facade.submitTransaction).not.toHaveBeenCalled();
  });

  it("waits out an insufficient-DUST refusal and estimates again", async () => {
    const { keys, state, facade, wallet } = setupCover(1000n, 7n);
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
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(
      "the wallet's DUST does not cover the fee yet, trying again: Insufficient Funds: could not balance dust",
    );
  });

  it("logs the NIGHT that generates the fee before balancing ahead of the wait for it", async () => {
    const { keys, state, facade, wallet } = setupCover(100n, 7n);
    const generatedDust: Partial<FacadeState["dust"]> = { balance: (): bigint => 300n };
    facade.waitForSyncedState.mockResolvedValue({
      dust: generatedDust as FacadeState["dust"],
      unshielded: state.unshielded,
    } as FacadeState);
    facade.estimateTransactionFee.mockResolvedValue(350n);

    await coverBalancedTransactionFee(
      wallet,
      keys,
      state,
      "preview",
      undefined,
      SERIALIZED_TRANSACTION,
    );

    const logged = vi.mocked(console.log).mock.calls.map(([line]) => String(line));
    const nightLine = logged.indexOf(formatNightToGenerateFeeBeforeBalancing(300n));
    const waitLine = logged.findIndex((line) => line.startsWith("waiting for spendable DUST"));
    expect(nightLine).toBeGreaterThanOrEqual(0);
    expect(waitLine).toBeGreaterThan(nightLine);
  });

  it("throws the uncovered-fee error with nothing balanced, signed or submitted once the budget is spent", async () => {
    const { keys, state, facade, wallet } = setupCover(1000n, 7n);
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
    // One estimate every 15 seconds from the start to the end of the 6 minute budget.
    expect(facade.estimateTransactionFee).toHaveBeenCalledTimes(25);
    expect(facade.balanceUnprovenTransaction).not.toHaveBeenCalled();
    expect(facade.signRecipe).not.toHaveBeenCalled();
    expect(facade.finalizeRecipe).not.toHaveBeenCalled();
    expect(facade.submitTransaction).not.toHaveBeenCalled();
  });

  it("throws any other estimate failure at once", async () => {
    const { keys, state, facade, wallet } = setupCover(1000n, 7n);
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
    const { keys, state, facade, wallet } = setupCover(299n, 0n);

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

  it("refuses a wallet with no NIGHT whose whole fee the estimate refuses, without waiting", async () => {
    const { keys, state, facade, wallet } = setupCover(1000n, 0n);
    facade.estimateTransactionFee.mockRejectedValue(await dustEstimateRejection());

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
    expect(facade.estimateTransactionFee).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    expect(console.warn).not.toHaveBeenCalled();
    expect(facade.submitTransaction).not.toHaveBeenCalled();
  });
});
