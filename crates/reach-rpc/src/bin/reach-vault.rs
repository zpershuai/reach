//! Separately supervised vault service. Runs without Engine or Consumer private keys.
#[cfg(target_os = "linux")]
fn main() {
    if linux::run().is_err() {
        eprintln!("CREDENTIAL_SERVICE_UNAVAILABLE");
        std::process::exit(1)
    }
}
#[cfg(not(target_os = "linux"))]
fn main() {
    std::process::exit(1)
}

#[cfg(target_os = "linux")]
mod linux {
    use reach_rpc::credential::{
        local::*,
        vault::{Now, Vault},
        Receipt,
    };
    use std::{
        fs, io,
        os::unix::{
            fs::{FileTypeExt, MetadataExt, OpenOptionsExt},
            net::{UnixListener, UnixStream},
        },
        path::Path,
        sync::{
            atomic::{AtomicUsize, Ordering},
            Arc, Mutex,
        },
        time::Duration,
    };

    fn serve(socket: UnixStream, config: &Enrollment, state: &Mutex<Vault>) -> io::Result<()> {
        let uid = peer_uid(&socket)?;
        peer(&socket, uid)?;
        if uid == config.engine_uid {
            let epoch = nonce()?;
            let mut owner: Option<String> = None;
            let result = (|| -> io::Result<()> {
                let mut idle = Some(Duration::from_millis(500));
                loop {
                    let LocalRequest::Rpc { request } =
                        recv_frame(&socket, idle, Duration::from_millis(500))?;
                    let consumer = config.authorize(&request)?;
                    let session = request.command.scope.session_id.clone();
                    check(owner.as_ref().is_none_or(|id| id == &session))?;
                    let probe = request.method == "credential.prepare"
                        && request.command.payload.is_empty();
                    let reply = match state.lock().unwrap().exchange(
                        &epoch,
                        request,
                        consumer,
                        Now::current(),
                    ) {
                        Ok(value) => {
                            if !probe {
                                owner = Some(session);
                            }
                            LocalReply::Accepted(value)
                        }
                        Err(_) => LocalReply::Denied,
                    };
                    send(&socket, &reply)?;
                    idle = if owner.is_some() {
                        None
                    } else {
                        Some(Duration::from_secs(5))
                    };
                }
            })();
            if let Some(id) = owner {
                state.lock().unwrap().disconnect(&id, &epoch);
            }
            return result;
        }
        let consumer = config
            .consumers
            .iter()
            .find(|c| c.uid == uid)
            .ok_or(io::ErrorKind::PermissionDenied)?;
        let challenge = nonce()?;
        send(&socket, &challenge)?;
        let proof: String = recv(&socket)?;
        consumer.verify_peer(&socket, &challenge, &proof)?;
        let inventory: Inventory = recv(&socket)?;
        let delivery = {
            let mut state = state.lock().unwrap();
            let now = Now::current();
            state.advertise(&consumer.consumer_id, inventory, now)?;
            state.claim(&consumer.consumer_id, now)
        };
        send(&socket, &delivery)?;
        if let Some(command) = delivery {
            let timeout = state.lock().unwrap().receipt_timeout(&command.scope);
            socket.set_read_timeout(Some(timeout))?;
            let receipt: Receipt = recv(&socket)?;
            state.lock().unwrap().complete(
                &command.scope.authorization_id,
                receipt,
                Now::current(),
            )?;
        }
        Ok(())
    }
    pub fn run() -> io::Result<()> {
        let path = std::env::args_os()
            .nth(1)
            .ok_or(io::ErrorKind::InvalidInput)?;
        let config = Arc::new(Enrollment::load(Path::new(&path))?);
        check(rustix::process::getuid().as_raw() == config.vault_uid)?;
        let path = Path::new(&config.socket);
        // Peers can read the socket directory. Keep the startup lock private to the vault.
        let mut name = path.as_os_str().to_owned();
        name.push(".lock");
        let lock = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .mode(0o600)
            .custom_flags(
                (rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK).bits() as i32,
            )
            .open(name)?;
        let meta = lock.metadata()?;
        check(meta.is_file() && meta.uid() == config.vault_uid && meta.mode() & 0o077 == 0)?;
        lock.try_lock().map_err(|_| io::ErrorKind::AddrInUse)?;
        if let Ok(meta) = fs::symlink_metadata(path) {
            check(meta.file_type().is_socket() && meta.uid() == config.vault_uid)?;
            check(
                matches!(UnixStream::connect(path),Err(e) if e.kind()==io::ErrorKind::ConnectionRefused),
            )?;
            fs::remove_file(path)?;
        }
        rustix::process::umask(rustix::fs::Mode::from_bits_retain(0o117));
        let listener = UnixListener::bind(path)?;
        let vault = Vault::new(config.gateway_key.clone())
            .with_desktop_test_engine(std::env::var("REACH_DESKTOP_TEST_ENGINE").ok());
        let state = Arc::new(Mutex::new(vault));
        let sweeper = state.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_millis(250));
            sweeper.lock().unwrap().sweep(Now::current());
        });
        struct Slot(Arc<AtomicUsize>);
        impl Drop for Slot {
            fn drop(&mut self) {
                self.0.fetch_sub(1, Ordering::Relaxed);
            }
        }
        let slots: std::collections::HashMap<_, _> = config
            .consumers
            .iter()
            .map(|c| (c.uid, (Arc::new(AtomicUsize::new(0)), 2)))
            .chain([(config.engine_uid, (Arc::new(AtomicUsize::new(0)), 16))])
            .collect();
        for socket in listener.incoming() {
            let Ok(socket) = socket else {
                std::thread::sleep(Duration::from_millis(50));
                continue;
            };
            let Ok(uid) = peer_uid(&socket) else {
                continue;
            };
            let Some((workers, limit)) = slots.get(&uid) else {
                continue;
            };
            if workers.load(Ordering::Relaxed) >= *limit {
                continue;
            }
            workers.fetch_add(1, Ordering::Relaxed);
            let slot = Slot(workers.clone());
            let (config, state) = (config.clone(), state.clone());
            let _ = std::thread::Builder::new().spawn(move || {
                let _slot = slot;
                let _ = serve(socket, &config, &state);
            });
        }
        Ok(())
    }
}
