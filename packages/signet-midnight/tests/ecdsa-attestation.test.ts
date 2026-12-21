// ECDSA attestation helpers, the output hash's TS twin, and the compiled
// verify circuits. The output hash TS twin (`calculateAttestedOutputHash`) is
// pinned byte-for-byte against the fixed-width oracle circuits
// circuits.compact exports, and the signing helper is checked against the
// COMPILED verification circuits (`pureCircuits.verifyRespondBidirectionalEvent34`
// with the output, `pureCircuits.verifyRespondBidirectionalAttestationV1`
// without it), the same checks client contracts run in-circuit at claim
// time, so the off-chain signer and the on-chain verifier are pinned against
// each other in-process. The off-chain sifting checks
// (`verifyRespondBidirectionalEvent`, `verifyRespondBidirectionalAttestation`)
// run the same tables and must agree with the circuits on every row: a post
// they accept is a post that proves.

import { encodeBase58, SigningKey } from "ethers";
import { describe, expect, it } from "vitest";

// Package-internal (deliberately absent from both entry points), tested via
// its defining module.
import { mpcSignatureToEcdsaSignature } from "../src/ecdsa-attestation.ts";
import {
  bigintToBytes32BE,
  bytesToBigintBE,
  calculateAttestedOutputHash,
  formatSecp256k1PublicKey,
  type MpcSignature,
  normaliseSecp256k1PublicKey,
  OutputKind,
  parseSecp256k1PublicKey,
  pureCircuits as signetCircuits,
  type RespondBidirectionalEvent,
  respondBidirectionalEventToCircuitInput,
  SECP256K1_ORDER,
  verifyAttestedOutput,
  verifyRespondBidirectionalAttestation,
  verifyRespondBidirectionalEvent,
} from "../src/index.ts";
import {
  attestRespondBidirectional,
  calculateSignetAttestationDigest,
  type EcdsaSignature,
  ecdsaSignatureToMpcSignature,
  secp256k1PublicKeyOf,
  signAttestationDigest,
} from "../src/testing.ts";

const bytes = (length: number, fill: number) => new Uint8Array(length).fill(fill);

// Fixed keypairs so every run (and the RFC 6979 deterministic signature) is
// byte-for-byte reproducible. MPC_SECRET plays the MPC's response key (the
// client contract's attestation key, derived from its address). The other is
// an imposter.
const MPC_SECRET = Uint8Array.from(
  Buffer.from("a3b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1", "hex"),
);
const MPC_PUBLIC = secp256k1PublicKeyOf(MPC_SECRET);
const IMPOSTER_SECRET = Uint8Array.from(
  Buffer.from("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", "hex"),
);
const IMPOSTER_PUBLIC = secp256k1PublicKeyOf(IMPOSTER_SECRET);

const REQUEST_ID = bytes(32, 0x2f);
const BLOCK_HEIGHT = 21_000_000n;

// A serialised Bytes<32> output (the two version bytes, then one ABI word's
// worth) for the verify tests. The verify circuit never inspects the content.
const OUTPUT_34 = Uint8Array.from([0, 0, ...Array.from({ length: 32 }, (_, i) => i + 1)]);

/**
 * Sign a REAL respond-bidirectional response for (requestId, BLOCK_HEIGHT,
 * outputKind, OUTPUT_34) with `secretKey`, exactly like the MPC. The
 * signature lands in stored form (full R point), the ledger shape.
 */
const respond = (
  secretKey: Uint8Array,
  requestId: Uint8Array,
  outputKind: OutputKind,
): RespondBidirectionalEvent =>
  attestRespondBidirectional(
    { requestId, blockHeight: BLOCK_HEIGHT, outputKind, serializedOutput: OUTPUT_34 },
    secretKey,
  );

const OUTPUT_KINDS = [OutputKind.executed, OutputKind.failed, OutputKind.unviable];

