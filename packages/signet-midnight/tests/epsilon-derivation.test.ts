// Unit tests for key derivation by purpose, pinned to vectors the MPC computed
// with its own `derive_epsilon` (sig-net/mpc signet-crypto/src/kdf.rs): never
// regenerate an expected value from the implementation under test.

import { computeAddress, encodeBase58 } from "ethers";
import { describe, expect, it } from "vitest";

import {
  asciiPadded,
  bytesToHex,
  deriveAttestationEpsilon,
  deriveBidirectionalEpsilon,
  deriveEvmAddress,
  deriveMidnightRequestSigningKey,
  deriveMidnightResponseKey,
  deriveSignBidirectionalEventSignerEvmAddress,
  deriveSignBidirectionalEventSigningKey,
  formatSecp256k1PublicKey,
  hexToBytes,
  KeyPurpose,
  MIDNIGHT_CAIP2_ID,
  parseSecp256k1PublicKey,
} from "../src/index.ts";
import { deriveMidnightResponseSecretKey, secp256k1PublicKeyOf } from "../src/testing.ts";

// Key version 2 Midnight vectors, computed by a probe calling `derive_epsilon` at sig-net/mpc commit b8a1744e.
const MPC_ROOT_SECRET = hexToBytes(
  "1111111111111111111111111111111111111111111111111111111111111111",
);
const MPC_ROOT_PUBKEY =
  "044f355bdcb7cc0af728ef3cceb9615d90684bb5b2ca5f859ab0f0b704075871aa385b6b1b8ead809ca67454d9683fcf2ba03456d6fe2c4abe2b07f0fbdbb2f1c1";
const SENDER = "abf32e141d471192a834779b0a8960aa05a7f94534564f477420eef80f588c48";
const ZERO_SENDER = "0000000000000000000000000000000000000000000000000000000000000000";
const VAULT_PADDED_HEX = "7661756c74000000000000000000000000000000000000000000000000000000";
const COMMITMENT_HEX = "5f1d2c3b4a59687766554433221100ffeeddccbbaa99887766554433221100aa";

interface BidirectionalVector {
  requester: string;
  path: string;
  epsilon: string;
  childPublicKey: string;
}

const BIDIRECTIONAL_VECTORS: BidirectionalVector[] = [
  {
    requester: SENDER,
    path: VAULT_PADDED_HEX,
    epsilon: "7d5dc2161ff74b7d87d9f00a4af216fd67815b374122e65e2f5aad4441188278",
    childPublicKey:
      "04de1ef3cab229477a6d6fb92612e48c3980fadb378445b2289e0fdaf6b6aa05b7768fbc6479245c9cb156a832eae7140fb5cf45efce90376e8e3143b3fa304d3a",
  },
  {
    requester: SENDER,
    path: "vault",
    epsilon: "e9d4113cb4649b579472cec4d18b715a9fa086e805f374b53576704352faa765",
    childPublicKey:
      "04ac8c8b4e88582d4b0cbf06d273c00907dbc3c48663c1caf68ecaca67132cf1f562e6eb93a945e44d7de1d9cb41b50dde7a3542a56d98971d5d44622cfd889856",
  },
  {
    requester: SENDER,
    path: "",
    epsilon: "b2bdb964b5e6d86108addbcfca430ec0248e78b7c2fe27ead83550f4ce5d9f43",
    childPublicKey:
      "0407d413a170cdd988aa5fc82ccb6710393232e182714cbece80f004e3a651f0a24c504854f76efbf7a67d0a9d30b043374b1c3121b02a415a9e6af017e05df891",
  },
  {
    requester: SENDER,
    path: COMMITMENT_HEX,
    epsilon: "1309defa6d77d434c2e29380c85788b621f1505dddcdb81c3ec2eee6a52b9b92",
    childPublicKey:
      "040c571b89b52843caf3e1b20617bc365eff2c679d7c56d128f1469510a1caddbfd6bfe30677258602eb926eb17da134f3dda2890ab2895e7f844cb8eaa21b561c",
  },
  {
    requester: ZERO_SENDER,
    path: "vault",
    epsilon: "103e96d06c156a40408fcf98292da48275e93e4c110a15c8d2590ced44bf45f7",
    childPublicKey:
      "04ef11ee2a4152a5fc6606b295463f6fb16ade39701854e8f43db452275590b307b1af7516a9ad024cb6b764cd2736fd8ec26868de3d4b68930a7d377d01cbb4d6",
  },
  {
    requester: ZERO_SENDER,
    path: "",
    epsilon: "102ae018e8025a660027d227780079984b12b7bca2480263ed21bbe82adee755",
    childPublicKey:
      "04ded1c42164239072bc192b78c78dfa82c494c663d0b8f3e9458d1e938d723f760b9f4b835c72bf736e8f553cf1256da328dc076abef949be95fff33649b0068a",
  },
  {
    requester: ZERO_SENDER,
    path: COMMITMENT_HEX,
    epsilon: "f5c5ce78f173cab9c60bb43925e3ad9de3a0aea758ff7a99e171ca101a613793",
    childPublicKey:
      "0485ff14e8374b2a80f495fd146f3aa182a8c33bb0a12f87cf6449af6bf520bf35626d50ff75308ef2c370b84309c4670318d13ddec0fe1901d19f521267b60132",
  },
];

