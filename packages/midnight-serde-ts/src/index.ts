import { deserialize, type Schema, serialize } from "borsh";

export type { Schema } from "borsh";

/** Major and minor serialisation version that compactc 0.38 writes for every type of the supported subset. */
const VERSION_BYTES = Uint8Array.of(0, 0);

/** A value of the supported subset, in the representation `Schema` describes. */
export type CompactValue = ReturnType<typeof deserialize>;

/** The least and greatest value of each borsh-js integer schema. */
const INTEGER_RANGES = new Map<string, readonly [bigint, bigint]>([
  ["u8", [0n, 2n ** 8n - 1n]],
  ["u16", [0n, 2n ** 16n - 1n]],
  ["u32", [0n, 2n ** 32n - 1n]],
  ["u64", [0n, 2n ** 64n - 1n]],
  ["u128", [0n, 2n ** 128n - 1n]],
  ["i8", [-(2n ** 7n), 2n ** 7n - 1n]],
  ["i16", [-(2n ** 15n), 2n ** 15n - 1n]],
  ["i32", [-(2n ** 31n), 2n ** 31n - 1n]],
  ["i64", [-(2n ** 63n), 2n ** 63n - 1n]],
  ["i128", [-(2n ** 127n), 2n ** 127n - 1n]],
]);

/**
 * Throw unless every integer in the value lies within its schema type, since borsh-js keeps only the low bits of one that does not.
 *
 * @param schema - Schema of the value's type.
 * @param value - Value in the representation the schema describes.
 * @throws {RangeError} If an integer, at any nesting depth, is not a whole number within its schema type.
 */
function assertIntegersInRange(schema: Schema, value: CompactValue): void {
  if (typeof schema === "string") {
    const range = INTEGER_RANGES.get(schema);
    if (range === undefined || (typeof value !== "number" && typeof value !== "bigint")) {
      return;
    }
    const [minimum, maximum] = range;
    if (typeof value === "number" && !Number.isInteger(value)) {
      throw new RangeError(`${String(value)} is not an integer of type ${schema}`);
    }
    if (BigInt(value) < minimum || BigInt(value) > maximum) {
      throw new RangeError(
        `${String(value)} is outside ${schema}, which holds ${String(minimum)} to ${String(maximum)}`,
      );
    }
    return;
  }
  if ("option" in schema) {
    if (value !== null) {
      assertIntegersInRange(schema.option, value);
    }
    return;
  }
  if (value === null || typeof value !== "object") {
    return;
  }
  if ("array" in schema) {
    if (Array.isArray(value)) {
      for (const element of value as CompactValue[]) {
        assertIntegersInRange(schema.array.type, element);
      }
    }
  } else if ("set" in schema) {
    const elements: Iterable<CompactValue> =
      value instanceof Set ? value : Object.values(value as Record<string, CompactValue>);
    for (const element of elements) {
      assertIntegersInRange(schema.set, element);
    }
  } else if ("map" in schema) {
    const entries: Iterable<[CompactValue, CompactValue]> =
      value instanceof Map ? value : Object.entries(value as Record<string, CompactValue>);
    for (const [key, entry] of entries) {
      assertIntegersInRange(schema.map.key, key);
      assertIntegersInRange(schema.map.value, entry);
    }
  } else if ("enum" in schema) {
    const [variant] = Object.keys(value);
    const variantSchema = schema.enum.find(({ struct }) => Object.keys(struct)[0] === variant);
    if (variantSchema !== undefined) {
      assertIntegersInRange(variantSchema, value);
    }
  } else {
    for (const [member, memberSchema] of Object.entries(schema.struct)) {
      const memberValue = (value as Partial<Record<string, CompactValue>>)[member];
      if (memberValue !== undefined) {
        assertIntegersInRange(memberSchema, memberValue);
      }
    }
  }
}

/**
 * Serialise a value as Compact's `serialize<T, N>` does: the two version bytes, the value, then zeros up to `length`.
 *
 * @param schema - Schema of the value's type.
 * @param value - Value in the representation the schema describes.
 * @param length - Optional total output length, the `N` of `serialize<T, N>`, version bytes included.
 * @returns The serialised bytes.
 * @throws {RangeError} If an integer of the value lies outside its schema type, or `length` is not an integer at least the serialised size.
 * @throws {Error} If the value does not otherwise fit the schema.
 */
export function compactSerialize(schema: Schema, value: CompactValue, length?: number): Uint8Array {
  assertIntegersInRange(schema, value);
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

/** The error {@link compactDeserialize} throws for bytes that are not a value of the schema's type. */
export class CompactDecodingError extends Error {
  override name = "CompactDecodingError";
}

/**
 * Deserialise a value as Compact's `deserialize<T, N>` does, ignoring the bytes after it.
 *
 * @param schema - Schema of the value's type.
 * @param bytes - Serialised bytes, optionally followed by padding.
 * @returns The decoded value.
 * @throws {CompactDecodingError} If the version bytes are not 0.0, the bytes are too short, a Boolean byte exceeds 1 or an enum ordinal exceeds the last variant.
 */
export function compactDeserialize(schema: Schema, bytes: Uint8Array): CompactValue {
  if (bytes[0] !== VERSION_BYTES[0] || bytes[1] !== VERSION_BYTES[1]) {
    throw new CompactDecodingError("Serialisation version mismatch, expected 0.0");
  }
  const raw = bytes.slice(VERSION_BYTES.length);
  let value: CompactValue;
  try {
    value = deserialize(schema, raw);
  } catch (cause) {
    throw new CompactDecodingError("Bytes do not decode as a value of the schema's type", {
      cause,
    });
  }
  const canonical = serialize(schema, value);
  if (!canonical.every((byte, index) => byte === raw[index])) {
    throw new CompactDecodingError(
      "Bytes are not the canonical encoding of the value they decode to",
    );
  }
  return value;
}
