import { describe, expect, it } from "vitest";

import { pureCircuits, type TronTriggerSmartContractTxParams } from "../src/index.ts";

const INT64_MAX = 2n ** 63n - 1n;

const VALID_TRON_TX_PARAMS: TronTriggerSmartContractTxParams = {
  refBlockBytes: new Uint8Array(2).fill(0x27),
  refBlockHash: new Uint8Array(8).fill(0x42),
  timestamp: 1_800_000_000_000n,
  expiration: 1_800_000_600_000n,
  feeLimit: 100_000_000n,
  contractAddress: Uint8Array.from([0x41, ...new Uint8Array(20).fill(0xaa)]),
  callValue: 0n,
  calldata: {
    is_some: true,
    value: {
      selector: Uint8Array.from([0xa9, 0x05, 0x9c, 0xbb]),
      noWords: 2n,
      words: [new Uint8Array(32).fill(1), new Uint8Array(32).fill(2)],
    },
  },
};

describe("assertTronTriggerSmartContractTxParamsV1", () => {
  it.each([
    ["valid params", {}],
    ["int64 maxima", { expiration: INT64_MAX, feeLimit: INT64_MAX, callValue: INT64_MAX }],
  ] as const)("admits %s", (_name, delta: Partial<TronTriggerSmartContractTxParams>) => {
    expect(
      pureCircuits.assertTronTriggerSmartContractTxParamsV1_2({
        ...VALID_TRON_TX_PARAMS,
        ...delta,
      }),
    ).toEqual([]);
  });

  it.each([
    [
      "timestamp past int64",
      { timestamp: INT64_MAX + 1n, expiration: INT64_MAX },
      "Tron timestamp exceeds int64",
    ],
    ["expiration past int64", { expiration: INT64_MAX + 1n }, "Tron expiration exceeds int64"],
    ["fee limit past int64", { feeLimit: INT64_MAX + 1n }, "Tron fee limit exceeds int64"],
    ["call value past int64", { callValue: INT64_MAX + 1n }, "Tron call value exceeds int64"],
    [
      "a contract address without the 0x41 prefix",
      { contractAddress: Uint8Array.from([0x42, ...new Uint8Array(20).fill(0xaa)]) },
      "Tron contract address must carry the 0x41 prefix",
    ],
    [
      "expiration equal to timestamp",
      { expiration: 1_800_000_000_000n },
      "Tron expiration must follow its timestamp",
    ],
    [
      "expiration before timestamp",
      { expiration: 1_799_999_999_999n },
      "Tron expiration must follow its timestamp",
    ],
  ] as const)("refuses %s", (_name, delta: Partial<TronTriggerSmartContractTxParams>, error) => {
    expect(() =>
      pureCircuits.assertTronTriggerSmartContractTxParamsV1_2({
        ...VALID_TRON_TX_PARAMS,
        ...delta,
      }),
    ).toThrow(error);
  });

  it("pins the int64 bound", () => {
    expect(pureCircuits.tronInt64Max()).toBe(INT64_MAX);
  });
});
