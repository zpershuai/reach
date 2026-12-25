//! Private recipient operations. Never linked into the Engine.
use hpke::{
    aead::AesGcm256, kdf::HkdfSha256, kem::X25519HkdfSha256 as K, Deserializable, Kem, OpModeR,
};
use reach_rpc::credential::{unhex, Command};
use zeroize::Zeroizing;

pub fn open(key: &[u8], command: &Command) -> Option<Zeroizing<Vec<u8>>> {
    if !(98..=8288).contains(&command.payload.len()) {
        return None;
    }
    let envelope = unhex(&command.payload)?;
    let private = <K as Kem>::PrivateKey::from_bytes(key).ok()?;
    let enc = <K as Kem>::EncappedKey::from_bytes(&envelope[..32]).ok()?;
    hpke::single_shot_open::<AesGcm256, HkdfSha256, K>(
        &OpModeR::Base,
        &private,
        &enc,
        b"reach-vault-v1",
        &envelope[32..],
        command.scope.context().as_bytes(),
    )
    .ok()
    .map(Zeroizing::new)
}

#[test]
fn web_crypto_to_consumer() {
    let fixture: serde_json::Value =
        serde_json::from_str(include_str!("../../../fixtures/credential-envelope.json")).unwrap();
    let command: Command = serde_json::from_value(fixture["command"].clone()).unwrap();
    let public = unhex(fixture["gatewaySigner"].as_str().unwrap()).unwrap();
    assert!(command.verify("credential.deposit", &public));
    assert!(!command.verify("credential.invoke", &public));
    assert_eq!(open(&[7; 32], &command).unwrap().as_slice(), b"synthetic");
    for field in ["keyId", "target", "authorizationId"] {
        let mut changed = fixture["command"].clone();
        changed["scope"][field] = serde_json::json!("0".repeat(64));
        let altered: Command = serde_json::from_value(changed).unwrap();
        assert!(!altered.verify("credential.deposit", &public));
        assert!(open(&[7; 32], &altered).is_none());
    }
}

#[cfg(target_os = "linux")]
pub mod client;
#[cfg(target_os = "linux")]
pub mod store;