interface AttestationVector {
  requester: string;
  epsilon: string;
  childPublicKey: string;
}

const ATTESTATION_VECTORS: AttestationVector[] = [
  {
    requester: SENDER,
    epsilon: "79249ce3201ef763acc9ea7cbef943e59ea4fb72dbea6f95e5888e76fd044e2a",
    childPublicKey:
      "04a54b896fdab847390fa4fa6f30cd1a55d3913e60fa7e904e85efc21296e150c87d586a3697da37a18ff8a0b0acd793eb852d48f5d0faa5d2c9842f8365e6cfd1",
  },
  {
    requester: ZERO_SENDER,
    epsilon: "a88901db2e47c6935bf074efecef0e19d96e6a8d181a94cc4503fd2e7b405436",
    childPublicKey:
      "042a2d9b4f8964db107ebfb27298ff82fe35bf38a7b400da0d51e5e3202d257a6f8572c00e3c9d201848af95ba55c68d7977ef861be20cea69a0e80e4d050f723a",
  },
];

describe("agrees with the MPC's key version 2 derivation vectors", () => {
  it("pins the fixture's constants", () => {
    expect(MIDNIGHT_CAIP2_ID).toBe("midnight:mainnet");
    expect(KeyPurpose.Bidirectional).toBe("bidirectional");
    expect(KeyPurpose.Attestation).toBe("attestation");
    expect(secp256k1PublicKeyOf(MPC_ROOT_SECRET)).toEqual(parseSecp256k1PublicKey(MPC_ROOT_PUBKEY));
  });

  it.each(BIDIRECTIONAL_VECTORS)(
    "deriveBidirectionalEpsilon: requester $requester, path '$path'",
    ({ requester, path, epsilon }) => {
      expect(deriveBidirectionalEpsilon(requester, path).toString(16).padStart(64, "0")).toBe(
        epsilon,
      );
    },
  );

  it.each(ATTESTATION_VECTORS)(
    "deriveAttestationEpsilon: requester $requester",
    ({ requester, epsilon }) => {
      expect(deriveAttestationEpsilon(requester).toString(16).padStart(64, "0")).toBe(epsilon);
    },
  );
});

describe("deriveMidnightRequestSigningKey / deriveEvmAddress", () => {
  it.each(BIDIRECTIONAL_VECTORS)(
    "requester $requester, path '$path'",
    ({ requester, path, childPublicKey }) => {
      expect(deriveMidnightRequestSigningKey(MPC_ROOT_PUBKEY, requester, path)).toEqual(
        parseSecp256k1PublicKey(childPublicKey),
      );
      expect(deriveEvmAddress(MPC_ROOT_PUBKEY, requester, path)).toBe(
        computeAddress(`0x${childPublicKey}`),
      );
    },
  );

  // The SENDER / "vault" row, reached from each spelling of the same root key.
  const VAULT_CHILD_PUBLIC_KEY =
    "04ac8c8b4e88582d4b0cbf06d273c00907dbc3c48663c1caf68ecaca67132cf1f562e6eb93a945e44d7de1d9cb41b50dde7a3542a56d98971d5d44622cfd889856";

  it("accepts the compressed form of the root public key", () => {
    const compressed = "034f355bdcb7cc0af728ef3cceb9615d90684bb5b2ca5f859ab0f0b704075871aa";
    expect(deriveEvmAddress(compressed, SENDER, "vault")).toBe(
      computeAddress(`0x${VAULT_CHILD_PUBLIC_KEY}`),
    );
  });

  it("accepts the NEAR form of the root public key", () => {
    // secp256k1: + base58 of the raw X||Y point, the 04 byte dropped.
    const nearForm = `secp256k1:${encodeBase58(hexToBytes(MPC_ROOT_PUBKEY.slice(2)))}`;
    expect(deriveEvmAddress(nearForm, SENDER, "vault")).toBe(
      computeAddress(`0x${VAULT_CHILD_PUBLIC_KEY}`),
    );
  });

  it("rejects a malformed public key", () => {
    expect(() => deriveEvmAddress("0x1234", SENDER, "vault")).toThrow();
  });

  it("normalises the requester: 0x prefix and case do not change the address", () => {
    const expected = computeAddress(`0x${VAULT_CHILD_PUBLIC_KEY}`);
    expect(deriveEvmAddress(MPC_ROOT_PUBKEY, `0x${SENDER}`, "vault")).toBe(expected);
    expect(deriveEvmAddress(MPC_ROOT_PUBKEY, SENDER.toUpperCase(), "vault")).toBe(expected);
  });

  it("round-trips through the published key spelling", () => {
    const key = deriveMidnightRequestSigningKey(MPC_ROOT_PUBKEY, SENDER, "vault");
    expect(parseSecp256k1PublicKey(formatSecp256k1PublicKey(key))).toEqual(key);
  });

  it("is a different key from the contract's response key", () => {
    expect(deriveMidnightRequestSigningKey(MPC_ROOT_PUBKEY, SENDER, "vault")).not.toEqual(
      deriveMidnightResponseKey(MPC_ROOT_PUBKEY, SENDER),
    );
  });
});

