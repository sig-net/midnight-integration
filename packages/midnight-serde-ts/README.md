# @sig-net/midnight-serde

Midnight Compact serialisation in TypeScript, for the type subset below. The bytes are what compactc 0.38's standard-library `serialize<T, N>` writes and `deserialize<T, N>` reads.

## The format

`serialize<T, N>(value)` writes `N` bytes: two version bytes (major, then minor, both 0 for every type of the subset), then the value, then zeros up to `N`. `deserialize<T, N>(bytes)` refuses any version other than 0.0, reads the value after the version bytes and ignores everything after it. A value with no fields, such as the empty tuple `[]`, is the two version bytes alone.

## Use

```ts
import { compactSerialize, compactDeserialize, type Schema } from "@sig-net/midnight-serde";

const RESULT = { struct: { ok: "bool", amount: "u128" } } satisfies Schema;
const bytes = compactSerialize(RESULT, { ok: true, amount: 4242n }, 128);
const value = compactDeserialize(RESULT, bytes);
```

`compactSerialize(schema, value, length?)` returns the version bytes followed by the value. `length` is the whole output, the `N` of `serialize<T, N>`, version bytes included: the bytes are padded with zeros up to it, and a `length` smaller than the serialised size throws. It throws a `RangeError` for an integer outside its schema type at any depth, such as `256` for a `"u8"` or `-1n` for a `"u64"`, as the compiled `serialize` refuses a value outside its `Uint` type. It throws a `TypeError` for an integer at any depth that is neither a number nor a bigint, such as the string `"5"`, `true`, `null` or an object with `valueOf`, as the compiled `serialize` refuses a value of the wrong type: borsh-js would otherwise coerce it to a wide integer without an error. It also throws a `TypeError` for an `ArrayBuffer` standing for an array whose elements are not `"u8"`, since borsh-js writes its raw bytes, and for an array that is neither array-like nor an `ArrayBuffer`. Both functions throw a `TypeError` whose message begins `Schema is invalid` for a schema borsh-js does not accept, at any depth, whatever the value or bytes. `compactDeserialize(schema, bytes)` returns the value and throws a `CompactDecodingError` on every input the compiled `deserialize` refuses for a type of the subset: a version other than 0.0, a Boolean byte other than 0 or 1, an enum ordinal past the last variant, and bytes shorter than the value. It ignores the bytes after the value and does not check that they are zero, as the compiled `deserialize` does not. The returned value is typed `CompactValue`, the union of every representation a schema can describe, not a type inferred from the schema.

A schema describes the value in the JSON form of [borsh-js](https://github.com/near/borsh-js) 2.0.0, which encodes the value after the version bytes. Use JavaScript numbers for `u8`, `u16` and `u32`, and bigints for `u64` and `u128`. Fixed arrays use `{ array: { type: "u8", len: 32 } }`.

## The supported subset

| Compact type | Schema | Value |
| --- | --- | --- |
| `Boolean` | `"bool"` | `true` or `false` |
| `Uint<8>`, `Uint<16>`, `Uint<32>`, `Uint<64>`, `Uint<128>` | `"u8"`, `"u16"`, `"u32"`, `"u64"`, `"u128"` | Any value of the width |
| `Bytes<n>`, n at least 1 | `{ array: { type: "u8", len: n } }` | n numbers |
| `Vector<n, T>`, n at least 1, `T` in the subset | `{ array: { type: <T's schema>, len: n } }` | n values |
| Struct or tuple whose members are all in the subset, including one with no members | `{ struct: { ... } }` with the members in declaration order | An object with one key per member |
| Enum with 2 to 256 variants | `{ enum: [{ struct: { <Variant>: { struct: {} } } }, ...] }` in declaration order | `{ <Variant>: {} }` |
| `Maybe<T>`, `T` in the subset | `{ struct: { is_some: "bool", value: <T's schema> } }` | Both members, `value` included when absent |
| `Either<A, B>`, `A` and `B` in the subset | `{ struct: { is_left: "bool", left: <A's schema>, right: <B's schema> } }` | All three members |

Every row is checked against compactc 0.38's own output by the [conformance package](../midnight-serde-conformance/README.md).

## Outside the subset

The package accepts every borsh-js schema, and only the subset above produces Compact's bytes. Outside it:

- `Uint<n>` of any other width or bound, such as `Uint<12>` or `Uint<0..1000>` (which holds 0 to 999), and `Field`: the compiled `deserialize` refuses a value past the type's bound, which a schema of the wider integer cannot express, and `Uint<24>`, `Uint<40>` and `Field` have no matching schema integer.
- `Uint<0..1>`, a singleton enum, `Bytes<0>` and `Vector<0, T>` occupy no bytes in Compact. borsh-js writes a four-byte length for an array of `len: 0`.
- `Option`, payload enums, dynamic arrays, strings, signed integers, floats, maps and sets have no Compact counterpart. An absent `{ option: "u64" }` is one byte after the version bytes, while Compact's `Maybe<Uint<64>>` is nine.

For the EVM response path, `@sig-net/midnight` derives the schema from the request's ABI output schema (`bool` to `bool`, `uint256` to a 32-byte fixed array holding the value little-endian, `address` to a 20-byte fixed array, `bytesN` to an N-byte fixed array) and calls this package with it.

## References

- [borsh-js](https://github.com/near/borsh-js), the encoder of the value