describe("calculateAttestedOutputHash (TS twin) x fixed-width oracle circuits", () => {
  // The BINDING tests: the TS twin must agree byte-for-byte with the
  // compiled generic circuit at every width. Per width: a patterned output,
  // an all-zero output, and a trailing-zero output (pinning that both sides
  // align the preimage the same way).
  const oracles = [
    { width: 0, oracle: (out: Uint8Array) => signetCircuits.calculateAttestedOutputHash0(out) },
    { width: 2, oracle: (out: Uint8Array) => signetCircuits.calculateAttestedOutputHash2(out) },
    { width: 3, oracle: (out: Uint8Array) => signetCircuits.calculateAttestedOutputHash3(out) },
    { width: 4, oracle: (out: Uint8Array) => signetCircuits.calculateAttestedOutputHash4(out) },
    { width: 34, oracle: (out: Uint8Array) => signetCircuits.calculateAttestedOutputHash34(out) },
    { width: 102, oracle: (out: Uint8Array) => signetCircuits.calculateAttestedOutputHash102(out) },
  ] as const;

  const outputsOf = (width: number): Uint8Array[] => [
    Uint8Array.from({ length: width }, (_, i) => (i * 37 + 5) % 256),
    new Uint8Array(width),
    (() => {
      const out = new Uint8Array(width);
      out[0] = 1;
      return out;
    })(),
  ];

  it.each(oracles)("matches the compiled Bytes<$width> oracle", ({ width, oracle }) => {
    for (const output of outputsOf(width)) {
      expect(calculateAttestedOutputHash(output)).toEqual(oracle(output));
    }
  });

  it("changes with the output's content", () => {
    expect(calculateAttestedOutputHash(Uint8Array.from([1]))).not.toEqual(
      calculateAttestedOutputHash(Uint8Array.from([2])),
    );
  });

  it("does not commit to the width: trailing zero bytes hash alike", () => {
    // Why the attestation commits to serializedOutputLength beside the hash.
    expect(signetCircuits.calculateAttestedOutputHash4(Uint8Array.from([0, 0, 1, 0]))).toEqual(
      signetCircuits.calculateAttestedOutputHash3(Uint8Array.from([0, 0, 1])),
    );
    expect(calculateAttestedOutputHash(Uint8Array.from([0, 0, 1, 0]))).toEqual(
      calculateAttestedOutputHash(Uint8Array.from([0, 0, 1])),
    );
  });

  it("leaves byte 31 zero: the field element occupies the low 31 bytes", () => {
    expect(calculateAttestedOutputHash(OUTPUT_34).at(31)).toBe(0);
  });
});

describe("verifyAttestedOutput (TS twin) x fixed-width verifyAttestedOutputV1 oracles", () => {
  // The same width-and-hash check the event verifier runs, taken over values
  // so a contract can check an output against the length and hash it stored.
  const TRUE = Uint8Array.from([0, 0, 1]);
  const TRUE_HASH = calculateAttestedOutputHash(TRUE);
  const cases = [
    { name: "the attested output", output: TRUE, length: 3n, hash: TRUE_HASH, expected: true },
    {
      name: "another output of the attested width",
      output: Uint8Array.from([0, 0, 0]),
      length: 3n,
      hash: TRUE_HASH,
      expected: false,
    },
    { name: "a wrong attested length", output: TRUE, length: 4n, hash: TRUE_HASH, expected: false },
    {
      name: "a wrong attested hash",
      output: TRUE,
      length: 3n,
      hash: calculateAttestedOutputHash(Uint8Array.from([0, 0, 0])),
      expected: false,
    },
    {
      // Same hash as TRUE: only the length check refuses it.
      name: "the attested output with a trailing zero byte",
      output: Uint8Array.from([0, 0, 1, 0]),
      length: 3n,
      hash: TRUE_HASH,
      expected: false,
    },
  ];

  const oracle = (output: Uint8Array, length: bigint, hash: Uint8Array): boolean =>
    output.length === 3
      ? signetCircuits.verifyAttestedOutput3(output, length, hash)
      : signetCircuits.verifyAttestedOutput4(output, length, hash);

  it.each(cases)("$name: $expected", ({ output, length, hash, expected }) => {
    expect(oracle(output, length, hash)).toBe(expected);
    expect(verifyAttestedOutput(output, length, hash)).toBe(expected);
  });
});