// The MPC renders a record's `path: Bytes<32>` as the lowercase hex of the
// FULL 32 bytes, verbatim (sig-net/mpc chain-midnight convert.rs).
describe("deriveSignBidirectionalEventSigningKey / ...SignerEvmAddress", () => {
  interface RecordCase {
    name: string;
    sender: Uint8Array;
    path: Uint8Array;
    expectedPathHex: string;
    childPublicKey: string;
  }

  const RECORD_CASES: RecordCase[] = [
    {
      name: "padded ascii literal pad(32, 'vault'): the zero padding is rendered",
      sender: hexToBytes(SENDER),
      path: asciiPadded("vault", 32),
      expectedPathHex: VAULT_PADDED_HEX,
      childPublicKey:
        "04de1ef3cab229477a6d6fb92612e48c3980fadb378445b2289e0fdaf6b6aa05b7768fbc6479245c9cb156a832eae7140fb5cf45efce90376e8e3143b3fa304d3a",
    },
    {
      name: "raw commitment bytes",
      sender: hexToBytes(SENDER),
      path: hexToBytes(COMMITMENT_HEX),
      expectedPathHex: COMMITMENT_HEX,
      childPublicKey:
        "040c571b89b52843caf3e1b20617bc365eff2c679d7c56d128f1469510a1caddbfd6bfe30677258602eb926eb17da134f3dda2890ab2895e7f844cb8eaa21b561c",
    },
    {
      name: "raw commitment bytes from the zero sender",
      sender: hexToBytes(ZERO_SENDER),
      path: hexToBytes(COMMITMENT_HEX),
      expectedPathHex: COMMITMENT_HEX,
      childPublicKey:
        "0485ff14e8374b2a80f495fd146f3aa182a8c33bb0a12f87cf6449af6bf520bf35626d50ff75308ef2c370b84309c4670318d13ddec0fe1901d19f521267b60132",
    },
  ];

  it.each(RECORD_CASES)("$name", ({ sender, path, expectedPathHex, childPublicKey }) => {
    expect(bytesToHex(path)).toBe(expectedPathHex);
    expect(
      deriveSignBidirectionalEventSigningKey(MPC_ROOT_PUBKEY, { sender: { bytes: sender }, path }),
    ).toEqual(parseSecp256k1PublicKey(childPublicKey));
    expect(
      deriveSignBidirectionalEventSignerEvmAddress(MPC_ROOT_PUBKEY, {
        sender: { bytes: sender },
        path,
      }),
    ).toBe(computeAddress(`0x${childPublicKey}`));
  });
});

describe("deriveMidnightResponseKey / deriveMidnightResponseSecretKey", () => {
  it.each(ATTESTATION_VECTORS)(
    "requester $requester: public and secret side are the attestation key",
    ({ requester, childPublicKey }) => {
      const expected = parseSecp256k1PublicKey(childPublicKey);
      expect(deriveMidnightResponseKey(MPC_ROOT_PUBKEY, requester)).toEqual(expected);
      expect(
        secp256k1PublicKeyOf(deriveMidnightResponseSecretKey(MPC_ROOT_SECRET, requester)),
      ).toEqual(expected);
    },
  );

  it("is not the root key", () => {
    expect(deriveMidnightResponseKey(MPC_ROOT_PUBKEY, SENDER)).not.toEqual(
      parseSecp256k1PublicKey(MPC_ROOT_PUBKEY),
    );
  });

  it("normalises the address: 0x prefix and case do not change the key", () => {
    const expected = parseSecp256k1PublicKey(
      "04a54b896fdab847390fa4fa6f30cd1a55d3913e60fa7e904e85efc21296e150c87d586a3697da37a18ff8a0b0acd793eb852d48f5d0faa5d2c9842f8365e6cfd1",
    );
    expect(deriveMidnightResponseKey(MPC_ROOT_PUBKEY, `0x${SENDER}`)).toEqual(expected);
    expect(deriveMidnightResponseKey(MPC_ROOT_PUBKEY, SENDER.toUpperCase())).toEqual(expected);
  });

  it("rejects a root secret key that is not 32 bytes", () => {
    expect(() => deriveMidnightResponseSecretKey(new Uint8Array(31), SENDER)).toThrow(/32 bytes/);
  });
});
