import { describe, expect, it } from "vitest";

import {
  BYTES_32,
  decodeExactly,
  DOMAIN_FIELD_BYTES_32,
  UINT_64,
} from "../src/compact-descriptors.ts";
import { HashDomain, pureCircuits } from "../src/index.ts";
import { type RequestIdPreimage, requestIdPreimageDescriptor } from "../src/signet-requests.ts";

describe("decodeExactly", () => {
  it("round-trips a whole value through its descriptor", () => {
    expect(decodeExactly(UINT_64, UINT_64.toValue(7n), "counter")).toBe(7n);
  });

  it("re-pads the trailing zeros the state layer trims", () => {
    const stored = new Uint8Array(32).fill(0xab);
    stored[31] = 0;
    // toValue trims the zero tail, as the ledger stores atoms.
    const atoms = BYTES_32.toValue(stored);
    expect(atoms[0]).toHaveLength(31);
    expect(decodeExactly(BYTES_32, atoms, "id")).toEqual(stored);
  });

  it("rejects leftover atoms instead of decoding a prefix", () => {
    const atoms = [...UINT_64.toValue(7n), ...UINT_64.toValue(8n)];
    expect(() => decodeExactly(UINT_64, atoms, "counter")).toThrow(
      "counter decode left 1 of 2 atoms unconsumed",
    );
  });

  it("never mutates the input atoms", () => {
    const atoms = UINT_64.toValue(7n);
    decodeExactly(UINT_64, atoms, "counter");
    expect(atoms).toHaveLength(1);
  });
});

describe("raw codecs against compactc's serialize and deserialize", () => {
  const PREIMAGE: RequestIdPreimage = {
    keyVersion: 2n,
    sender: { bytes: new Uint8Array(32).fill(0xc1) },
    path: new Uint8Array(32).fill(0xa2),
    algo: 1,
    txParamType: 1,
    txParamsDigest: new Uint8Array(32).fill(0xd3),
    executionDest: new Uint8Array(64).fill(0xe4),
  };

  it("lays out a struct with a ContractAddress member as the compiler does", () => {
    const compiled = pureCircuits.serializeRequestIdPreimageV1(PREIMAGE);
    expect(requestIdPreimageDescriptor.rawSerializedSize).toBe(163);
    expect(compiled).toHaveLength(2 + requestIdPreimageDescriptor.rawSerializedSize);
    const raw = new Uint8Array(requestIdPreimageDescriptor.rawSerializedSize);
    requestIdPreimageDescriptor.serializeRaw(PREIMAGE, raw, 0);
    expect(raw).toEqual(compiled.subarray(2));
    expect(requestIdPreimageDescriptor.deserializeRaw(compiled, 2)).toEqual(PREIMAGE);
    expect(pureCircuits.deserializeRequestIdPreimageV1(compiled)).toEqual(PREIMAGE);
  });

  it("lays out a tuple as the compiler does", () => {
    const value: [HashDomain, bigint, Uint8Array] = [
      HashDomain.evmType2TxWord,
      2n ** 250n + 12345n,
      new Uint8Array(32).fill(0xb5),
    ];
    const compiled = pureCircuits.serializeDomainFieldBytes32(value);
    expect(DOMAIN_FIELD_BYTES_32.rawSerializedSize).toBe(65);
    expect(compiled).toHaveLength(2 + DOMAIN_FIELD_BYTES_32.rawSerializedSize);
    const raw = new Uint8Array(DOMAIN_FIELD_BYTES_32.rawSerializedSize);
    DOMAIN_FIELD_BYTES_32.serializeRaw(value, raw, 0);
    expect(raw).toEqual(compiled.subarray(2));
    expect(DOMAIN_FIELD_BYTES_32.deserializeRaw(compiled, 2)).toEqual(value);
    expect(pureCircuits.deserializeDomainFieldBytes32(compiled)).toEqual(value);
  });
});