describe("calculateSignetAttestationDigest", () => {
  it("is the compiled digest over the output's width and hash", () => {
    for (const kind of OUTPUT_KINDS) {
      expect(calculateSignetAttestationDigest(REQUEST_ID, BLOCK_HEIGHT, kind, OUTPUT_34)).toEqual(
        signetCircuits.calculateSignetAttestationDigestV1(
          REQUEST_ID,
          BLOCK_HEIGHT,
          kind,
          34n,
          calculateAttestedOutputHash(OUTPUT_34),
        ),
      );
    }
  });

  it("commits to the request id, the block height, the output kind and the output", () => {
    const digest = calculateSignetAttestationDigest(
      REQUEST_ID,
      BLOCK_HEIGHT,
      OutputKind.executed,
      OUTPUT_34,
    );
    expect(digest).toHaveLength(32);
    expect(
      calculateSignetAttestationDigest(
        bytes(32, 0xab),
        BLOCK_HEIGHT,
        OutputKind.executed,
        OUTPUT_34,
      ),
    ).not.toEqual(digest);
    expect(
      calculateSignetAttestationDigest(
        REQUEST_ID,
        BLOCK_HEIGHT + 1n,
        OutputKind.executed,
        OUTPUT_34,
      ),
    ).not.toEqual(digest);
    expect(
      calculateSignetAttestationDigest(REQUEST_ID, BLOCK_HEIGHT, OutputKind.failed, OUTPUT_34),
    ).not.toEqual(digest);
    expect(
      calculateSignetAttestationDigest(
        REQUEST_ID,
        BLOCK_HEIGHT,
        OutputKind.executed,
        bytes(32, 0x77),
      ),
    ).not.toEqual(digest);
  });

  it("the output width is part of the digest", () => {
    const oneByte = calculateSignetAttestationDigest(
      REQUEST_ID,
      BLOCK_HEIGHT,
      OutputKind.executed,
      Uint8Array.from([1]),
    );
    const zeroPaddedTo31 = new Uint8Array(31);
    zeroPaddedTo31[0] = 1;
    expect(
      calculateSignetAttestationDigest(
        REQUEST_ID,
        BLOCK_HEIGHT,
        OutputKind.executed,
        Uint8Array.from([1, 0]),
      ),
    ).not.toEqual(oneByte);
    expect(
      calculateSignetAttestationDigest(
        REQUEST_ID,
        BLOCK_HEIGHT,
        OutputKind.executed,
        zeroPaddedTo31,
      ),
    ).not.toEqual(oneByte);
  });

  it("leaves byte 31 zero: the field element occupies the low 31 bytes", () => {
    const digest = calculateSignetAttestationDigest(
      REQUEST_ID,
      BLOCK_HEIGHT,
      OutputKind.executed,
      OUTPUT_34,
    );
    expect(digest.at(31)).toBe(0);
  });
});

