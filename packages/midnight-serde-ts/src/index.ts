import { deserialize, type Schema, serialize } from "borsh";

export type { Schema } from "borsh";

/** Major and minor serialisation version that compactc 0.38 writes for every type of the supported subset. */
const VERSION_BYTES = Uint8Array.of(0, 0);

/** A value of the supported subset, in the representation `Schema` describes. */
export type CompactValue = ReturnType<typeof deserialize>;

/**
 * Serialise a value as Compact's `serialize<T, N>` does: the two version bytes, the value, then zeros up to `length`.
 *
 * @param schema - Schema of the value's type.
 * @param value - Value in the representation the schema describes.
 * @param length - Optional total output length, the `N` of `serialize<T, N>`, version bytes included.
 * @returns The serialised bytes.
 * @throws {Error} If the value does not fit the schema, or `length` is not an integer at least the serialised size.
 */
export function compactSerialize(schema: Schema, value: CompactValue, length?: number): Uint8Array {
  const raw = serialize(schema, value);
  const size = VERSION_BYTES.length + raw.length;
  const total = length ?? size;
  if (!Number.isSafeInteger(total) || total < size) {
    throw new RangeError(
      "Output length must be an integer at least the version bytes plus the value",
    );
  }
  const bytes = new Uint8Array(total);
  bytes.set(VERSION_BYTES);
  bytes.set(raw, VERSION_BYTES.length);
  return bytes;
}

/**
 * Deserialise a value as Compact's `deserialize<T, N>` does, ignoring the bytes after it.
 *
 * @param schema - Schema of the value's type.
 * @param bytes - Serialised bytes, optionally followed by padding.
 * @returns The decoded value.
 * @throws {Error} If the version bytes are not 0.0, the bytes are too short, a Boolean byte exceeds 1 or an enum ordinal exceeds the last variant.
 */
export function compactDeserialize(schema: Schema, bytes: Uint8Array): CompactValue {
  if (bytes[0] !== VERSION_BYTES[0] || bytes[1] !== VERSION_BYTES[1]) {
    throw new Error("Serialisation version mismatch, expected 0.0");
  }
  const raw = bytes.slice(VERSION_BYTES.length);
  const value = deserialize(schema, raw);
  const canonical = serialize(schema, value);
  if (!canonical.every((byte, index) => byte === raw[index])) {
    throw new Error("Bytes are not the canonical encoding of the value they decode to");
  }
  return value;
}
