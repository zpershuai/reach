//! Versioned credential commands. Only the separately enrolled recipient can decrypt.
use ring::signature::{UnparsedPublicKey, ED25519};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub fn unhex(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2)
        || !s
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).ok())
        .collect()
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Binding {
    pub engine_id: String,
    pub session_id: String,
    pub principal_id: String,
    pub policy_revision: u64,
    pub approver_id: u64,
    pub authorization_id: String,
    pub consumer_id: String,
    pub revision: String,
    pub key_id: String,
    pub operation: String,
    pub target: String,
    pub expires_at: u64,
    pub challenge: String,
    pub mode: String,
    pub use_until: u64,
    pub retain_until: u64,
}
impl Binding {
    pub(crate) fn desktop_wait_ms(&self) -> Option<u64> {
        (self.consumer_id == "desktop"
            && self.operation == "unlock"
            && (self.mode == "pending"
                || (self.mode == "once" && self.use_until == self.expires_at)))
            .then_some(30 * 60 * 1000)
    }

    pub fn context(&self) -> String {
        serde_json::json!([
            "reach-vault-v1",
            self.engine_id,
            self.session_id,
            self.principal_id,
            self.policy_revision,
            self.approver_id,
            self.authorization_id,
            self.consumer_id,
            self.revision,
            self.key_id,
            self.operation,
            self.target,
            self.expires_at,
            self.challenge,
            self.mode,
            self.use_until,
            self.retain_until
        ])
        .to_string()
    }
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Command {
    pub scope: Binding,
    pub payload: String,
    pub signature: String,
}
impl Command {
    pub fn verify(&self, method: &str, gateway_key: &[u8]) -> bool {
        let Some(signature) = unhex(&self.signature) else {
            return false;
        };
        let digest = format!("{:x}", Sha256::digest(self.payload.as_bytes()));
        let message = serde_json::json!([method, self.scope.context(), digest]).to_string();
        UnparsedPublicKey::new(&ED25519, gateway_key)
            .verify(message.as_bytes(), &signature)
            .is_ok()
    }
}

pub const METHODS: [&str; 5] = [
    "credential.prepare",
    "credential.deposit",
    "credential.invoke",
    "credential.status",
    "credential.revoke",
];
pub fn hex_size(s: &str, bytes: usize) -> bool {
    s.len() == bytes * 2
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
pub fn identifier(s: &str, max: usize) -> bool {
    !s.is_empty() && s.len() <= max && s.bytes().all(|c| c.is_ascii_graphic())
}
impl Binding {
    pub fn valid(&self) -> bool {
        let s = self;
        [
            &s.engine_id,
            &s.session_id,
            &s.principal_id,
            &s.consumer_id,
            &s.operation,
        ]
        .iter()
        .all(|x| identifier(x, 128))
            && identifier(&s.target, 512)
            && [&s.authorization_id, &s.revision, &s.key_id]
                .iter()
                .all(|x| hex_size(x, 32))
            && [
                s.policy_revision,
                s.approver_id,
                s.expires_at,
                s.use_until,
                s.retain_until,
            ]
            .iter()
            .all(|v| *v <= 9007199254740991)
            && s.approver_id > 0
            && s.expires_at > 0
            && match s.mode.as_str() {
                "pending" => s.challenge.is_empty() && s.use_until == 0 && s.retain_until == 0,
                "once" | "save" | "reuse" => {
                    hex_size(&s.challenge, 32)
                        && s.use_until > 0
                        && s.use_until <= s.expires_at
                        && if s.mode == "save" {
                            s.retain_until > s.use_until
                        } else {
                            s.retain_until == 0
                        }
                }
                _ => false,
            }
    }
}
impl Command {
    pub fn valid(&self, method: &str) -> bool {
        let pending = self.scope.mode == "pending";
        self.scope.valid()
            && hex_size(&self.signature, 64)
            && match method {
                "credential.prepare" => {
                    pending && (self.payload.is_empty() || hex_size(&self.payload, 32))
                }
                "credential.deposit" => {
                    !pending
                        && if self.scope.mode == "reuse" {
                            hex_size(&self.payload, 32)
                        } else {
                            (98..=8288).contains(&self.payload.len())
                                && hex_size(&self.payload, self.payload.len() / 2)
                        }
                }
                "credential.invoke" => !pending && self.payload.is_empty(),
                "credential.status" | "credential.revoke" => self.payload.is_empty(),
                _ => false,
            }
    }
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Prepared {
    pub authorization_id: String,
    pub challenge: String,
    pub recipient: String,
    pub can_save: bool,
    pub record: String,
}
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Receipt {
    pub authorization_id: String,
    pub state: String,
    pub outcome: String,
    pub retention: String,
}
impl Receipt {
    pub fn new(id: &str, state: &str) -> Self {
        Self {
            authorization_id: id.into(),
            state: state.into(),
            outcome: if state == "unknown" {
                "unknown"
            } else {
                "none"
            }
            .into(),
            retention: "none".into(),
        }
    }
    pub fn valid(&self) -> bool {
        hex_size(&self.authorization_id, 32)
            && match self.state.as_str() {
                "consumed" => {
                    matches!(self.outcome.as_str(), "success" | "failure" | "unknown")
                        && (matches!(self.retention.as_str(), "none" | "saved")
                            || self.retention == "failed" && self.outcome == "failure")
                }
                "unknown" => self.outcome == "unknown" && self.retention == "none",
                "granted" | "claimed" | "cancelled" | "expired" => {
                    self.outcome == "none" && self.retention == "none"
                }
                _ => false,
            }
    }
}
pub fn valid_result(method: &str, id: &str, data: &serde_json::Value) -> bool {
    if method == "credential.prepare" {
        if let Some(epoch) = data.get("epoch").and_then(|v| v.as_str()) {
            return hex_size(epoch, 32)
                && hex_size(id, 32)
                && data == &serde_json::json!({"authorizationId":id,"epoch":epoch});
        }
        return serde_json::from_value::<Prepared>(data.clone()).is_ok_and(|p| {
            p.authorization_id == id
                && hex_size(id, 32)
                && hex_size(&p.challenge, 32)
                && hex_size(&p.recipient, 32)
                && (p.record.is_empty() || p.can_save && hex_size(&p.record, 32))
        });
    }
    METHODS.contains(&method)
        && serde_json::from_value::<Receipt>(data.clone()).is_ok_and(|r| {
            r.authorization_id == id
                && r.valid()
                && (method != "credential.deposit" || r.state == "granted")
                && (method != "credential.revoke" || r.state != "granted")
        })
}

#[test]
fn credential_wire_vectors() {
    let f: serde_json::Value =
        serde_json::from_str(include_str!("../../../fixtures/credential-contract.json")).unwrap();
    for case in f.as_array().unwrap() {
        let method = case["method"].as_str().unwrap();
        let id = case["id"].as_str().unwrap();
        let ok = if case.get("command").is_some() {
            serde_json::from_value::<Command>(case["command"].clone()).is_ok_and(|c| {
                c.valid(method) && serde_json::to_value(c).unwrap() == case["command"]
            })
        } else {
            valid_result(method, id, &case["result"])
        };
        assert_eq!(ok, case["valid"].as_bool().unwrap(), "{}", case["name"]);
    }
}

#[test]
fn credential_negotiation() {
    use crate::dispatch::tool::test_support::echo_tool;
    let mut registry = crate::default_registry();
    let original = registry.methods();
    for method in METHODS {
        assert_eq!(registry.methods(), original);
        registry.register(echo_tool(method, crate::AccessClass::Read));
    }
    assert_eq!(registry.methods().len(), original.len() + METHODS.len());
}

#[cfg(target_os = "linux")]
pub mod local;

#[cfg(target_os = "linux")]
pub mod vault;

#[cfg(target_os = "linux")]
pub mod engine;