describe("verifyRespondBidirectionalEvent34 (compiled circuit) x signAttestationDigest", () => {
  const valid = respond(MPC_SECRET, REQUEST_ID, OutputKind.executed);
  const validSig = mpcSignatureToEcdsaSignature(valid.signature);

  interface VerifyCase {
    name: string;
    event: RespondBidirectionalEvent;
    serializedOutput: Uint8Array;
    pk: typeof MPC_PUBLIC;
    expected: boolean;
  }

  const CASES: VerifyCase[] = [
    {
      name: "a genuine response verifies against the signing key",
      event: valid,
      serializedOutput: OUTPUT_34,
      pk: MPC_PUBLIC,
      expected: true,
    },
    {
      name: "the malleated twin (n - s) also verifies: stdlib does NOT enforce low-s",
      event: {
        ...valid,
        signature: ecdsaSignatureToMpcSignature({
          ...validSig,
          s: SECP256K1_ORDER - validSig.s,
        }),
      },
      serializedOutput: OUTPUT_34,
      pk: MPC_PUBLIC,
      expected: true,
    },
    {
      name: "fails against a different public key",
      event: valid,
      serializedOutput: OUTPUT_34,
      pk: IMPOSTER_PUBLIC,
      expected: false,
    },
    {
      name: "fails when the posted request id was tampered with",
      event: { ...valid, requestId: bytes(32, 0xab) },
      serializedOutput: OUTPUT_34,
      pk: MPC_PUBLIC,
      expected: false,
    },
    {
      name: "fails when the presented output differs from what was signed",
      event: valid,
      serializedOutput: (() => {
        const out = new Uint8Array(OUTPUT_34);
        out[7] = 0xff;
        return out;
      })(),
      pk: MPC_PUBLIC,
      expected: false,
    },
    {
      name: "fails when the posted block height was tampered with",
      event: { ...valid, blockHeight: BLOCK_HEIGHT + 1n },
      serializedOutput: OUTPUT_34,
      pk: MPC_PUBLIC,
      expected: false,
    },
    {
      name: "fails when the posted output kind was tampered with",
      event: { ...valid, outputKind: OutputKind.failed },
      serializedOutput: OUTPUT_34,
      pk: MPC_PUBLIC,
      expected: false,
    },
    {
      name: "fails when the posted output hash was replaced by the presented output's",
      event: {
        ...valid,
        outputHash: calculateAttestedOutputHash(bytes(34, 0x77)),
      },
      serializedOutput: bytes(34, 0x77),
      pk: MPC_PUBLIC,
      expected: false,
    },
    {
      name: "fails when the posted output length was tampered with",
      event: { ...valid, serializedOutputLength: 35n },
      serializedOutput: OUTPUT_34,
      pk: MPC_PUBLIC,
      expected: false,
    },
    {
      name: "fails when the stored signature scalar s was tampered with",
      event: {
        ...valid,
        signature: ecdsaSignatureToMpcSignature({
          ...validSig,
          s: validSig.s + 1n,
        }),
      },
      serializedOutput: OUTPUT_34,
      pk: MPC_PUBLIC,
      expected: false,
    },
    {
      name: "fails for an imposter's signature over the same content",
      event: respond(IMPOSTER_SECRET, REQUEST_ID, OutputKind.executed),
      serializedOutput: OUTPUT_34,
      pk: MPC_PUBLIC,
      expected: false,
    },
  ];

  it.each(CASES)("$name", ({ event, serializedOutput, pk, expected }) => {
    // The client's exact claim path: the record as read, flipped to the
    // circuit-input form at the circuit call.
    expect(
      signetCircuits.verifyRespondBidirectionalEvent34(
        serializedOutput,
        respondBidirectionalEventToCircuitInput(event),
        pk,
      ),
    ).toBe(expected);
  });

  it("a wire-order (unflipped) record does not verify in-circuit", () => {
    // Pins the circuit-input convention itself: the circuit reads the
    // signature scalars little-endian, so the big-endian wire record must be
    // passed through respondBidirectionalEventToCircuitInput first.
    expect(signetCircuits.verifyRespondBidirectionalEvent34(OUTPUT_34, valid, MPC_PUBLIC)).toBe(
      false,
    );
  });

  it("the circuit-input flip touches only bigR.x and s", () => {
    const flipped = respondBidirectionalEventToCircuitInput(valid);
    expect(flipped.signature.bigR.x).toEqual(Uint8Array.from(valid.signature.bigR.x).reverse());
    expect(flipped.signature.s).toEqual(Uint8Array.from(valid.signature.s).reverse());
    expect(flipped.signature.bigR.y).toEqual(valid.signature.bigR.y);
    expect(flipped.signature.recoveryId).toBe(valid.signature.recoveryId);
    expect(flipped.requestId).toEqual(valid.requestId);
    expect(flipped.blockHeight).toBe(valid.blockHeight);
    expect(flipped.outputKind).toBe(valid.outputKind);
    expect(flipped.serializedOutputLength).toBe(valid.serializedOutputLength);
    expect(flipped.outputHash).toEqual(valid.outputHash);
    expect(flipped.digest).toEqual(valid.digest);
  });

  // The off-chain sifting check must answer exactly what the circuit answers:
  // it is what picks one post out of the unauthenticated log, and a
  // disagreement either drops a provable post or forwards an unprovable one.
  it.each(CASES)(
    "$name (off chain, verifyRespondBidirectionalEvent)",
    ({ event, serializedOutput, pk, expected }) => {
      expect(verifyRespondBidirectionalEvent(serializedOutput, event, pk)).toBe(expected);
    },
  );

  it("returns false for a malformed stored signature rather than throwing", () => {
    expect(
      verifyRespondBidirectionalEvent(
        OUTPUT_34,
        { ...valid, signature: { ...valid.signature, recoveryId: 2n } },
        MPC_PUBLIC,
      ),
    ).toBe(false);
  });

  it("rejects an attested output extended with a trailing zero byte, which hashes alike", () => {
    const attested = attestRespondBidirectional(
      {
        requestId: REQUEST_ID,
        blockHeight: BLOCK_HEIGHT,
        outputKind: OutputKind.executed,
        serializedOutput: Uint8Array.from([0, 0, 1]),
      },
      MPC_SECRET,
    );
    expect(verifyRespondBidirectionalEvent(Uint8Array.from([0, 0, 1]), attested, MPC_PUBLIC)).toBe(
      true,
    );
    expect(
      verifyRespondBidirectionalEvent(Uint8Array.from([0, 0, 1, 0]), attested, MPC_PUBLIC),
    ).toBe(false);
  });

  it("the recovery id recovers the signing key from the digest", () => {
    const digest = calculateSignetAttestationDigest(
      REQUEST_ID,
      BLOCK_HEIGHT,
      OutputKind.executed,
      OUTPUT_34,
    );
    const sig = signAttestationDigest(digest, MPC_SECRET);
    expect([0, 1]).toContain(sig.recoveryId);
  });
});

