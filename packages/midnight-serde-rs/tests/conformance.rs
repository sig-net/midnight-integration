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

#[derive(Debug, PartialEq, BorshSerialize, BorshDeserialize)]
struct Inner {
    flag: bool,
    amount: u32,
}

#[derive(Debug, PartialEq, BorshSerialize, BorshDeserialize)]
struct MaybeBytes {
    is_some: bool,
    value: [u8; 4],
}

#[derive(Debug, PartialEq, BorshSerialize, BorshDeserialize)]
struct EitherInner {
    is_left: bool,
    left: Inner,
    right: u16,
}

#[derive(Debug, PartialEq, BorshSerialize, BorshDeserialize)]
struct Composed {
    inner: Inner,
    items: [Inner; 2],
    digest: MaybeBytes,
    choice: EitherInner,
    pair: (u8, u64),
    done: bool,
}

macro_rules! wide {
    ($($variant:ident)*) => {
        #[derive(Debug, PartialEq, BorshSerialize, BorshDeserialize)]
        enum Wide {
            $($variant),*
        }

        impl Wide {
            fn from_name(name: &str) -> Self {
                match name {
                    $(stringify!($variant) => Self::$variant,)*
                    name => panic!("Unrecognised variant {name}"),
                }
            }
        }
    };
}

wide! {
    V0 V1 V2 V3 V4 V5 V6 V7 V8 V9 V10 V11 V12 V13 V14 V15
    V16 V17 V18 V19 V20 V21 V22 V23 V24 V25 V26 V27 V28 V29 V30 V31
    V32 V33 V34 V35 V36 V37 V38 V39 V40 V41 V42 V43 V44 V45 V46 V47
    V48 V49 V50 V51 V52 V53 V54 V55 V56 V57 V58 V59 V60 V61 V62 V63
    V64 V65 V66 V67 V68 V69 V70 V71 V72 V73 V74 V75 V76 V77 V78 V79
    V80 V81 V82 V83 V84 V85 V86 V87 V88 V89 V90 V91 V92 V93 V94 V95
    V96 V97 V98 V99 V100 V101 V102 V103 V104 V105 V106 V107 V108 V109 V110 V111
    V112 V113 V114 V115 V116 V117 V118 V119 V120 V121 V122 V123 V124 V125 V126 V127
    V128 V129 V130 V131 V132 V133 V134 V135 V136 V137 V138 V139 V140 V141 V142 V143
    V144 V145 V146 V147 V148 V149 V150 V151 V152 V153 V154 V155 V156 V157 V158 V159
    V160 V161 V162 V163 V164 V165 V166 V167 V168 V169 V170 V171 V172 V173 V174 V175
    V176 V177 V178 V179 V180 V181 V182 V183 V184 V185 V186 V187 V188 V189 V190 V191
    V192 V193 V194 V195 V196 V197 V198 V199 V200 V201 V202 V203 V204 V205 V206 V207
    V208 V209 V210 V211 V212 V213 V214 V215 V216 V217 V218 V219 V220 V221 V222 V223
    V224 V225 V226 V227 V228 V229 V230 V231 V232 V233 V234 V235 V236 V237 V238 V239
    V240 V241 V242 V243 V244 V245 V246 V247 V248 V249 V250 V251 V252 V253 V254 V255
}

fn inner(value: &serde_json::Value) -> Inner {
    Inner {
        flag: value["flag"].as_bool().unwrap(),
        amount: serde_json::from_value(value["amount"].clone()).unwrap(),
    }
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
            "composed" => check(
                Composed {
                    inner: inner(&value["inner"]),
                    items: [inner(&value["items"][0]), inner(&value["items"][1])],
                    digest: MaybeBytes {
                        is_some: value["digest"]["is_some"].as_bool().unwrap(),
                        value: serde_json::from_value(value["digest"]["value"].clone()).unwrap(),
                    },
                    choice: EitherInner {
                        is_left: value["choice"]["is_left"].as_bool().unwrap(),
                        left: inner(&value["choice"]["left"]),
                        right: serde_json::from_value(value["choice"]["right"].clone()).unwrap(),
                    },
                    pair: (
                        serde_json::from_value(value["pair"]["0"].clone()).unwrap(),
                        value["pair"]["1"].as_str().unwrap().parse().unwrap(),
                    ),
                    done: value["done"].as_bool().unwrap(),
                },
                length,
                &expected,
            ),
            "enum256" => {
                let variants = value.as_object().unwrap();
                assert_eq!(variants.len(), 1);
                let (name, payload) = variants.iter().next().unwrap();
                assert!(payload.as_object().unwrap().is_empty());
                check(Wide::from_name(name), length, &expected);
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
