//! Secret Service for a dedicated Consumer account. The disk index contains only
//! opaque generation ids, hashed scopes and deadlines, including deletion markers.
use reach_rpc::credential::{
    hex_size,
    local::{check, hex, nonce},
    unhex,
};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::unix::{
        fs::{MetadataExt, OpenOptionsExt},
        net::UnixStream,
    },
    path::{Path, PathBuf},
    process::{Command, Stdio},
};
use zeroize::Zeroizing;

fn denied() -> io::Error {
    io::ErrorKind::PermissionDenied.into()
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields)]
struct Record {
    scope: String,
    generation: String,
    expires: u64,
}

pub struct Store {
    dir: PathBuf,
    lock: File,
    records: Vec<Record>,
    bus: Option<String>,
}

impl Store {
    pub fn load(dir: &Path) -> io::Result<Self> {
        Self::load_wait(dir, std::time::Duration::from_millis(250))
    }
    pub fn load_wait(dir: &Path, budget: std::time::Duration) -> io::Result<Self> {
        let uid = rustix::process::getuid().as_raw();
        let meta = fs::symlink_metadata(dir)?;
        check(
            dir.is_absolute()
                && dir.canonicalize()? == dir
                && meta.is_dir()
                && meta.uid() == uid
                && meta.mode() & 0o077 == 0,
        )?;
        let lock = File::open(dir)?;
        let start = std::time::Instant::now();
        loop {
            match lock.try_lock() {
                Ok(()) => break,
                Err(fs::TryLockError::Error(err)) => return Err(err),
                Err(fs::TryLockError::WouldBlock) if start.elapsed() >= budget => {
                    return Err(io::ErrorKind::WouldBlock.into())
                }
                Err(fs::TryLockError::WouldBlock) => {
                    std::thread::sleep(std::time::Duration::from_millis(10))
                }
            }
        }
        let path = dir.join("generations.json");
        let records: Vec<Record> = match fs::read(path) {
            Ok(data) => serde_json::from_slice(&data)?,
            Err(err) if err.kind() == io::ErrorKind::NotFound => vec![],
            Err(err) => return Err(err),
        };
        check(
            records.len() <= 64
                && records
                    .iter()
                    .all(|r| hex_size(&r.generation, 32) && hex_size(&r.scope, 32)),
        )?;
        let bus = Self::private_bus(uid).ok();
        Ok(Self {
            dir: dir.to_owned(),
            lock,
            records,
            bus,
        })
    }
    fn private_bus(uid: u32) -> io::Result<String> {
        let bus = std::env::var("DBUS_SESSION_BUS_ADDRESS").map_err(|_| denied())?;
        let path = Path::new(bus.strip_prefix("unix:path=").ok_or_else(denied)?);
        check(
            !bus.contains([',', ';', '%']) && path.is_absolute() && path.canonicalize()? == path,
        )?;
        let meta = fs::metadata(path.parent().ok_or_else(denied)?)?;
        check(meta.uid() == uid && meta.mode() & 0o077 == 0 && fs::metadata(path)?.uid() == uid)?;
        let socket = UnixStream::connect(path)?;
        check(rustix::net::sockopt::socket_peercred(&socket)?.uid.as_raw() == uid)?;
        Ok(bus)
    }
    fn run(&self, program: &str, args: &[&str], input: &[u8]) -> io::Result<Zeroizing<Vec<u8>>> {
        let mut process = Command::new("/usr/bin/timeout")
            .env_clear()
            .env(
                "DBUS_SESSION_BUS_ADDRESS",
                self.bus.as_ref().ok_or_else(denied)?,
            )
            .env("LANG", "C")
            .args(["-k", "1", "2", program])
            .args(args)
            .stdin(Stdio::piped())
            .stderr(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()?;
        let write = process.stdin.take().ok_or_else(denied)?.write_all(input);
        let mut bytes = Zeroizing::new(Vec::with_capacity(8193));
        let read = process
            .stdout
            .take()
            .ok_or_else(denied)?
            .take(8193)
            .read_to_end(&mut bytes);
        let status = process.wait()?;
        write?;
        check(read? <= 8192 && status.success())?;
        Ok(bytes)
    }
    pub fn available(&self) -> bool {
        self.run(
            "/usr/bin/gdbus",
            &[
                "call",
                "--session",
                "--dest",
                "org.freedesktop.secrets",
                "--object-path",
                "/org/freedesktop/secrets/aliases/default",
                "--method",
                "org.freedesktop.DBus.Properties.Get",
                "org.freedesktop.Secret.Collection",
                "Locked",
            ],
            &[],
        )
        .is_ok_and(|v| v.as_slice() == b"(<false>,)\n")
    }
    /// Persist revocation before any backend call. Process one marker per poll
    /// so unavailable storage cannot create an unbounded cleanup backlog.
    pub fn cleanup(&mut self, now: u64, revoke_all: bool) -> io::Result<bool> {
        let mut changed = false;
        for record in &mut self.records {
            if record.expires != 0 && (revoke_all || record.expires <= now) {
                record.expires = 0;
                changed = true;
            }
        }
        if changed {
            self.persist()?;
        }
        let Some(index) = self.records.iter().position(|r| r.expires == 0) else {
            return Ok(true);
        };
        check(self.available())?;
        let id = &self.records[index].generation;
        // A previous attempt may already have deleted the item before a crash.
        let _ = self.run(
            "/usr/bin/secret-tool",
            &["clear", "reach-generation", id],
            &[],
        );
        let query = format!("{{'reach-generation': '{id}'}}");
        let remaining = self.run(
            "/usr/bin/gdbus",
            &[
                "call",
                "--session",
                "--dest",
                "org.freedesktop.secrets",
                "--object-path",
                "/org/freedesktop/secrets",
                "--method",
                "org.freedesktop.Secret.Service.SearchItems",
                &query,
            ],
            &[],
        )?;
        check(remaining.as_slice() == b"(@ao [], @ao [])\n")?;
        self.records.remove(index);
        self.persist()?;
        Ok(!self.records.iter().any(|r| r.expires == 0))
    }
    fn persist(&self) -> io::Result<()> {
        let tmp = self.dir.join(nonce()?);
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)?;
        let result = (|| {
            serde_json::to_writer(&mut file, &self.records)?;
            file.sync_all()?;
            fs::rename(&tmp, self.dir.join("generations.json"))?;
            self.lock.sync_all()
        })();
        if result.is_err() {
            let _ = fs::remove_file(tmp);
        }
        result
    }
    pub fn inventory(&self, now: u64) -> Vec<(String, String, u64)> {
        self.records
            .iter()
            .filter(|r| r.expires > now)
            .map(|r| (r.scope.clone(), r.generation.clone(), r.expires))
            .collect()
    }
    pub fn save(&mut self, scope: &str, expires: u64, secret: &[u8]) -> io::Result<()> {
        check(
            expires > 0
                && hex_size(scope, 32)
                && self.available()
                && self.records.len() < 64
                && (1..=4096).contains(&secret.len()),
        )?;
        let generation = nonce()?;
        // Journal the new id as unusable before handing any secret to the backend.
        self.records.push(Record {
            scope: scope.to_owned(),
            generation: generation.clone(),
            expires: 0,
        });
        self.persist()?;
        let input = Zeroizing::new(hex(secret));
        self.run(
            "/usr/bin/secret-tool",
            &["store", "--label=Reach", "reach-generation", &generation],
            input.as_bytes(),
        )?;
        check(self.read(&generation)?.as_slice() == secret)?;
        for r in &mut self.records {
            if r.scope == scope {
                r.expires = if r.generation == generation {
                    expires
                } else {
                    0
                };
            }
        }
        self.persist()
    }
    fn read(&self, generation: &str) -> io::Result<Zeroizing<Vec<u8>>> {
        let data = self.run(
            "/usr/bin/secret-tool",
            &["lookup", "reach-generation", generation],
            &[],
        )?;
        let bytes = Zeroizing::new(
            unhex(std::str::from_utf8(&data).map_err(|_| denied())?).ok_or_else(denied)?,
        );
        check((1..=4096).contains(&bytes.len()))?;
        Ok(bytes)
    }
    pub fn reuse(&self, scope: &str, generation: &str, now: u64) -> io::Result<Zeroizing<Vec<u8>>> {
        check(
            self.records
                .iter()
                .any(|r| r.scope == scope && r.generation == generation && r.expires > now)
                && self.available(),
        )?;
        self.read(generation)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[ignore = "scripts/test-credential-store.sh supplies an isolated keyring"]
    fn isolated_store() {
        let dir = PathBuf::from(std::env::var_os("REACH_FIXTURE_DIR").unwrap());
        assert_eq!(
            std::env::var("DBUS_SESSION_BUS_ADDRESS").unwrap(),
            format!("unix:path={}/bus", dir.display())
        );
        let mut store = Store::load(&dir).unwrap();
        let scope = nonce().unwrap();
        let secret = b"test-value\n\0";
        assert!(store.available());
        store.save(&scope, 1000, secret).unwrap();
        let id = store.inventory(1)[0].1.clone();
        drop(store);
        let mut store = Store::load(&dir).unwrap();
        assert_eq!(&**store.reuse(&scope, &id, 100).unwrap(), secret);
        assert!(store.reuse(&nonce().unwrap(), &id, 100).is_err());
        assert!(store.reuse(&scope, &id, 1000).is_err());
        assert!(Store::load(&dir).is_err());
        store.save(&scope, 2000, b"replacement").unwrap();
        assert!(store.reuse(&scope, &id, 10).is_err());
        assert!(store.cleanup(10, false).unwrap());
        assert!(store.read(&id).is_err());
        let id = store.inventory(100)[0].1.clone();
        let old_bus = store.bus.take();
        assert!(store.cleanup(100, true).is_err());
        store.bus = old_bus;
        assert!(store.reuse(&scope, &id, 100).is_err());
        drop(store);
        let mut store = Store::load(&dir).unwrap();
        assert!(store.inventory(100).is_empty());
        assert!(store.cleanup(100, false).unwrap());
        assert!(store.read(&id).is_err());
        store.save(&scope, 1000, secret).unwrap();
        assert!(store.cleanup(1000, false).unwrap());
        assert!(store.inventory(100).is_empty());
        store.save(&scope, 3000, secret).unwrap();
        let id = store.inventory(100)[0].1.clone();
        let index = fs::read_to_string(dir.join("generations.json")).unwrap();
        assert!(!index.contains("test-value") && !index.contains(&hex(secret)));
        store
            .run(
                "/usr/bin/gdbus",
                &[
                    "call",
                    "--session",
                    "--dest",
                    "org.freedesktop.secrets",
                    "--object-path",
                    "/org/freedesktop/secrets",
                    "--method",
                    "org.freedesktop.Secret.Service.Lock",
                    "['/org/freedesktop/secrets/aliases/default']",
                ],
                &[],
            )
            .unwrap();
        assert!(!store.available());
        assert!(store.reuse(&scope, &id, 100).is_err());
        assert!(store.save(&scope, 2000, secret).is_err());
        store.bus = None;
        assert!(!store.available());
        assert!(store.save(&scope, 2000, secret).is_err());
        assert_eq!(
            index,
            fs::read_to_string(dir.join("generations.json")).unwrap()
        );
    }
}