describe("verifyRespondBidirectionalAttestationV1 (compiled circuit): no output in hand", () => {
  const valid = respond(MPC_SECRET, REQUEST_ID, OutputKind.executed);

  interface AttestationCase {
    name: string;
    event: RespondBidirectionalEvent;
    pk: typeof MPC_PUBLIC;
    expected: boolean;
  }

  const CASES: AttestationCase[] = [
    { name: "a genuine response verifies", event: valid, pk: MPC_PUBLIC, expected: true },
    {
      name: "fails against a different public key",
      event: valid,
      pk: IMPOSTER_PUBLIC,
      expected: false,
    },
    {
      name: "fails when the posted output hash was tampered with",
      event: { ...valid, outputHash: bytes(32, 0x01) },
      pk: MPC_PUBLIC,
      expected: false,
    },
    {
      name: "fails when the posted output length was tampered with",
      event: { ...valid, serializedOutputLength: 31n },
      pk: MPC_PUBLIC,
      expected: false,
    },
    {
      name: "fails when the posted block height was tampered with",
      event: { ...valid, blockHeight: BLOCK_HEIGHT - 1n },
      pk: MPC_PUBLIC,
      expected: false,
    },
    {
      name: "fails when the posted digest was tampered with",
      event: { ...valid, digest: bytes(32, 0x00) },
      pk: MPC_PUBLIC,
      expected: false,
    },
  ];

  it.each(CASES)("$name", ({ event, pk, expected }) => {
    expect(
      signetCircuits.verifyRespondBidirectionalAttestationV1(
        respondBidirectionalEventToCircuitInput(event),
        pk,
      ),
    ).toBe(expected);
  });

  it.each(CASES)(
    "$name (off chain, verifyRespondBidirectionalAttestation)",
    ({ event, pk, expected }) => {
      expect(verifyRespondBidirectionalAttestation(event, pk)).toBe(expected);
    },
  );

  it("returns false for a malformed record rather than throwing", () => {
    expect(
      verifyRespondBidirectionalAttestation({ ...valid, outputHash: bytes(31, 0x01) }, MPC_PUBLIC),
    ).toBe(false);
  });

  it("rejects a forged attestation (s = z, r = x(G)) under the identity point as the response key", () => {
    const SECP256K1_GENERATOR_X =
      0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
    const digest = calculateSignetAttestationDigest(
      REQUEST_ID,
      BLOCK_HEIGHT,
      OutputKind.executed,
      OUTPUT_34,
    );
    const forged: RespondBidirectionalEvent = {
      ...valid,
      signature: {
        ...valid.signature,
        bigR: { ...valid.signature.bigR, x: bigintToBytes32BE(SECP256K1_GENERATOR_X) },
        s: bigintToBytes32BE(bytesToBigintBE(digest) % SECP256K1_ORDER),
      },
    };
    const identity = { x: 0n, y: 0n, identity: true };

    expect(
      signetCircuits.verifyRespondBidirectionalAttestationV1(
        respondBidirectionalEventToCircuitInput(forged),
        identity,
      ),
    ).toBe(false);
    expect(verifyRespondBidirectionalAttestation(forged, identity)).toBe(false);
  });
});

