import { readFileSync } from "node:fs";

import { compactDeserialize, compactSerialize, type Schema } from "@sig-net/midnight-serde";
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
  }[] = [
    {
      name: "a major version byte other than 0",
      bytes: Uint8Array.of(1, 0, ...new Uint8Array(17)),
      decode: (bytes) => compactDeserialize(RESULT, bytes),
      circuit: (bytes) => pureCircuits.deResult(bytes),
      circuitError: "version mismatch, expected 0.0",
    },
    {
      name: "a minor version byte other than 0",
      bytes: Uint8Array.of(0, 1, ...new Uint8Array(17)),
      decode: (bytes) => compactDeserialize(RESULT, bytes),
      circuit: (bytes) => pureCircuits.deResult(bytes),
      circuitError: "version mismatch, expected 0.0",
    },
    {
      name: "the version bytes of a value with no fields",
      bytes: Uint8Array.of(0, 1),
      decode: (bytes) => compactDeserialize({ struct: {} }, bytes),
      circuit: (bytes) => pureCircuits.deNoFields(bytes),
      circuitError: "version mismatch, expected 0.0",
    },
    {
      name: "a Boolean byte other than 0 or 1",
      bytes: Uint8Array.of(0, 0, 2),
      decode: (bytes) => compactDeserialize("bool", bytes),
      circuit: (bytes) => pureCircuits.deBool(bytes),
      circuitError: "expected Boolean",
    },
    {
      name: "a Boolean byte other than 0 or 1 ahead of a u128",
      bytes: Uint8Array.of(0, 0, 2, ...new Uint8Array(16)),
      decode: (bytes) => compactDeserialize(RESULT, bytes),
      circuit: (bytes) => pureCircuits.deResult(bytes),
      circuitError: "expected Boolean",
    },
    {
      name: "an enum ordinal past the last variant",
      bytes: Uint8Array.of(0, 0, 3),
      decode: (bytes) => compactDeserialize(STATUS, bytes),
      circuit: (bytes) => pureCircuits.deStatus(bytes),
      circuitError: "expected Enum[<=2]",
    },
  ];
  it.each(refusals)(
    "refuses $name, as the compiled deserialize does",
    ({ bytes, decode, circuit, circuitError }) => {
      expect(() => {
        circuit(bytes);
      }).toThrow(circuitError);
      expect(() => {
        decode(bytes);
      }).toThrow();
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
