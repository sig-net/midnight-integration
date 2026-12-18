# Compact serialisation conformance evidence

This private package checks `@sig-net/midnight-serde` and the `signet-midnight-serde` crate against compactc 0.38's own `serialize<T, N>` and `deserialize<T, N>`. The TypeScript tests execute the compiler-generated fixture JavaScript with the Compact runtime. The Rust tests read the committed corpus without Node or a compiler.

`serde-fixtures.compact` supplies a fixture for every type of the supported subset: the unsigned integers, `Bytes<n>`, `Vector<n, T>`, a struct, an enum, `Maybe`, `Either`, a value with no fields, and a struct written to and read from bytes longer than its size. Two fixtures combine them: `composed` nests a struct in a struct, a `Vector` of structs, a `Maybe` over `Bytes`, an `Either` over a struct, a tuple and a bare Boolean, and `enum256` writes the last variant of an enum of 256. `src/cases.ts` pairs each fixture's compiled bytes with a schema and value, and `corpus/compact-corpus.json` records them for the Rust replay. Every recorded value starts with the two version bytes 0.0. The unit suite checks that the committed corpus matches the compiled fixtures, and that the TypeScript decoder refuses each input the compiled `deserialize` refuses: a version other than 0.0, a Boolean byte other than 0 or 1 and an enum ordinal past the last variant. It checks that both read a struct followed by non-zero bytes, and that the TypeScript encoder refuses each unsigned integer the compiled `serialize` refuses: one past the maximum and -1 at every width, alone, in a struct and in a `Vector`. It also records the limits of the subset: a bounded `Uint`, an `option` schema and an empty array. A separate deterministic sweep checks 1000 `{bool, u128}` struct values in both circuit directions.

No test claims complete Compact coverage or proof-system verification.

From the repository root:

```sh
yarn workspace @midnight-integration/midnight-serde-conformance compile
yarn workspace @midnight-integration/midnight-serde-conformance generate
```

`generate` writes the corpus and formats it with the repository's Prettier, so it reproduces the committed file byte for byte. Generation is a deliberate fixture update. Review and retain the updated corpus with the source change. The pinned compiler identity protects fixture provenance. The ordinary unit suite checks fixture compatibility and corpus drift. The Rust job replays the corpus once. The separate 1,000-value response sweep runs only when one of the three serde package folders changes in CI and uses the fixtures already compiled by the unit job.

For a local sweep after compilation:

```sh
yarn workspace @midnight-integration/midnight-serde-conformance test:sweep
```

The verified compiler builds cover macOS and Linux on x64 and arm64. Keep `COMPACTC_VERSION`, `RUNTIME_VERSION` and every `COMPILER_BUILDS` hash in `src/toolchain.ts` aligned with the repository's compiler and runtime pins. Each hash is SHA-256 of `compactc.bin` extracted from that platform's official release archive, not the archive checksum. The selected default compiler must match that verified build.