describe("verifyRespondBidirectionalEvent0 (compiled circuit): a failure's empty output", () => {
  const EMPTY = new Uint8Array(0);
  // What the MPC posts for a reverted transaction: the failed kind over no
  // output bytes at all.
  const failed = attestRespondBidirectional(
    {
      requestId: REQUEST_ID,
      blockHeight: BLOCK_HEIGHT,
      outputKind: OutputKind.failed,
      serializedOutput: EMPTY,
    },
    MPC_SECRET,
  );

  it("verifies at width 0 over the empty output", () => {
    expect(
      signetCircuits.verifyRespondBidirectionalEvent0(
        EMPTY,
        respondBidirectionalEventToCircuitInput(failed),
        MPC_PUBLIC,
      ),
    ).toBe(true);
    expect(verifyRespondBidirectionalEvent(EMPTY, failed, MPC_PUBLIC)).toBe(true);
  });

  it("cannot be presented as an executed success", () => {
    expect(
      signetCircuits.verifyRespondBidirectionalEvent0(
        EMPTY,
        respondBidirectionalEventToCircuitInput({ ...failed, outputKind: OutputKind.executed }),
        MPC_PUBLIC,
      ),
    ).toBe(false);
  });

  it("the empty output is distinct from a one-byte zero output: the digest commits to the width", () => {
    expect(verifyRespondBidirectionalEvent(Uint8Array.from([0]), failed, MPC_PUBLIC)).toBe(false);
  });

  it("the empty output is distinct from the two version bytes of an executed call that returns nothing", () => {
    const executedWithoutValue = attestRespondBidirectional(
      {
        requestId: REQUEST_ID,
        blockHeight: BLOCK_HEIGHT,
        outputKind: OutputKind.executed,
        serializedOutput: Uint8Array.from([0, 0]),
      },
      MPC_SECRET,
    );
    expect(executedWithoutValue.serializedOutputLength).toBe(2n);
    expect(executedWithoutValue.outputHash).toEqual(
      signetCircuits.calculateAttestedOutputHash2(Uint8Array.from([0, 0])),
    );
    expect(verifyRespondBidirectionalEvent(EMPTY, executedWithoutValue, MPC_PUBLIC)).toBe(false);
    expect(
      verifyRespondBidirectionalEvent(Uint8Array.from([0, 0]), executedWithoutValue, MPC_PUBLIC),
    ).toBe(true);
  });
});

