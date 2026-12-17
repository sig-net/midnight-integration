# signet-midnight-serde

Midnight Compact serialisation in Rust, for the type subset below. The bytes are what compactc 0.38's standard-library `serialize<T, N>` writes and `deserialize<T, N>` reads.

## The format

`serialize<T, N>(value)` writes `N` bytes: two version bytes (major, then minor, both 0 for every type of the subset), then the value, then zeros up to `N`. `deserialize<T, N>(bytes)` refuses any version other than 0.0, reads the value after the version bytes and ignores everything after it. A value with no fields, such as the empty tuple `[]`, is the two version bytes alone.

## Use

```rust
use signet_midnight_serde::{BorshDeserialize, BorshSerialize, deserialize, serialize};

#[derive(Debug, PartialEq, BorshSerialize, BorshDeserialize)]
#[borsh(crate = "signet_midnight_serde::borsh")]
struct ResultValue {
    ok: bool,
    amount: u128,
}

let result = ResultValue { ok: true, amount: 4242 };
let bytes = serialize(&result, Some(128)).unwrap();
let decoded: ResultValue = deserialize(&bytes).unwrap();
assert_eq!(decoded, result);
```

`serialize(&value, length)` returns the version bytes followed by the value. `length` is the whole output, the `N` of `serialize<T, N>`, version bytes included: the bytes are padded with zeros up to it, and a `length` smaller than the serialised size returns an error. `deserialize::<T>(&bytes)` returns the value and an error on every input the compiled `deserialize` refuses for a type of the subset: a version other than 0.0, a Boolean byte other than 0 or 1, an enum ordinal past the last variant, and bytes shorter than the value. It leaves the bytes after the value unread and does not check that they are zero, as the compiled `deserialize` does not.

Values are native Rust types. The crate re-exports the `borsh` 1.8.1 crate and its derives, which encode the value after the version bytes.

## The supported subset

| Compact type | Rust type |
| --- | --- |
| `Boolean` | `bool` |
| `Uint<8>`, `Uint<16>`, `Uint<32>`, `Uint<64>`, `Uint<128>` | `u8`, `u16`, `u32`, `u64`, `u128` |
| `Bytes<n>`, n at least 1 | `[u8; n]` |
| `Vector<n, T>`, n at least 1, `T` in the subset | `[T; n]` |
| Struct or tuple whose members are all in the subset, including one with no members | A derived struct with the members in declaration order, or `()` |
| Enum with 2 to 256 variants | A derived enum of unit variants in declaration order |
| `Maybe<T>`, `T` in the subset | A derived struct `{ is_some: bool, value: T }`, `value` included when absent |
| `Either<A, B>`, `A` and `B` in the subset | A derived struct `{ is_left: bool, left: A, right: B }` |

Every row is checked against compactc 0.38's own output: the crate's tests replay the corpus the [conformance package](../midnight-serde-conformance/README.md) records from the compiler.

## Outside the subset

The crate accepts every type with the derives, and only the subset above produces Compact's bytes. Outside it:

- `Uint<n>` of any other width or bound, such as `Uint<12>` or `Uint<0..1000>` (which holds 0 to 999), and `Field`: the compiled `deserialize` refuses a value past the type's bound, which a wider Rust integer cannot express, and `Uint<24>`, `Uint<40>` and `Field` have no matching Rust integer.
- `Uint<0..1>`, a singleton enum, `Bytes<0>` and `Vector<0, T>` occupy no bytes in Compact.
- `Option`, payload enums, `Vec`, `String`, signed integers, floats, maps and sets have no Compact counterpart. An absent `Option<u64>` is one byte after the version bytes, while Compact's `Maybe<Uint<64>>` is nine.

Convert a wider external integer with a checked conversion such as `u128::try_from` before building a value: a narrowing `as` cast discards high bits before this crate sees them.
