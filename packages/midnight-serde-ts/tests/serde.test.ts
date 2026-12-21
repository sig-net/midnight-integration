import { type Schema, serialize } from "borsh";
import { describe, expect, it } from "vitest";

import {
  CompactDecodingError,
  compactDeserialize,
  compactSerialize,
  type CompactValue,
} from "../src/index.ts";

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
    expect(() => compactSerialize(RESULT, value, 18)).toThrow(
      new RangeError("Output length must be an integer at least the version bytes plus the value"),
    );
  });
  const outOfRange: { name: string; schema: Schema; value: CompactValue; error: string }[] = [
    { name: "u8 maximum + 1", schema: "u8", value: 256, error: "256 is outside u8" },
    { name: "u8 -1", schema: "u8", value: -1, error: "-1 is outside u8" },
    { name: "u16 maximum + 1", schema: "u16", value: 65536, error: "65536 is outside u16" },
    { name: "u16 -1", schema: "u16", value: -1, error: "-1 is outside u16" },
    { name: "u32 maximum + 1", schema: "u32", value: 2 ** 32, error: "4294967296 is outside u32" },
    { name: "u32 -1", schema: "u32", value: -1, error: "-1 is outside u32" },
    {
      name: "u64 maximum + 1",
      schema: "u64",
      value: 1n << 64n,
      error: "18446744073709551616 is outside u64",
    },
    { name: "u64 -1", schema: "u64", value: -1n, error: "-1 is outside u64" },
    {
      name: "u128 maximum + 1",
      schema: "u128",
      value: 1n << 128n,
      error: "340282366920938463463374607431768211456 is outside u128",
    },
    { name: "u128 -1", schema: "u128", value: -1n, error: "-1 is outside u128" },
    { name: "i8 maximum + 1", schema: "i8", value: 128, error: "128 is outside i8" },
    { name: "i8 minimum - 1", schema: "i8", value: -129, error: "-129 is outside i8" },
    { name: "i16 maximum + 1", schema: "i16", value: 2 ** 15, error: "32768 is outside i16" },
    {
      name: "i16 minimum - 1",
      schema: "i16",
      value: -(2 ** 15) - 1,
      error: "-32769 is outside i16",
    },
    { name: "i32 maximum + 1", schema: "i32", value: 2 ** 31, error: "2147483648 is outside i32" },
    {
      name: "i32 minimum - 1",
      schema: "i32",
      value: -(2 ** 31) - 1,
      error: "-2147483649 is outside i32",
    },
    {
      name: "i64 maximum + 1",
      schema: "i64",
      value: 1n << 63n,
      error: "9223372036854775808 is outside i64",
    },
    {
      name: "i64 minimum - 1",
      schema: "i64",
      value: -(1n << 63n) - 1n,
      error: "-9223372036854775809 is outside i64",
    },
    {
      name: "i128 maximum + 1",
      schema: "i128",
      value: 1n << 127n,
      error: "170141183460469231731687303715884105728 is outside i128",
    },
    {
      name: "i128 minimum - 1",
      schema: "i128",
      value: -(1n << 127n) - 1n,
      error: "-170141183460469231731687303715884105729 is outside i128",
    },
    { name: "a fraction", schema: "u8", value: 1.5, error: "1.5 is not an integer of type u8" },
    { name: "NaN", schema: "u64", value: Number.NaN, error: "NaN is not an integer of type u64" },
    {
      name: "Infinity",
      schema: "u128",
      value: Number.POSITIVE_INFINITY,
      error: "Infinity is not an integer of type u128",
    },
    {
      name: "an element of a u8 array",
      schema: { array: { type: "u8", len: 4 } },
      value: [1, 2, 256, 4],
      error: "256 is outside u8",
    },
    {
      name: "a struct member",
      schema: RESULT,
      value: { ok: true, amount: 1n << 128n },
      error: "is outside u128",
    },
    {
      name: "a struct inside an array",
      schema: { array: { type: { struct: { flag: "bool", amount: "u32" } }, len: 2 } },
      value: [
        { flag: true, amount: 1 },
        { flag: false, amount: -1 },
      ],
      error: "-1 is outside u32",
    },
    {
      name: "an enum variant's payload",
      schema: { enum: [{ struct: { Empty: { struct: {} } } }, { struct: { Count: "u16" } }] },
      value: { Count: 65536 },
      error: "65536 is outside u16",
    },
    { name: "an option's value", schema: { option: "u8" }, value: 256, error: "256 is outside u8" },
    {
      name: "a set element",
      schema: { set: "u8" },
      value: new Set([1, 256]),
      error: "256 is outside u8",
    },
    {
      name: "a map value",
      schema: { map: { key: "string", value: "u8" } },
      value: new Map([["a", 256]]),
      error: "256 is outside u8",
    },
  ];
  it.each([
    { bound: "maximum", schema: "u8", value: 255, bytes: Uint8Array.of(0, 0, 255) },
    { bound: "maximum", schema: "u16", value: 65535, bytes: Uint8Array.of(0, 0, 255, 255) },
    {
      bound: "maximum",
      schema: "u32",
      value: 2 ** 32 - 1,
      bytes: Uint8Array.of(0, 0, 255, 255, 255, 255),
    },
    {
      bound: "maximum",
      schema: "u64",
      value: (1n << 64n) - 1n,
      bytes: Uint8Array.of(0, 0, ...new Array<number>(8).fill(255)),
    },
    {
      bound: "maximum",
      schema: "u128",
      value: (1n << 128n) - 1n,
      bytes: Uint8Array.of(0, 0, ...new Array<number>(16).fill(255)),
    },
    { bound: "minimum", schema: "i8", value: -128, bytes: Uint8Array.of(0, 0, 128) },
    { bound: "maximum", schema: "i8", value: 127, bytes: Uint8Array.of(0, 0, 127) },
    { bound: "minimum", schema: "i16", value: -(2 ** 15), bytes: Uint8Array.of(0, 0, 0, 128) },
    { bound: "maximum", schema: "i16", value: 2 ** 15 - 1, bytes: Uint8Array.of(0, 0, 255, 127) },
    {
      bound: "minimum",
      schema: "i32",
      value: -(2 ** 31),
      bytes: Uint8Array.of(0, 0, 0, 0, 0, 128),
    },
    {
      bound: "maximum",
      schema: "i32",
      value: 2 ** 31 - 1,
      bytes: Uint8Array.of(0, 0, 255, 255, 255, 127),
    },
    {
      bound: "minimum",
      schema: "i64",
      value: -(1n << 63n),
      bytes: Uint8Array.of(0, 0, ...new Array<number>(7).fill(0), 128),
    },
    {
      bound: "maximum",
      schema: "i64",
      value: (1n << 63n) - 1n,
      bytes: Uint8Array.of(0, 0, ...new Array<number>(7).fill(255), 127),
    },
    {
      bound: "minimum",
      schema: "i128",
      value: -(1n << 127n),
      bytes: Uint8Array.of(0, 0, ...new Array<number>(15).fill(0), 128),
    },
    {
      bound: "maximum",
      schema: "i128",
      value: (1n << 127n) - 1n,
      bytes: Uint8Array.of(0, 0, ...new Array<number>(15).fill(255), 127),
    },
  ])("writes the $bound of $schema", ({ schema, value, bytes }) => {
    expect(compactSerialize(schema, value)).toEqual(bytes);
  });
  it.each(outOfRange)("refuses an integer outside its type: $name", ({ schema, value, error }) => {
    expect(() => compactSerialize(schema, value)).toThrow(RangeError);
    expect(() => compactSerialize(schema, value)).toThrow(error);
  });
  const notAnInteger: { name: string; schema: Schema; value: CompactValue; error: string }[] = [
    {
      name: "a decimal string past u64",
      schema: "u64",
      value: "18446744073709551616",
      error: 'u64 takes a number or bigint, received "18446744073709551616"',
    },
    {
      name: "a negative decimal string",
      schema: "u64",
      value: "-1",
      error: 'u64 takes a number or bigint, received "-1"',
    },
    {
      name: "a decimal string for u8",
      schema: "u8",
      value: "5",
      error: 'u8 takes a number or bigint, received "5"',
    },
    {
      name: "a Boolean",
      schema: "u128",
      value: true,
      error: "u128 takes a number or bigint, received boolean",
    },
    {
      name: "null",
      schema: "i64",
      value: null,
      error: "i64 takes a number or bigint, received null",
    },
    {
      name: "an object with valueOf",
      schema: "u64",
      value: { valueOf: () => 5 },
      error: "u64 takes a number or bigint, received object",
    },
    {
      name: "a BN-like object",
      schema: "u128",
      value: { toString: () => "5" },
      error: "u128 takes a number or bigint, received object",
    },
    {
      name: "an array",
      schema: "u64",
      value: [],
      error: "u64 takes a number or bigint, received object",
    },
    {
      name: "a missing struct member",
      schema: { struct: { amount: "u64" } },
      value: {},
      error: "u64 takes a number or bigint, received undefined",
    },
    {
      name: "a string inside a struct inside an array",
      schema: { array: { type: { struct: { flag: "bool", amount: "u64" } }, len: 2 } },
      value: [
        { flag: true, amount: 1n },
        { flag: false, amount: "5" },
      ],
      error: 'u64 takes a number or bigint, received "5"',
    },
    {
      name: "a string in an array-like object",
      schema: { array: { type: "u64", len: 1 } },
      value: { 0: "5", length: 1 },
      error: 'u64 takes a number or bigint, received "5"',
    },
    {
      name: "an ArrayBuffer for an array of u64",
      schema: { array: { type: "u64", len: 1 } },
      value: new ArrayBuffer(1),
      error:
        'An ArrayBuffer serialises as raw bytes, so it stands only for an array of u8, not of "u64"',
    },
  ];
  it.each(notAnInteger)(
    "refuses an integer that is not a number or bigint: $name",
    ({ schema, value, error }) => {
      expect(() => compactSerialize(schema, value)).toThrow(TypeError);
      expect(() => compactSerialize(schema, value)).toThrow(error);
    },
  );
  it("writes an ArrayBuffer for an array of u8 as its bytes", () => {
    expect(compactSerialize({ array: { type: "u8", len: 2 } }, Uint8Array.of(7, 9).buffer)).toEqual(
      Uint8Array.of(0, 0, 7, 9),
    );
  });
  it("refuses an array that is neither array-like nor an ArrayBuffer", () => {
    expect(() => compactSerialize({ array: { type: "u8", len: 1 } }, { 0: 1 })).toThrow(
      new TypeError("An array takes an array-like value or an ArrayBuffer, received object"),
    );
  });
  const structMemberReads = { count: 0 };
  const arrayGetterReads = { count: 0 };
  const arrayProxyReads = { count: 0 };
  const inRangeOnFirstReadOnly: {
    name: string;
    schema: Schema;
    value: CompactValue;
    reads: { count: number };
    bytes: Uint8Array;
  }[] = [
    {
      name: "a struct member accessor",
      schema: { struct: { amount: "u64" } },
      value: {
        get amount() {
          structMemberReads.count += 1;
          return structMemberReads.count === 1 ? 5n : 2n ** 64n;
        },
      },
      reads: structMemberReads,
      bytes: Uint8Array.of(0, 0, 5, 0, 0, 0, 0, 0, 0, 0),
    },
    {
      name: "an array element getter",
      schema: { array: { type: "u64", len: 1 } },
      value: Object.defineProperty([], 0, {
        get: () => {
          arrayGetterReads.count += 1;
          return arrayGetterReads.count === 1 ? 5n : 2n ** 64n;
        },
      }),
      reads: arrayGetterReads,
      bytes: Uint8Array.of(0, 0, 5, 0, 0, 0, 0, 0, 0, 0),
    },
    {
      name: "an array element behind a Proxy",
      schema: { array: { type: "u8", len: 2 } },
      value: new Proxy([7, 0], {
        get: (target, key, receiver) => {
          if (key !== "1") {
            return Reflect.get(target, key, receiver) as CompactValue;
          }
          arrayProxyReads.count += 1;
          return arrayProxyReads.count === 1 ? 9 : 256;
        },
      }),
      reads: arrayProxyReads,
      bytes: Uint8Array.of(0, 0, 7, 9),
    },
  ];
  it.each(inRangeOnFirstReadOnly)(
    "reads $name once and writes what that read returned",
    ({ schema, value, reads, bytes }) => {
      expect(compactSerialize(schema, value)).toEqual(bytes);
      expect(reads.count).toBe(1);
    },
  );
  const invalidSchemas: { name: string; schema: Schema; error: string }[] = [
    {
      name: "an unknown type name",
      schema: "nope",
      error: 'Schema is invalid: Invalid schema: "nope"',
    },
    {
      name: "an unknown type nested in an array in a struct",
      schema: { struct: { amounts: { array: { type: "u65", len: 2 } } } },
      error: 'Schema is invalid: Invalid schema: "u65"',
    },
  ];
  it.each(invalidSchemas)("refuses to write with $name as the schema", ({ schema, error }) => {
    expect(() => compactSerialize(schema, 0)).toThrow(TypeError);
    expect(() => compactSerialize(schema, 0)).toThrow(error);
  });
  it.each(invalidSchemas)("refuses to read with $name as the schema", ({ schema, error }) => {
    expect(() => compactDeserialize(schema, Uint8Array.of(0, 0, 1))).toThrow(TypeError);
    expect(() => compactDeserialize(schema, Uint8Array.of(0, 0, 1))).toThrow(error);
  });
  it.each([-1, 0, 1, 1.5, Number.NaN])("rejects invalid output length %s", (length) => {
    expect(() => compactSerialize("u16", 7, length)).toThrow(RangeError);
  });
  it.each([
    ["major", Uint8Array.of(1, 0, 7)],
    ["minor", Uint8Array.of(0, 1, 7)],
    ["missing", Uint8Array.of(0)],
  ])("refuses a %s version byte other than 0", (_name, bytes) => {
    expect(() => compactDeserialize("u8", bytes)).toThrow(CompactDecodingError);
    expect(() => compactDeserialize("u8", bytes)).toThrow(
      "Serialisation version mismatch, expected 0.0",
    );
  });
  const undecodable: { name: string; schema: Schema; bytes: Uint8Array; error: string }[] = [
    {
      name: "a Boolean byte other than 0 or 1",
      schema: "bool",
      bytes: Uint8Array.of(0, 0, 2),
      error: "Bytes are not the canonical encoding of the value they decode to",
    },
    {
      name: "a Boolean byte other than 0 or 1 ahead of other fields",
      schema: { struct: { success: "bool", amount: { array: { type: "u8", len: 4 } } } },
      bytes: Uint8Array.of(0, 0, 2, 7, 7, 7, 7),
      error: "Bytes are not the canonical encoding of the value they decode to",
    },
    {
      name: "an enum ordinal one past the last variant",
      schema: STATUS,
      bytes: Uint8Array.of(0, 0, 3),
      error: "Bytes do not decode as a value of the schema's type",
    },
    {
      name: "an enum ordinal two past the last variant",
      schema: STATUS,
      bytes: Uint8Array.of(0, 0, 4),
      error: "Bytes do not decode as a value of the schema's type",
    },
    {
      name: "an enum ordinal past the last variant inside a struct",
      schema: { struct: { ok: "bool", status: STATUS } },
      bytes: Uint8Array.of(0, 0, 1, 3),
      error: "Bytes do not decode as a value of the schema's type",
    },
    {
      name: "bytes shorter than the value",
      schema: "u64",
      bytes: Uint8Array.of(0, 0, 1),
      error: "Bytes do not decode as a value of the schema's type",
    },
  ];
  it.each(undecodable)("refuses $name", ({ schema, bytes, error }) => {
    expect(() => compactDeserialize(schema, bytes)).toThrow(CompactDecodingError);
    expect(() => compactDeserialize(schema, bytes)).toThrow(error);
  });
  it("ignores the bytes after the value", () => {
    expect(compactDeserialize("u8", Uint8Array.of(0, 0, 7, 255))).toBe(7);
  });
});