describe("ecdsaSignatureToMpcSignature x mpcSignatureToEcdsaSignature", () => {
  const SCALAR_SIG = signAttestationDigest(
    calculateSignetAttestationDigest(REQUEST_ID, BLOCK_HEIGHT, OutputKind.executed, OUTPUT_34),
    MPC_SECRET,
  );
  const STORED = ecdsaSignatureToMpcSignature(SCALAR_SIG);

  it("reconstructs bigR with x = r and the parity the recovery id names", () => {
    expect(STORED.bigR.x).toEqual(bigintToBytes32BE(SCALAR_SIG.r));
    expect(STORED.bigR.y).toHaveLength(32);
    // Parity of a big-endian integer is its low bit.
    expect(bytesToBigintBE(STORED.bigR.y) & 1n).toBe(BigInt(SCALAR_SIG.recoveryId));
    expect(STORED.s).toEqual(bigintToBytes32BE(SCALAR_SIG.s));
    expect(STORED.recoveryId).toBe(BigInt(SCALAR_SIG.recoveryId));
  });

  it("round-trips back to the scalar form", () => {
    expect(mpcSignatureToEcdsaSignature(STORED)).toEqual(SCALAR_SIG);
  });

  it("reduces a bigR.x beyond the curve order mod n on the way out", () => {
    expect(
      mpcSignatureToEcdsaSignature({
        ...STORED,
        bigR: { ...STORED.bigR, x: bigintToBytes32BE(SECP256K1_ORDER + 5n) },
      }).r,
    ).toBe(5n);
  });

  /** One row of the encode-reject table: a scalar signature the builder must refuse. */
  interface EncodeRejectCase {
    /** Test name, completing the sentence "encoding rejects <name>". */
    name: string;
    /** The out-of-domain scalar signature. */
    signature: EcdsaSignature;
    /** The expected error. */
    error: RegExp;
  }

  const ENCODE_REJECT_CASES: EncodeRejectCase[] = [
    {
      name: "a recovery id of 2",
      signature: { ...SCALAR_SIG, recoveryId: 2 },
      error: /recovery id/,
    },
    {
      // x = 5 has no square root on secp256k1 (smallest such x), so no point
      // exists to reconstruct.
      name: "an r that is not an x coordinate on the curve",
      signature: { ...SCALAR_SIG, r: 5n },
      error: /not the x coordinate/,
    },
  ];

  it.each(ENCODE_REJECT_CASES)("encoding rejects $name", ({ signature, error }) => {
    expect(() => ecdsaSignatureToMpcSignature(signature)).toThrow(error);
  });

  /** One row of the decode-reject table: a stored record the reader must refuse. */
  interface DecodeRejectCase {
    /** Test name, completing the sentence "decoding rejects <name>". */
    name: string;
    /** The malformed stored record. */
    signature: MpcSignature;
    /** The expected error. */
    error: RegExp;
  }

  const DECODE_REJECT_CASES: DecodeRejectCase[] = [
    {
      name: "a recovery id of 2",
      signature: { ...STORED, recoveryId: 2n },
      error: /recovery id/,
    },
    {
      name: "a truncated bigR.x",
      signature: { ...STORED, bigR: { ...STORED.bigR, x: STORED.bigR.x.subarray(0, 31) } },
      error: /32-byte/,
    },
    {
      name: "an oversized s",
      signature: { ...STORED, s: new Uint8Array(33) },
      error: /32-byte/,
    },
  ];

  it.each(DECODE_REJECT_CASES)("decoding rejects $name", ({ signature, error }) => {
    expect(() => mpcSignatureToEcdsaSignature(signature)).toThrow(error);
  });
});

/** One row of the parse table: input → parsed point or rejection. */
interface ParseCase {
  /** Test name, completing the sentence "parses/rejects <name>". */
  name: string;
  /** The raw config/env value. */
  value: string;
}

const UNCOMPRESSED_HEX = formatSecp256k1PublicKey(MPC_PUBLIC);
const COMPRESSED_HEX = SigningKey.computePublicKey(UNCOMPRESSED_HEX, true);
// NEAR's spelling: `secp256k1:` + base58 of the raw X||Y point (no 04 byte).
const NEAR_FORM = `secp256k1:${encodeBase58(
  Uint8Array.from([...bigintToBytes32BE(MPC_PUBLIC.x), ...bigintToBytes32BE(MPC_PUBLIC.y)]),
)}`;

