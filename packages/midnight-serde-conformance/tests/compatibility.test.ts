import { readFileSync } from "node:fs";

import {
  CompactDecodingError,
  compactDeserialize,
  compactSerialize,
  type CompactValue,
  type Schema,
} from "@sig-net/midnight-serde";
import { describe, expect, it } from "vitest";

import { pureCircuits } from "../managed/contract/index.js";
import { CASES } from "../src/cases.ts";
import { fixtureIdentity } from "../src/toolchain.ts";

const RESULT: Schema = { struct: { ok: "bool", amount: "u128" } };
const STATUS: Schema = {
  enum: [
    { struct: { Pending: { struct: {} } } },
    { struct: { Ready: { struct: {} } } },
    { struct: { Done: { struct: {} } } },
  ],
};

describe("compiled Compact serialisation compatibility", () => {
  it("verifies the compiler identity and a non-empty corpus", () => {
    expect(fixtureIdentity().release).toBe("0.38.0-rc.1");
    expect(CASES.length).toBeGreaterThan(0);
  });
  it.each(CASES)("$name", ({ schema, value, length, bytes }) => {
    expect(compactSerialize(schema, value, length)).toEqual(bytes);
    expect(compactDeserialize(schema, bytes)).toEqual(value);
  });
  it("pins the Rust corpus to the compiled fixture bytes", () => {
    const actual = JSON.parse(
      readFileSync(new URL("../corpus/compact-corpus.json", import.meta.url), "utf8"),
    ) as object;
    const expected = CASES.map(({ name, value, length, bytes }) => ({
      name,
      value,
      length,
      hex: Buffer.from(bytes).toString("hex"),
    }));
    expect(actual).toEqual(
      JSON.parse(
        JSON.stringify(
          expected,
          (_key, value: object | string | number | bigint | boolean | null) =>
            typeof value === "bigint" ? value.toString() : value,
        ),
      ),
    );
  });
  it("reads a value with no fields from the compiled two version bytes", () => {
    expect(pureCircuits.deNoFields(compactSerialize({ struct: {} }, {}))).toEqual([]);
  });
  const refusals: {
    name: string;
    bytes: Uint8Array;
    decode: (bytes: Uint8Array) => void;
    circuit: (bytes: Uint8Array) => void;
    circuitError: string;
    decodeError: string;
  }[] = [
    {
      name: "a major version byte other than 0",
      bytes: Uint8Array.of(1, 0, ...new Uint8Array(17)),
      decode: (bytes) => compactDeserialize(RESULT, bytes),
      circuit: (bytes) => pureCircuits.deResult(bytes),
      circuitError: "version mismatch, expected 0.0",
      decodeError: "Serialisation version mismatch, expected 0.0",
    },
    {
      name: "a minor version byte other than 0",
      bytes: Uint8Array.of(0, 1, ...new Uint8Array(17)),
      decode: (bytes) => compactDeserialize(RESULT, bytes),
      circuit: (bytes) => pureCircuits.deResult(bytes),
      circuitError: "version mismatch, expected 0.0",
      decodeError: "Serialisation version mismatch, expected 0.0",
    },
    {
      name: "the version bytes of a value with no fields",
      bytes: Uint8Array.of(0, 1),
      decode: (bytes) => compactDeserialize({ struct: {} }, bytes),
      circuit: (bytes) => pureCircuits.deNoFields(bytes),
      circuitError: "version mismatch, expected 0.0",
      decodeError: "Serialisation version mismatch, expected 0.0",
    },
    {
      name: "a Boolean byte other than 0 or 1",
      bytes: Uint8Array.of(0, 0, 2),
      decode: (bytes) => compactDeserialize("bool", bytes),
      circuit: (bytes) => pureCircuits.deBool(bytes),
      circuitError: "expected Boolean",
      decodeError: "Bytes are not the canonical encoding of the value they decode to",
    },
    {
      name: "a Boolean byte other than 0 or 1 ahead of a u128",
      bytes: Uint8Array.of(0, 0, 2, ...new Uint8Array(16)),
      decode: (bytes) => compactDeserialize(RESULT, bytes),
      circuit: (bytes) => pureCircuits.deResult(bytes),
      circuitError: "expected Boolean",
      decodeError: "Bytes are not the canonical encoding of the value they decode to",
    },
    {
      name: "an enum ordinal one past the last variant",
      bytes: Uint8Array.of(0, 0, 3),
      decode: (bytes) => compactDeserialize(STATUS, bytes),
      circuit: (bytes) => pureCircuits.deStatus(bytes),
      circuitError: "expected Enum[<=2]",
      decodeError: "Bytes do not decode as a value of the schema's type",
    },
  ];
  it.each(refusals)(
    "refuses $name, as the compiled deserialize does",
    ({ bytes, decode, circuit, circuitError, decodeError }) => {
      expect(() => {
        circuit(bytes);
      }).toThrow(circuitError);
      expect(() => {
        decode(bytes);
      }).toThrow(CompactDecodingError);
      expect(() => {
        decode(bytes);
      }).toThrow(decodeError);
    },
  );
  it("reads a value followed by non-zero bytes, as the compiled deserialize does", () => {
    const bytes = Uint8Array.of(
      0,
      0,
      1,
      7,
      ...new Uint8Array(15),
      255,
      1,
      2,
      3,
      4,
      5,
      6,
      7,
      8,
      9,
      10,
      11,
      12,
    );
    expect(pureCircuits.dePaddedResult(bytes)).toEqual({ ok: true, amount: 7n });
    expect(compactDeserialize(RESULT, bytes)).toEqual({ ok: true, amount: 7n });
  });
  const unwritable: {
    name: string;
    schema: Schema;
    value: CompactValue;
    circuit: () => void;
    circuitError: string;
    refusal: typeof RangeError | typeof TypeError;
  }[] = [
    {
      name: "Uint<8> maximum + 1",
      schema: "u8",
      value: 256,
      circuit: () => pureCircuits.serU8(256n),
      circuitError: "expected value of type Uint<0..256>",
      refusal: RangeError,
    },
    {
      name: "Uint<8> -1",
      schema: "u8",
      value: -1,
      circuit: () => pureCircuits.serU8(-1n),
      circuitError: "expected value of type Uint<0..256>",
      refusal: RangeError,
    },
    {
      name: "Uint<16> maximum + 1",
      schema: "u16",
      value: 65536,
      circuit: () => pureCircuits.serU16(65536n),
      circuitError: "expected value of type Uint<0..65536>",
      refusal: RangeError,
    },
    {
      name: "Uint<16> -1",
      schema: "u16",
      value: -1,
      circuit: () => pureCircuits.serU16(-1n),
      circuitError: "expected value of type Uint<0..65536>",
      refusal: RangeError,
    },
    {
      name: "Uint<32> maximum + 1",
      schema: "u32",
      value: 2 ** 32,
      circuit: () => pureCircuits.serU32(1n << 32n),
      circuitError: "expected value of type Uint<0..4294967296>",
      refusal: RangeError,
    },
    {
      name: "Uint<32> -1",
      schema: "u32",
      value: -1,
      circuit: () => pureCircuits.serU32(-1n),
      circuitError: "expected value of type Uint<0..4294967296>",
      refusal: RangeError,
    },
    {
      name: "Uint<64> maximum + 1",
      schema: "u64",
      value: 1n << 64n,
      circuit: () => pureCircuits.serU64(1n << 64n),
      circuitError: "expected value of type Uint<0..18446744073709551616>",
      refusal: RangeError,
    },
    {
      name: "Uint<64> -1",
      schema: "u64",
      value: -1n,
      circuit: () => pureCircuits.serU64(-1n),
      circuitError: "expected value of type Uint<0..18446744073709551616>",
      refusal: RangeError,
    },
    {
      name: "Uint<128> maximum + 1",
      schema: "u128",
      value: 1n << 128n,
      circuit: () => pureCircuits.serU128(1n << 128n),
      circuitError: "expected value of type Uint<0..340282366920938463463374607431768211456>",
      refusal: RangeError,
    },
    {
      name: "Uint<128> -1",
      schema: "u128",
      value: -1n,
      circuit: () => pureCircuits.serU128(-1n),
      circuitError: "expected value of type Uint<0..340282366920938463463374607431768211456>",
      refusal: RangeError,
    },
    {
      name: "a struct member past Uint<128>",
      schema: RESULT,
      value: { ok: true, amount: 1n << 128n },
      circuit: () => pureCircuits.serResult({ ok: true, amount: 1n << 128n }),
      circuitError: "expected value of type struct Result",
      refusal: RangeError,
    },
    {
      name: "a Vector element past Uint<16>",
      schema: { array: { type: "u16", len: 3 } },
      value: [1, 65536, 2],
      circuit: () => pureCircuits.serVector([1n, 65536n, 2n]),
      circuitError: "expected value of type Vector<3, Uint<0..65536>>",
      refusal: RangeError,
    },
    {
      name: "a decimal string for Uint<64>",
      schema: "u64",
      value: "18446744073709551616",
      // @ts-expect-error -- the compiled circuit's own type check is what this row exercises.
      circuit: () => pureCircuits.serU64("18446744073709551616"),
      circuitError:
        "expected value of type Uint<0..18446744073709551616> but received '18446744073709551616'",
      refusal: TypeError,
    },
  ];
  it.each(unwritable)(
    "refuses to write $name, as the compiled serialize does",
    ({ schema, value, circuit, circuitError, refusal }) => {
      expect(circuit).toThrow(circuitError);
      expect(() => compactSerialize(schema, value)).toThrow(refusal);
    },
  );
  it("records the limits of the supported subset", () => {
    expect(compactSerialize({ option: "u64" }, null)).toHaveLength(3);
    expect(pureCircuits.serNone()).toHaveLength(11);
    expect(() => pureCircuits.deU12(compactSerialize("u16", 4096))).toThrow(
      "expected UnsignedInteger[<=4095]",
    );
    expect(compactDeserialize("u16", compactSerialize("u16", 4096))).toBe(4096);
    expect(compactSerialize({ array: { type: "u8", len: 0 } }, [])).toHaveLength(6);
    expect(pureCircuits.serEmpty()).toEqual(Uint8Array.of(0, 0, 90));
  });
});
