import { deserialize, type Schema, serialize } from "borsh";

export type { Schema } from "borsh";

/** Major and minor serialisation version that compactc 0.38 writes for every type of the supported subset. */
const VERSION_BYTES = Uint8Array.of(0, 0);

/** A value of the supported subset, in the representation `Schema` describes. */
export type CompactValue = ReturnType<typeof deserialize>;

/**
 * Throw unless borsh-js accepts the schema at every nesting depth.
 *
 * @param schema - Schema to check.
 * @throws {TypeError} If the schema is not a valid borsh-js schema, with borsh-js's reason in the message.
 */
function assertValidSchema(schema: Schema): void {
  try {
    // Decoding an absent option runs borsh-js's validation over the whole wrapped schema and decodes none of it.
    deserialize({ option: schema }, Uint8Array.of(0));
  } catch (cause) {
    throw new TypeError(
      `Schema is invalid: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
}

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
 * Read the value exactly once into a plain-data copy shaped for the schema, checking that every integer is a number or bigint within its schema type, since borsh-js coerces a string, Boolean or object into a wide integer and keeps only the low bits of one out of range.
 *
 * The copy holds the values that were checked, so encoding it, never the value, stops an accessor or Proxy that answers differently on a later read from reaching borsh-js unchecked.
 *
 * @param schema - Schema of the value's type.
 * @param value - Value in the representation the schema describes, or `undefined` for an absent struct member.
 * @returns The copy: a plain object for a struct or enum variant, a plain array for an array-like value or a set, a `Uint8Array` for an `ArrayBuffer`, a `Map` for a map, and a primitive as it is.
 * @throws {TypeError} If an integer, at any nesting depth, is neither a number nor a bigint, an array is neither array-like nor an `ArrayBuffer`, or an `ArrayBuffer` stands for an array whose elements are not `u8`.
 * @throws {RangeError} If an integer, at any nesting depth, is not a whole number within its schema type.
 */
function checkedSnapshot(
  schema: Schema,
  value: CompactValue | undefined,
): CompactValue | undefined {
  if (typeof schema === "string") {
    const range = INTEGER_RANGES.get(schema);
    if (range === undefined) {
      // borsh-js refuses a non-primitive for "string", "bool", "f32" and "f64" before it encodes anything.
      return value;
    }
    if (typeof value !== "number" && typeof value !== "bigint") {
      throw new TypeError(
        `${schema} takes a number or bigint, received ${typeof value === "string" ? JSON.stringify(value) : value === null ? "null" : typeof value}`,
      );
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
    return value;
  }
  if ("option" in schema) {
    return value === null || value === undefined ? value : checkedSnapshot(schema.option, value);
  }
  if ("array" in schema) {
    // The array-like test is borsh-js's own, with `length` read once.
    const length =
      Array.isArray(value) || (typeof value === "object" && value !== null && "length" in value)
        ? (value as ArrayLike<CompactValue>).length
        : undefined;
    if (
      typeof length === "number" &&
      (Array.isArray(value) || length === 0 || (length > 0 && length - 1 in (value as object)))
    ) {
      const elements: (CompactValue | undefined)[] = [];
      for (let index = 0; index < length; index++) {
        elements.push(
          checkedSnapshot(schema.array.type, (value as ArrayLike<CompactValue>)[index]),
        );
      }
      return elements;
    }
    if (value instanceof ArrayBuffer) {
      if (schema.array.type !== "u8") {
        throw new TypeError(
          `An ArrayBuffer serialises as raw bytes, so it stands only for an array of u8, not of ${JSON.stringify(schema.array.type)}`,
        );
      }
      return new Uint8Array(value).slice();
    }
    throw new TypeError(
      `An array takes an array-like value or an ArrayBuffer, received ${value === null ? "null" : typeof value}`,
    );
  }
  if (value === null || typeof value !== "object") {
    // borsh-js refuses a primitive or function for a set, map, enum or struct before it reads one.
    return value;
  }
  if ("set" in schema) {
    const elements: CompactValue[] =
      value instanceof Set
        ? Array.from(value.values())
        : Object.values(value as Record<string, CompactValue>);
    return elements.map((element) => checkedSnapshot(schema.set, element));
  }
  if ("map" in schema) {
    const entries: [CompactValue | undefined, CompactValue | undefined][] = [];
    if (value instanceof Map) {
      for (const key of Array.from(value.keys())) {
        entries.push([
          checkedSnapshot(schema.map.key, key),
          checkedSnapshot(schema.map.value, value.get(key)),
        ]);
      }
    } else {
      const record = value as Partial<Record<string, CompactValue>>;
      for (const key of Object.keys(record)) {
        entries.push([
          checkedSnapshot(schema.map.key, key),
          checkedSnapshot(schema.map.value, record[key]),
        ]);
      }
    }
    return new Map(entries);
  }
  if ("enum" in schema) {
    const [variant] = Object.keys(value);
    const variantSchema = schema.enum.find(({ struct }) => Object.keys(struct)[0] === variant);
    // An unknown variant keeps its key alone, for borsh-js to refuse.
    return variantSchema === undefined
      ? Object.fromEntries(variant === undefined ? [] : [[variant, undefined]])
      : checkedSnapshot(variantSchema, value);
  }
  const members = value as Partial<Record<string, CompactValue>>;
  return Object.fromEntries(
    Object.entries(schema.struct).map(([member, memberSchema]) => [
      member,
      checkedSnapshot(memberSchema, members[member]),
    ]),
  );
}

/**
 * Serialise a value as Compact's `serialize<T, N>` does: the two version bytes, the value, then zeros up to `length`.
 *
 * @param schema - Schema of the value's type.
 * @param value - Value in the representation the schema describes.
 * @param length - Optional total output length, the `N` of `serialize<T, N>`, version bytes included.
 * @returns The serialised bytes.
 * @throws {TypeError} If the schema is not a valid borsh-js schema, an integer of the value is neither a number nor a bigint, an array of the value is neither array-like nor an `ArrayBuffer`, or an `ArrayBuffer` stands for an array whose elements are not `u8`.
 * @throws {RangeError} If an integer of the value lies outside its schema type, or `length` is not an integer at least the serialised size.
 * @throws {Error} If the value does not otherwise fit the schema.
 */
export function compactSerialize(schema: Schema, value: CompactValue, length?: number): Uint8Array {
  assertValidSchema(schema);
  const raw = serialize(schema, checkedSnapshot(schema, value));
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
 * @throws {TypeError} If the schema is not a valid borsh-js schema, whatever the bytes.
 * @throws {CompactDecodingError} If the version bytes are not 0.0, the bytes are too short, a Boolean byte exceeds 1 or an enum ordinal exceeds the last variant.
 */
export function compactDeserialize(schema: Schema, bytes: Uint8Array): CompactValue {
  assertValidSchema(schema);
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