const PARSE_OK_CASES: ParseCase[] = [
  { name: "uncompressed SEC1 hex with 0x prefix", value: UNCOMPRESSED_HEX },
  { name: "uncompressed SEC1 hex without prefix", value: UNCOMPRESSED_HEX.slice(2) },
  { name: "compressed SEC1 hex with 0x prefix", value: COMPRESSED_HEX },
  { name: "compressed SEC1 hex without prefix", value: COMPRESSED_HEX.slice(2) },
  { name: "NEAR secp256k1:<base58>", value: NEAR_FORM },
  { name: "surrounding whitespace", value: `  ${NEAR_FORM}\n` },
];

const PARSE_REJECT_CASES: ParseCase[] = [
  { name: "a blank value", value: "   " },
  { name: "a non-hex string", value: "not-a-key" },
  { name: "a truncated key", value: UNCOMPRESSED_HEX.slice(0, 20) },
  { name: "an off-curve point", value: `0x04${"11".repeat(64)}` },
  { name: "NEAR text that is not base58", value: "secp256k1:0OIl" },
  { name: "a NEAR key decoding wider than 64 bytes", value: `secp256k1:${"z".repeat(100)}` },
  { name: "an unknown prefix", value: `ed25519:${NEAR_FORM.slice(10)}` },
];

describe("parseSecp256k1PublicKey", () => {
  it.each(PARSE_OK_CASES)("parses $name", ({ value }) => {
    expect(parseSecp256k1PublicKey(value)).toEqual(MPC_PUBLIC);
  });

  it.each(PARSE_REJECT_CASES)("rejects $name", ({ value }) => {
    expect(() => parseSecp256k1PublicKey(value)).toThrow();
  });

  it("round-trips through formatSecp256k1PublicKey", () => {
    expect(parseSecp256k1PublicKey(formatSecp256k1PublicKey(MPC_PUBLIC))).toEqual(MPC_PUBLIC);
  });
});

// The preview MPC root key as the MPC operators hand it out (NEAR form) and
// its canonical spelling: a fixed vector, computed independently of the
// parser, so the canonicaliser cannot drift with it.
const PREVIEW_NEAR_FORM =
  "secp256k1:54hU5wcCmVUPFWLDALXMh1fFToZsVXrx9BbTbHzSfQq1Kd1rJZi52iPa4QQxo6s5TgjWqgpY8HamYuUDzG6fAaUq";
const PREVIEW_CANONICAL =
  "0x04cb41bab8bc97121f4902514ca57a284f167b9239ecb8176831d1ef0fede87c61ca3e59da1c194aa90108098a9e5cdc55d3b3297cdefbc085ffafd0f2c34ae61a";
const PREVIEW_COMPRESSED = "0x02cb41bab8bc97121f4902514ca57a284f167b9239ecb8176831d1ef0fede87c61";

describe("normaliseSecp256k1PublicKey", () => {
  it.each([
    { name: "NEAR secp256k1:<base58>", value: PREVIEW_NEAR_FORM },
    { name: "the canonical spelling itself", value: PREVIEW_CANONICAL },
    { name: "uncompressed SEC1 hex without prefix", value: PREVIEW_CANONICAL.slice(2) },
    { name: "compressed SEC1 hex", value: PREVIEW_COMPRESSED },
    { name: "uppercase hex", value: `0x${PREVIEW_CANONICAL.slice(2).toUpperCase()}` },
  ] satisfies ParseCase[])("canonicalises $name", ({ value }) => {
    expect(normaliseSecp256k1PublicKey(value)).toBe(PREVIEW_CANONICAL);
  });

  it.each(PARSE_REJECT_CASES)("rejects $name", ({ value }) => {
    expect(() => normaliseSecp256k1PublicKey(value)).toThrow();
  });
});
