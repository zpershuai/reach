//! Linux v1 enrollment and length-delimited IPC. No privileged file is writable by a participant.
use super::{hex_size, identifier, unhex, Command};
use ring::signature::{UnparsedPublicKey, ED25519};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Read, Write},
    os::unix::{fs::MetadataExt, net::UnixStream},
    path::Path,
    time::{Duration, Instant},
};

/// Persistent identity excludes per-request data and is namespaced by the pinned authority.
pub fn record_scope(s: &super::Binding, gateway_key: &str) -> String {
    hex(&Sha256::digest(
        serde_json::json!([
            "reach-record-v1",
            gateway_key,
            s.engine_id,
            s.principal_id,
            s.policy_revision,
            s.approver_id,
            s.consumer_id,
            s.revision,
            s.key_id,
            s.operation,
            s.target
        ])
        .to_string()
        .as_bytes(),
    ))
}

#[derive(Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct Inventory {
    pub available: bool,
    pub records: Vec<(String, String, u64)>,
}
impl Inventory {
    pub fn find(&self, scope: &str, now: u64) -> Option<&str> {
        if !self.available {
            return None;
        }
        self.records
            .iter()
            .find(|(id, _, expiry)| id == scope && *expiry > now)
            .map(|(_, generation, _)| generation.as_str())
    }
}

pub const MAX_FRAME: usize = 16384;
fn invalid() -> io::Error {
    io::ErrorKind::PermissionDenied.into()
}
pub fn check(ok: bool) -> io::Result<()> {
    if ok {
        Ok(())
    } else {
        Err(invalid())
    }
}
pub fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        write!(&mut s, "{b:02x}").unwrap();
    }
    s
}
pub fn nonce() -> io::Result<String> {
    use ring::rand::{SecureRandom, SystemRandom};
    let mut raw = [0; 32];
    SystemRandom::new().fill(&mut raw).map_err(|_| invalid())?;
    Ok(hex(&raw))
}
/// Linux reports pid 0 when the peer is outside this PID namespace.
/// Use the kernel's raw ucred layout: rustix::Pid requires a nonzero value.
pub fn peer_uid(stream: &UnixStream) -> io::Result<u32> {
    use std::os::fd::AsRawFd;
    let mut cred = libc::ucred {
        pid: 0,
        uid: u32::MAX,
        gid: u32::MAX,
    };
    let size = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    let mut len = size;
    // SAFETY: stream owns the live fd, and both output buffers are valid
    // for their declared sizes for the duration of this synchronous call.
    let rc = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            std::ptr::from_mut(&mut cred).cast(),
            &mut len,
        )
    };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }
    check(len == size && cred.uid != u32::MAX)?;
    Ok(cred.uid)
}
pub fn peer(stream: &UnixStream, uid: u32) -> io::Result<()> {
    check(peer_uid(stream)? == uid)?;
    stream.set_read_timeout(Some(Duration::from_millis(500)))?;
    stream.set_write_timeout(Some(Duration::from_millis(500)))
}
pub fn send<T: Serialize>(mut stream: &UnixStream, value: &T) -> io::Result<()> {
    let data = serde_json::to_vec(value)?;
    check(data.len() <= MAX_FRAME)?;
    stream.write_all(&(data.len() as u32).to_be_bytes())?;
    stream.write_all(&data)
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub enum LocalReply {
    Accepted(serde_json::Value),
    Denied,
}

fn read_until(mut stream: &UnixStream, mut bytes: &mut [u8], deadline: Instant) -> io::Result<()> {
    while !bytes.is_empty() {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(io::ErrorKind::TimedOut.into());
        }
        stream.set_read_timeout(Some(left))?;
        let n = stream.read(bytes)?;
        if n == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        bytes = &mut bytes[n..];
    }
    Ok(())
}
pub fn recv<T: DeserializeOwned>(stream: &UnixStream) -> io::Result<T> {
    let budget = stream.read_timeout()?.unwrap_or(Duration::from_millis(500));
    recv_frame(stream, Some(budget), budget)
}
/// Idle time between messages is separate from the deadline for completing a frame.
pub fn recv_frame<T: DeserializeOwned>(
    mut stream: &UnixStream,
    idle: Option<Duration>,
    budget: Duration,
) -> io::Result<T> {
    let mut size = [0; 4];
    stream.set_read_timeout(idle)?;
    let start = Instant::now();
    stream.read_exact(&mut size[..1])?;
    let deadline = if idle == Some(budget) {
        start
    } else {
        Instant::now()
    } + budget;
    read_until(stream, &mut size[1..], deadline)?;
    let len = u32::from_be_bytes(size) as usize;
    check((1..=MAX_FRAME).contains(&len))?;
    let mut data = vec![0; len];
    read_until(stream, &mut data, deadline)?;
    stream.set_read_timeout(Some(budget))?;
    Ok(serde_json::from_slice(&data)?)
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Registration {
    pub consumer_id: String,
    pub uid: u32,
    pub executable: String,
    pub revision: String,
    pub recipient: String,
    pub proof_key: String,
    pub operation: String,
    pub target: String,
}
#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Enrollment {
    pub version: u8,
    pub engine_id: String,
    pub engine_uid: u32,
    pub vault_uid: u32,
    pub socket: String,
    pub gateway_key: String,
    pub consumers: Vec<Registration>,
}
#[cfg_attr(test, derive(Clone))]
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub method: String,
    pub command: Command,
}

