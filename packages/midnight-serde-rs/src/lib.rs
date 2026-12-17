//! Midnight Compact serialisation with optional zero padding, for the type subset the README lists.
//! Values are native Rust types with the re-exported derives, which encode the value after the version bytes.

pub use borsh::{self, BorshDeserialize, BorshSerialize};
use std::io::{self, Error, ErrorKind};

/// Major and minor serialisation version that compactc 0.38 writes for every type of the supported subset.
const VERSION_BYTES: [u8; 2] = [0, 0];

/// Serialise a value as Compact's `serialize<T, N>` does: the version bytes, the value, then zeros up to `length`.
///
/// `length` is the whole output, version bytes included.
/// Returns an error when encoding fails or `length` is smaller than the serialised size.
pub fn serialize<T: BorshSerialize + ?Sized>(
    value: &T,
    length: Option<usize>,
) -> io::Result<Vec<u8>> {
    let mut bytes = VERSION_BYTES.to_vec();
    value.serialize(&mut bytes)?;
    if let Some(length) = length {
        if length < bytes.len() {
            return Err(Error::new(
                ErrorKind::InvalidInput,
                "Output length is smaller than the version bytes plus the value",
            ));
        }
        bytes.resize(length, 0);
    }
    Ok(bytes)
}

/// Deserialise a value as Compact's `deserialize<T, N>` does, leaving the bytes after it unread.
///
/// Returns an error when the version bytes are not 0.0 or the value does not decode.
pub fn deserialize<T: BorshDeserialize>(bytes: &[u8]) -> io::Result<T> {
    let Some(mut value) = bytes.strip_prefix(&VERSION_BYTES[..]) else {
        return Err(Error::new(
            ErrorKind::InvalidData,
            "Serialisation version mismatch, expected 0.0",
        ));
    };
    T::deserialize_reader(&mut value)
}
