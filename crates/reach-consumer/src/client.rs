use hpke::{kem::X25519HkdfSha256 as K, Deserializable, Kem, Serializable};
use reach_rpc::credential::{local::*, Command, Receipt};
use ring::signature::{Ed25519KeyPair, KeyPair};
use std::{
    fs, io,
    io::Write,
    os::unix::{
        fs::{MetadataExt, OpenOptionsExt},
        net::UnixStream,
    },
    path::Path,
};
use zeroize::Zeroizing;

fn denied() -> io::Error {
    io::ErrorKind::PermissionDenied.into()
}

pub fn generate(path: &Path) -> io::Result<()> {
    let (private, public) = K::gen_keypair();
    use ring::rand::{SecureRandom, SystemRandom};
    let dir = path.parent().ok_or_else(denied)?.canonicalize()?;
    let meta = fs::metadata(&dir)?;
    check(meta.uid() == rustix::process::getuid().as_raw() && meta.mode() & 0o777 == 0o700)?;
    let mut seed = Zeroizing::new([0u8; 32]);
    SystemRandom::new()
        .fill(seed.as_mut())
        .map_err(|_| denied())?;
    let tmp = dir.join(nonce()?);
    let key = Ed25519KeyPair::from_seed_unchecked(seed.as_ref()).map_err(|_| denied())?;
    let mut file = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&tmp)?;
    let created = (|| -> io::Result<()> {
        let mut raw = Zeroizing::new([0u8; 32]);
        private.write_exact(raw.as_mut());
        file.write_all(raw.as_ref())?;
        file.write_all(seed.as_ref())?;
        file.sync_all()?;
        fs::hard_link(&tmp, dir.join(path.file_name().ok_or_else(denied)?))
    })();
    fs::remove_file(tmp)?;
    created?;
    fs::File::open(dir)?.sync_all()?;
    println!(
        "{}",
        serde_json::json!({"recipient":hex(&public.to_bytes()),"proofKey":hex(key.public_key().as_ref())})
    );
    Ok(())
}
pub struct Client {
    dir: std::path::PathBuf,
    config: Enrollment,
    registration: Registration,
    proof: Ed25519KeyPair,
    keys: Zeroizing<Vec<u8>>,
}
impl Client {
    pub fn load(config: &Path, path: &Path) -> io::Result<Self> {
        let config = Enrollment::load(config)?;
        let uid = rustix::process::getuid().as_raw();
        let registration = config
            .consumers
            .iter()
            .find(|c| c.uid == uid)
            .ok_or_else(denied)?
            .clone();
        let executable = fs::metadata("/proc/self/exe")?;
        let expected = fs::metadata(&registration.executable)?;
        check((executable.dev(), executable.ino()) == (expected.dev(), expected.ino()))?;
        let file = fs::symlink_metadata(path)?;
        check(file.is_file() && file.uid() == uid && file.mode() & 0o077 == 0 && file.len() == 64)?;
        let keys = Zeroizing::new(fs::read(path)?);
        check(keys.len() == 64)?;
        let proof = Ed25519KeyPair::from_seed_unchecked(&keys[32..]).map_err(|_| denied())?;
        let private = <K as Kem>::PrivateKey::from_bytes(&keys[..32]).map_err(|_| denied())?;
        check(
            hex(proof.public_key().as_ref()) == registration.proof_key
                && hex(&K::sk_to_pk(&private).to_bytes()) == registration.recipient,
        )?;
        Ok(Self {
            dir: path.parent().ok_or_else(denied)?.to_owned(),
            config,
            registration,
            proof,
            keys,
        })
    }
    pub fn supports(&self, operation: &str, target: &str) -> bool {
        self.registration.operation == operation && self.registration.target == target
    }
    pub fn poll(&self, perform: impl FnOnce(&Command, &[u8]) -> bool) -> io::Result<bool> {
        use reach_rpc::credential::vault::Now;
        let mut store = match crate::store::Store::load(&self.dir) {
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => return Ok(false),
            result => result.ok(),
        };
        if let Some(storage) = store.as_mut() {
            let _ = storage.cleanup(Now::current().ms, false);
        }
        let inventory = store
            .as_ref()
            .filter(|s| s.available())
            .map(|s| Inventory {
                available: true,
                records: s.inventory(Now::current().ms),
            })
            .unwrap_or_default();
        drop(store);
        let socket = UnixStream::connect(&self.config.socket)?;
        peer(&socket, self.config.vault_uid)?;
        let challenge: String = recv(&socket)?;
        check(reach_rpc::credential::hex_size(&challenge, 32))?;
        let msg = format!(
            "reach-consumer-v1:{challenge}:{}",
            self.registration.revision
        );
        send(&socket, &hex(self.proof.sign(msg.as_bytes()).as_ref()))?;
        send(&socket, &inventory)?;
        socket.set_read_timeout(Some(std::time::Duration::from_secs(3)))?;
        let Some(command): Option<Command> = recv(&socket)? else {
            return Ok(false);
        };
        let req = Request {
            method: "credential.deposit".into(),
            command,
        };
        check(self.config.authorize(&req)?.uid == self.registration.uid)?;
        let command = req.command;
        let mut result = Receipt::new(&command.scope.authorization_id, "consumed");
        let s = &command.scope;
        // Reload after IPC so concurrent deletion always wins over a stale inventory.
        let mut store = if s.mode == "once" {
            None
        } else {
            crate::store::Store::load_wait(&self.dir, std::time::Duration::from_secs(5)).ok()
        };
        let scope = record_scope(s, &self.config.gateway_key);
        let now = Now::current().ms;
        let mut secret = if now >= s.use_until {
            None
        } else if s.mode == "reuse" {
            store
                .as_ref()
                .and_then(|storage| storage.reuse(&scope, &command.payload, now).ok())
        } else {
            super::open(&self.keys[..32], &command)
        };
        if s.mode == "save" {
            let saved = secret.as_ref().is_some_and(|bytes| {
                store
                    .as_mut()
                    .is_some_and(|storage| storage.save(&scope, s.retain_until, bytes).is_ok())
            });
            result.retention = if saved {
                "saved"
            } else {
                secret = None;
                "failed"
            }
            .into();
        }
        drop(store);
        let ok = s.use_until > Now::current().ms
            && secret.is_some_and(|bytes| perform(&command, &bytes));
        result.outcome = if ok { "success" } else { "failure" }.into();
        send(&socket, &result)?;
        Ok(true)
    }
}
