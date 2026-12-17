import { type Schema, serialize } from "borsh";
import { describe, expect, it } from "vitest";

import { compactDeserialize, compactSerialize, type CompactValue } from "../src/index.ts";

const RESULT: Schema = { struct: { ok: "bool", amount: "u128" } };
const STATUS: Schema = {
  enum: [
    { struct: { Pending: { struct: {} } } },
    { struct: { Ready: { struct: {} } } },
    { struct: { Done: { struct: {} } } },
  ],
};

describe("Compact serialisation", () => {
  const cases: { name: string; schema: Schema; value: CompactValue }[] = [
    { name: "struct", schema: RESULT, value: { ok: true, amount: 4242n } },
    { name: "fixed array", schema: { array: { type: "u16", len: 3 } }, value: [1, 256, 65535] },
    { name: "enum", schema: STATUS, value: { Ready: {} } },
    { name: "no fields", schema: { struct: {} }, value: {} },
  ];
  it.each(cases)(
    "writes the version bytes then the value and reads it back: $name",
    ({ schema, value }) => {
      const bytes = compactSerialize(schema, value);
      expect(bytes.subarray(0, 2)).toEqual(Uint8Array.of(0, 0));
      expect(bytes.subarray(2)).toEqual(serialize(schema, value));
      expect(compactDeserialize(schema, bytes)).toEqual(value);
    },
  );
  it("writes a value with no fields as the two version bytes alone", () => {
    expect(compactSerialize({ struct: {} }, {})).toEqual(Uint8Array.of(0, 0));
  });
  it("pads to a total length that counts the version bytes and reads the value prefix", () => {
    const value = { ok: true, amount: 4242n };
    const bytes = compactSerialize(RESULT, value, 128);
    expect(bytes).toHaveLength(128);
    expect(bytes.subarray(0, 19)).toEqual(compactSerialize(RESULT, value));
    expect(bytes.subarray(19)).toEqual(new Uint8Array(109));
    expect(compactDeserialize(RESULT, bytes)).toEqual(value);
    expect(compactSerialize(RESULT, value, 19)).toHaveLength(19);
    expect(() => compactSerialize(RESULT, value, 18)).toThrow(RangeError);
  });
  it.each([-1, 0, 1, 1.5, Number.NaN])("rejects invalid output length %s", (length) => {
    expect(() => compactSerialize("u16", 7, length)).toThrow(RangeError);
  });
  it.each([
    ["major", Uint8Array.of(1, 0, 7)],
    ["minor", Uint8Array.of(0, 1, 7)],
    ["missing", Uint8Array.of(0)],
  ])("refuses a %s version byte other than 0", (_name, bytes) => {
    expect(() => compactDeserialize("u8", bytes)).toThrow("version mismatch, expected 0.0");
  });
  it("refuses a Boolean byte other than 0 or 1, alone and ahead of other fields", () => {
    expect(() => compactDeserialize("bool", Uint8Array.of(0, 0, 2))).toThrow(
      "not the canonical encoding",
    );
    expect(() =>
      compactDeserialize(
        { struct: { success: "bool", amount: { array: { type: "u8", len: 4 } } } },
        Uint8Array.of(0, 0, 2, 7, 7, 7, 7),
      ),
    ).toThrow("not the canonical encoding");
  });
  it("refuses an enum ordinal past the last variant", () => {
    expect(() => compactDeserialize(STATUS, Uint8Array.of(0, 0, 3))).toThrow();
  });
  it("refuses bytes shorter than the value", () => {
    expect(() => compactDeserialize("u64", Uint8Array.of(0, 0, 1))).toThrow();
  });
  it("ignores the bytes after the value", () => {
    expect(compactDeserialize("u8", Uint8Array.of(0, 0, 7, 255))).toBe(7);
  });
});
