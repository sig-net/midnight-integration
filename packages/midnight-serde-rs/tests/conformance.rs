use signet_midnight_serde::{BorshDeserialize, BorshSerialize, borsh, deserialize, serialize};

#[derive(Debug, PartialEq, BorshSerialize, BorshDeserialize)]
struct ResultValue {
    ok: bool,
    amount: u128,
}

#[derive(Debug, PartialEq, BorshSerialize, BorshDeserialize)]
struct MaybeValue {
    is_some: bool,
    value: u64,
}

#[derive(Debug, PartialEq, BorshSerialize, BorshDeserialize)]
struct EitherValue {
    is_left: bool,
    left: u16,
    right: [u8; 4],
}

#[derive(Debug, PartialEq, BorshSerialize, BorshDeserialize)]
enum Status {
    Pending,
    Ready,
    Done,
}

fn check<T: BorshSerialize + BorshDeserialize + PartialEq + std::fmt::Debug>(
    value: T,
    length: Option<usize>,
    expected: &[u8],
) {
    assert_eq!(serialize(&value, length).unwrap(), expected);
    assert_eq!(deserialize::<T>(expected).unwrap(), value);
}

#[test]
fn compact_corpus() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../midnight-serde-conformance/corpus/compact-corpus.json");
    let records: Vec<serde_json::Value> =
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    assert!(!records.is_empty());
    for record in records {
        let hex = record["hex"].as_str().unwrap();
        let expected: Vec<u8> = (0..hex.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
            .collect();
        assert_eq!(&expected[..2], [0, 0]);
        let length = record["length"]
            .as_u64()
            .map(|length| usize::try_from(length).unwrap());
        let value = &record["value"];
        match record["name"].as_str().unwrap() {
            "result" | "result-padded" => check(
                ResultValue {
                    ok: value["ok"].as_bool().unwrap(),
                    amount: value["amount"].as_str().unwrap().parse().unwrap(),
                },
                length,
                &expected,
            ),
            "u8" => check::<u8>(
                serde_json::from_value(value.clone()).unwrap(),
                length,
                &expected,
            ),
            "u16" => check::<u16>(
                serde_json::from_value(value.clone()).unwrap(),
                length,
                &expected,
            ),
            "u32" => check::<u32>(
                serde_json::from_value(value.clone()).unwrap(),
                length,
                &expected,
            ),
            "u64" => check::<u64>(value.as_str().unwrap().parse().unwrap(), length, &expected),
            "u128" => check::<u128>(value.as_str().unwrap().parse().unwrap(), length, &expected),
            "bytes" => check::<[u8; 4]>(
                serde_json::from_value(value.clone()).unwrap(),
                length,
                &expected,
            ),
            "vector" => check::<[u16; 3]>(
                serde_json::from_value(value.clone()).unwrap(),
                length,
                &expected,
            ),
            "maybe" => check(
                MaybeValue {
                    is_some: value["is_some"].as_bool().unwrap(),
                    value: value["value"].as_str().unwrap().parse().unwrap(),
                },
                length,
                &expected,
            ),
            "either" => check(
                EitherValue {
                    is_left: value["is_left"].as_bool().unwrap(),
                    left: serde_json::from_value(value["left"].clone()).unwrap(),
                    right: serde_json::from_value(value["right"].clone()).unwrap(),
                },
                length,
                &expected,
            ),
            "enum" => {
                let variants = value.as_object().unwrap();
                assert_eq!(variants.len(), 1);
                let (name, payload) = variants.iter().next().unwrap();
                assert!(payload.as_object().unwrap().is_empty());
                let status = match name.as_str() {
                    "Pending" => Status::Pending,
                    "Ready" => Status::Ready,
                    "Done" => Status::Done,
                    name => panic!("Unrecognised status {name}"),
                };
                check(status, length, &expected);
            }
            "no-fields" => {
                assert!(value.as_object().unwrap().is_empty());
                check((), length, &expected);
            }
            name => panic!("Unrecognised corpus case {name}"),
        }
    }
}

#[test]
fn version_bytes_and_padding() {
    let value = ResultValue {
        ok: true,
        amount: 4242,
    };
    let bytes = serialize(&value, Some(128)).unwrap();
    assert_eq!(bytes.len(), 128);
    assert_eq!(&bytes[..2], [0, 0]);
    assert_eq!(&bytes[2..19], borsh::to_vec(&value).unwrap());
    assert_eq!(&bytes[19..], &[0; 109]);
    assert_eq!(deserialize::<ResultValue>(&bytes).unwrap(), value);
    assert_eq!(serialize(&value, Some(19)).unwrap().len(), 19);
    assert!(serialize(&value, Some(18)).is_err());
    assert!(deserialize::<ResultValue>(&bytes[..18]).is_err());
    assert_eq!(serialize(&(), None).unwrap(), [0, 0]);
    assert_eq!(deserialize::<u8>(&[0, 0, 7, 255]).unwrap(), 7);
}

/// Each refusal here has its compiled `deserialize` counterpart in the conformance package's compatibility test.
#[test]
fn refusals() {
    assert!(deserialize::<u8>(&[1, 0, 7]).is_err());
    assert!(deserialize::<u8>(&[0, 1, 7]).is_err());
    assert!(deserialize::<()>(&[0, 1]).is_err());
    assert!(deserialize::<bool>(&[0, 0, 2]).is_err());
    assert!(
        deserialize::<ResultValue>(&[0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
            .is_err()
    );
    assert!(deserialize::<Status>(&[0, 0, 3]).is_err());
}