fn protected(path: &Path, owner: u32, dir: bool) -> io::Result<()> {
    let meta = fs::symlink_metadata(path)?;
    check(
        meta.uid() == owner
            && meta.mode() & 0o022 == 0
            && if dir { meta.is_dir() } else { meta.is_file() },
    )
}
fn trusted_path(path: &Path) -> io::Result<fs::File> {
    use rustix::fs::{openat, Mode, OFlags};
    check(path.is_absolute())?;
    let mut file = fs::File::open("/")?;
    let mut parts = path.components().skip(1).peekable();
    while let Some(part) = parts.next() {
        let std::path::Component::Normal(name) = part else {
            return Err(invalid());
        };
        let mut flags = OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK;
        flags |= if parts.peek().is_some() {
            OFlags::DIRECTORY | OFlags::PATH
        } else {
            OFlags::RDONLY
        };
        file = openat(&file, name, flags, Mode::empty())?.into();
        let m = file.metadata()?;
        check(
            m.uid() == 0
                && m.mode() & 0o022 == 0
                && if parts.peek().is_some() {
                    m.is_dir()
                } else {
                    m.is_file()
                },
        )?;
    }
    check(file.metadata()?.is_file())?;
    Ok(file)
}

impl Registration {
    pub fn key_id(&self) -> String {
        hex(&Sha256::digest(unhex(&self.recipient).unwrap_or_default()))
    }
    pub fn verify_binary(&self) -> io::Result<()> {
        let path = Path::new(&self.executable);
        use std::{
            collections::HashMap,
            sync::{LazyLock, Mutex},
        };
        type Identity = (u64, u64, u64, i64, i64);
        static VERIFIED: LazyLock<Mutex<HashMap<String, (Identity, String)>>> =
            LazyLock::new(Default::default);
        let mut file = trusted_path(path)?;
        let identity = |m: fs::Metadata| (m.dev(), m.ino(), m.len(), m.ctime(), m.ctime_nsec());
        let meta = file.metadata()?;
        check(meta.mode() & 0o6000 == 0 && meta.mode() & 0o111 != 0)?;
        let stamp = identity(meta);
        if VERIFIED
            .lock()
            .unwrap()
            .get(&self.executable)
            .is_some_and(|(id, rev)| *id == stamp && *rev == self.revision)
        {
            return Ok(());
        }
        let mut hash = ring::digest::Context::new(&ring::digest::SHA256);
        let mut buf = [0; 32768];
        loop {
            let n = file.read(&mut buf)?;
            if n == 0 {
                break;
            }
            hash.update(&buf[..n]);
        }
        check(hex(hash.finish().as_ref()) == self.revision && identity(file.metadata()?) == stamp)?;
        VERIFIED
            .lock()
            .unwrap()
            .insert(self.executable.clone(), (stamp, self.revision.clone()));
        Ok(())
    }
    pub fn verify_peer(
        &self,
        socket: &UnixStream,
        challenge: &str,
        signature: &str,
    ) -> io::Result<()> {
        peer(socket, self.uid)?;
        check(hex_size(challenge, 32) && hex_size(signature, 64))?;
        let key = unhex(&self.proof_key).ok_or_else(invalid)?;
        let data = format!("reach-consumer-v1:{challenge}:{}", self.revision);
        UnparsedPublicKey::new(&ED25519, key)
            .verify(data.as_bytes(), &unhex(signature).ok_or_else(invalid)?)
            .map_err(|_| invalid())?;
        self.verify_binary()
    }
}
impl Enrollment {
    pub fn load(path: &Path) -> io::Result<Self> {
        let mut data = Vec::new();
        trusted_path(path)?.take(65537).read_to_end(&mut data)?;
        check(data.len() <= 65536)?;
        let config: Self = serde_json::from_slice(&data)?;
        config.validate()?;
        for c in &config.consumers {
            c.verify_binary()?;
        }
        let socket = Path::new(&config.socket);
        let parent = socket.parent().ok_or_else(invalid)?;
        check(
            socket.is_absolute()
                && socket.file_name().is_some()
                && socket.components().all(|c| {
                    matches!(
                        c,
                        std::path::Component::RootDir | std::path::Component::Normal(_)
                    )
                }),
        )?;
        protected(parent, config.vault_uid, true)?;
        for ancestor in parent.ancestors().skip(1) {
            protected(ancestor, 0, true)?;
        }
        Ok(config)
    }
    fn validate(&self) -> io::Result<()> {
        use std::collections::HashSet;
        let mut ids = HashSet::from([0, u32::MAX, 65534]);
        let mut names = HashSet::new();
        let mut keys = HashSet::new();
        check(
            self.version == 1
                && identifier(&self.engine_id, 128)
                && ids.insert(self.engine_uid)
                && ids.insert(self.vault_uid)
                && hex_size(&self.gateway_key, 32)
                && keys.insert(&self.gateway_key)
                && (1..=32).contains(&self.consumers.len()),
        )?;
        for c in &self.consumers {
            check(
                ids.insert(c.uid)
                    && names.insert(&c.consumer_id)
                    && identifier(&c.consumer_id, 128)
                    && hex_size(&c.revision, 32)
                    && hex_size(&c.recipient, 32)
                    && hex_size(&c.proof_key, 32)
                    && keys.insert(&c.proof_key)
                    && keys.insert(&c.recipient)
                    && identifier(&c.operation, 128)
                    && identifier(&c.target, 512),
            )?;
        }
        Ok(())
    }
    pub fn authorize(&self, req: &Request) -> io::Result<&Registration> {
        let s = &req.command.scope;
        check(
            s.engine_id == self.engine_id
                && req.command.valid(&req.method)
                && req
                    .command
                    .verify(&req.method, &unhex(&self.gateway_key).ok_or_else(invalid)?),
        )?;
        self.consumers
            .iter()
            .find(|c| {
                c.consumer_id == s.consumer_id
                    && c.revision == s.revision
                    && c.key_id() == s.key_id
                    && c.operation == s.operation
                    && c.target == s.target
            })
            .ok_or_else(invalid)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::signature::{Ed25519KeyPair, KeyPair};
    use std::os::unix::fs::PermissionsExt;
    fn fixture() -> Enrollment {
        Enrollment {
            version: 1,
            engine_id: "engine-a".into(),
            engine_uid: 12001,
            vault_uid: 12002,
            socket: "/run/reach-example/vault.sock".into(),
            gateway_key: "01".repeat(32),
            consumers: vec![Registration {
                consumer_id: "synthetic".into(),
                uid: 12003,
                executable: "/usr/bin/true".into(),
                revision: "02".repeat(32),
                recipient: "03".repeat(32),
                proof_key: "04".repeat(32),
                operation: "login".into(),
                target: "https://login.example.test/".into(),
            }],
        }
    }
    #[test]
    fn roles_and_files() {
        let mut conf = fixture();
        conf.validate().unwrap();
        conf.consumers[0].uid = conf.engine_uid;
        assert!(conf.validate().is_err());
        conf.consumers[0].uid = conf.vault_uid;
        assert!(conf.validate().is_err());
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config");
        fs::write(&path, b"{}").unwrap();
        let uid = rustix::process::getuid().as_raw();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        protected(&path, uid, false).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o622)).unwrap();
        assert!(protected(&path, uid, false).is_err());
        let link = dir.path().join("link");
        std::os::unix::fs::symlink(path, &link).unwrap();
        assert!(protected(&link, uid, false).is_err());
    }
    #[test]
    fn partial_frame_has_a_deadline_even_on_an_idle_channel() {
        let (a, mut b) = UnixStream::pair().unwrap();
        b.write_all(&[0]).unwrap();
        let error = recv_frame::<String>(&a, None, Duration::from_millis(25)).unwrap_err();
        assert!(matches!(
            error.kind(),
            io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
        ));
    }
    #[test]
    #[ignore = "scripts/test-credential-linux.sh supplies a listener outside this PID namespace"]
    fn authenticates_peer_in_another_pid_namespace() {
        let expected = std::env::var("REACH_TEST_PEER_UID")
            .unwrap()
            .parse()
            .unwrap();
        let socket = UnixStream::connect("/tmp/peer.sock").unwrap();
        assert_eq!(peer_uid(&socket).unwrap(), expected);
        peer(&socket, expected).unwrap();
        assert!(peer(&socket, expected ^ 1).is_err());
    }

    #[test]
    fn bounded_authenticated_channel() {
        let (a, b) = UnixStream::pair().unwrap();
        let uid = rustix::process::getuid().as_raw();
        peer(&a, uid).unwrap();
        assert!(peer(&a, uid + 1).is_err());
        let challenge = nonce().unwrap();
        send(&a, &challenge).unwrap();
        assert_eq!(recv::<String>(&b).unwrap(), challenge);
        assert!(send(&a, &"a".repeat(MAX_FRAME)).is_err());
        let mut c = fixture().consumers.remove(0);
        let signer = Ed25519KeyPair::from_seed_unchecked(&[1; 32]).unwrap();
        c.uid = uid;
        c.proof_key = hex(signer.public_key().as_ref());
        let path = Path::new(&c.executable);
        if path.exists() && trusted_path(path).is_ok() {
            c.revision = hex(&Sha256::digest(fs::read(path).unwrap()));
            let data = format!("reach-consumer-v1:{challenge}:{}", c.revision);
            let proof = hex(signer.sign(data.as_bytes()).as_ref());
            c.verify_peer(&a, &challenge, &proof).unwrap();
            assert!(c.verify_peer(&a, &nonce().unwrap(), &proof).is_err());
            c.revision = "aa".repeat(32);
            assert!(c.verify_binary().is_err());
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, tag = "type", rename_all = "camelCase")]
pub enum LocalRequest {
    Rpc { request: Request },
}

#[test]
fn saved_scope_is_exact_but_independent_of_session() {
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../fixtures/credential-envelope.json"
    ))
    .unwrap();
    let mut binding: super::Binding =
        serde_json::from_value(fixture["command"]["scope"].clone()).unwrap();
    let key = nonce().unwrap();
    let scope = record_scope(&binding, &key);
    let id = nonce().unwrap();
    let inventory = Inventory {
        available: true,
        records: vec![(scope.clone(), id.clone(), 1000)],
    };
    binding.session_id = "fresh".into();
    assert_eq!(
        inventory.find(&record_scope(&binding, &key), 999),
        Some(id.as_str())
    );
    assert_eq!(inventory.find(&scope, 1000), None);
    assert_eq!(inventory.find(&record_scope(&binding, "other"), 1), None);
    binding.approver_id += 1;
    assert_eq!(inventory.find(&record_scope(&binding, &key), 1), None);
    binding.approver_id -= 1;
    binding.target = "https://other.example.test/".into();
    assert_eq!(inventory.find(&record_scope(&binding, &key), 1), None);
}
