use super::*;
use crate::GatewayConfig;
use rustix::fs::{renameat, unlinkat};
use std::{io::Write, sync::mpsc::Receiver};

struct Remote {
    gateway: GatewayConfig,
    agent: ureq::Agent,
}
impl Remote {
    fn new(gateway: GatewayConfig) -> Self {
        let agent = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(8)))
            .max_redirects(0)
            .http_status_as_error(false)
            .build()
            .new_agent();
        Self { gateway, agent }
    }
    fn post(&self, path: &str, body: &impl Serialize) -> Option<(u16, Vec<u8>)> {
        let token = self.gateway.engine_token.as_ref()?;
        let input = serde_json::to_vec(body).ok()?;
        if input.len() > 65536 {
            return None;
        }
        let mut response = self
            .agent
            .post(format!("{}/engine/skills/{path}", self.gateway.base_url))
            .header("Authorization", format!("Bearer {token}"))
            .header("Content-Type", "application/json")
            .send(input.as_slice())
            .ok()?;
        let status = response.status().as_u16();
        if status != 200 && status != 409 {
            return None;
        }
        Some((
            status,
            response
                .body_mut()
                .with_config()
                .limit(65536)
                .read_to_vec()
                .ok()?,
        ))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Bundle {
    files: Vec<FileEntry>,
}

impl Device {
    // An entire small immutable package fits in a single file. Rename commits it.
    fn install(&self, name: &str, revision: &str, bytes: &[u8]) -> Option<()> {
        let mut bundle: Bundle = serde_json::from_slice(bytes).ok()?;
        let entry = package(Source::Managed, &mut bundle.files)?;
        if entry.name != name || entry.revision != revision {
            return None;
        }
        let payload = serde_json::to_vec(&bundle.files).ok()?;
        if payload.len() > 65536 {
            return None;
        }
        let root = self.managed.as_ref()?;
        let tmp = format!(".staging-{}", uuid::Uuid::new_v4());
        let mut f = File::from(
            openat(
                root,
                tmp.as_str(),
                OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC | OFlags::NOFOLLOW,
                Mode::from_raw_mode(0o600),
            )
            .ok()?,
        );
        if f.write_all(&payload).and_then(|_| f.sync_all()).is_err()
            || renameat(root, tmp.as_str(), root, format!("{name}.json")).is_err()
        {
            let _ = unlinkat(root, tmp.as_str(), AtFlags::empty());
            return None;
        }
        Some(())
    }
    fn reconcile(
        &self,
        plan: &Plan,
        mut fetch: impl FnMut(Download) -> Option<Vec<u8>>,
        stop: &Receiver<()>,
    ) -> Option<()> {
        let Some(root) = &self.managed else {
            return plan
                .targets
                .iter()
                .all(|target| target.revision.is_none())
                .then_some(());
        };
        // Never leave an unrelated removal waiting behind a failing download.
        let mut targets: Vec<_> = plan.targets.iter().collect();
        targets.sort_by_key(|target| target.revision.is_some());
        for t in targets {
            if !matches!(stop.try_recv(), Err(std::sync::mpsc::TryRecvError::Empty)) {
                return None;
            }
            if let Some(r) = &t.revision {
                if self
                    .load(Source::Managed, &t.name)
                    .is_some_and(|(s, _)| s.revision == *r)
                {
                    continue;
                }
                let data = fetch(Download {
                    generation: plan.generation,
                    name: t.name.clone(),
                    revision: r.clone(),
                })?;
                self.install(&t.name, r, &data)?;
            } else {
                match unlinkat(root, format!("{}.json", t.name), AtFlags::empty()) {
                    Ok(()) | Err(rustix::io::Errno::NOENT) => {}
                    Err(_) => return None,
                }
            }
        }
        Some(())
    }
}
#[derive(Default)]
struct State {
    sequence: u64,
    applied: u64,
    error: Option<String>,
}
impl State {
    fn exchange(&mut self, device: &Device, remote: &Remote, rx: &Receiver<()>) -> Option<()> {
        for _ in 0..3 {
            let mut report = device.report(self.sequence, self.applied);
            if let Some(e) = &self.error {
                report.errors.push(e.clone())
            }
            let (status, data) = remote.post("sync", &report)?;
            if status == 409 {
                self.sequence =
                    serde_json::from_slice::<Value>(&data).ok()?["sequence"].as_u64()?;
                continue;
            }
            let plan = Plan::parse(&data)?;
            if plan.sequence != self.sequence.checked_add(1)? {
                return None;
            }
            self.sequence = plan.sequence;
            let current = plan.targets.iter().all(|t| {
                report
                    .skills
                    .iter()
                    .find(|s| s.source == Source::Managed && s.name == t.name)
                    .map(|s| &s.revision)
                    == t.revision.as_ref()
            });
            if plan.generation == self.applied && current && self.error.is_none() {
                return Some(());
            }
            let ok = device
                .reconcile(
                    &plan,
                    |req| {
                        let (status, data) = remote.post("package", &req)?;
                        (status == 200).then_some(data)
                    },
                    rx,
                )
                .is_some();
            device.refresh();
            if !ok {
                self.error = Some(
                    if device.managed.is_none() {
                        "MANAGED_DISABLED"
                    } else {
                        "INSTALL_FAILED"
                    }
                    .into(),
                );
                let mut failure = device.report(self.sequence, self.applied);
                failure.errors.push(self.error.clone()?);
                if let Some((200, ack)) = remote.post("sync", &failure) {
                    self.sequence = Plan::parse(&ack)?.sequence;
                }
                return None;
            }
            self.error = None;
            self.applied = plan.generation;
        }
        None
    }
}
pub(super) fn run(device: Arc<Device>, gateway: GatewayConfig, rx: Receiver<()>) {
    if let Some(root) = &device.managed {
        for name in names(root, 256).unwrap_or_default() {
            if name
                .strip_prefix(".staging-")
                .is_some_and(|s| uuid::Uuid::parse_str(s).is_ok())
            {
                let _ = unlinkat(root, name.as_str(), AtFlags::empty());
            }
        }
    }
    let remote = Remote::new(gateway);
    let mut state = State::default();
    let mut next = Instant::now();
    let mut backoff = 5;
    loop {
        device.refresh();
        if remote.gateway.engine_token.is_some() && Instant::now() >= next {
            let delay = if state.exchange(&device, &remote, &rx).is_some() {
                backoff = 5;
                60 + u64::from(uuid::Uuid::new_v4().as_bytes()[0] % 6)
            } else {
                backoff = (backoff * 2).min(300);
                backoff
            };
            next = Instant::now() + Duration::from_secs(delay);
        }
        if !matches!(
            rx.recv_timeout(Duration::from_secs(5)),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
        ) {
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn local_only_acknowledges_removals_without_downloading() {
        let dir = tempfile::tempdir().unwrap();
        let device = Device::new(Roots {
            local: Some(dir.path().to_owned()),
            managed: None,
        })
        .unwrap();
        let (_stop, rx) = std::sync::mpsc::channel();
        let mut plan = Plan {
            sequence: 1,
            generation: 2,
            targets: vec![Target {
                name: "report".into(),
                revision: None,
            }],
        };
        let apply = |p: &Plan| device.reconcile(p, |_| panic!("unexpected download"), &rx);
        assert!(apply(&plan).is_some());
        plan.targets.push(Target {
            name: "other".into(),
            revision: Some("a".repeat(64)),
        });
        assert!(apply(&plan).is_none());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    #[test]
    fn atomic_install() {
        let d = tempfile::tempdir().unwrap();
        let local = d.path().join("local");
        let managed = d.path().join("managed");
        std::fs::create_dir_all(local.join("report")).unwrap();
        std::fs::create_dir(&managed).unwrap();
        let device = Device::new(Roots {
            local: Some(local.clone()),
            managed: Some(managed.clone()),
        })
        .unwrap();
        let v: Value =
            serde_json::from_str(include_str!("../../../../../fixtures/skills.json")).unwrap();
        let text = v["files"][0]["content"].as_str().unwrap();
        let manifest = local.join("report/SKILL.md");
        std::fs::write(&manifest, text).unwrap();
        let mut plan = Plan::parse(v["plan"].to_string().as_bytes()).unwrap();
        let bytes = serde_json::to_vec(&json!({"files":v["files"]})).unwrap();
        let (stop, rx) = std::sync::mpsc::channel();
        let apply = |plan: &Plan| device.reconcile(plan, |_| Some(bytes.clone()), &rx);
        stop.send(()).unwrap();
        assert!(apply(&plan).is_none());
        assert!(apply(&plan).is_some());
        device.refresh();
        assert_eq!(device.report(0, 0).skills.len(), 2);
        assert!(device
            .reconcile(&plan, |_| panic!("duplicate download"), &rx)
            .is_some());
        let old = plan.targets[0].revision.clone();
        plan.targets[0].revision = Some("0".repeat(64));
        assert!(apply(&plan).is_none());
        assert_eq!(
            device.load(Source::Managed, "report").unwrap().0.revision,
            old.unwrap()
        );
        plan.targets[0].revision = None;
        plan.targets.insert(
            0,
            Target {
                name: "broken".into(),
                revision: Some("0".repeat(64)),
            },
        );
        assert!(apply(&plan).is_none());
        assert!(device.load(Source::Managed, "report").is_none());
        plan.targets.remove(0);
        apply(&plan).unwrap();
        assert!(device.load(Source::Managed, "report").is_none());
        assert_eq!(std::fs::read_to_string(manifest).unwrap(), text);
        std::fs::create_dir(managed.join("report.json")).unwrap();
        assert!(device
            .install("report", v["key"]["revision"].as_str().unwrap(), &bytes)
            .is_none());
        assert_eq!(std::fs::read_dir(managed).unwrap().count(), 1);
    }
    fn read_request(socket: &mut std::net::TcpStream) -> String {
        use std::io::{BufRead, BufReader};
        let mut reader = BufReader::new(socket);
        let mut request = String::new();
        reader.read_line(&mut request).unwrap();
        let mut length = None;
        loop {
            let mut header = String::new();
            assert_ne!(reader.read_line(&mut header).unwrap(), 0);
            if header == "\r\n" {
                break;
            }
            if let Some(raw) = header.to_ascii_lowercase().strip_prefix("content-length:") {
                length = Some(raw.trim().parse::<usize>().unwrap());
            }
        }
        reader.read_exact(&mut vec![0; length.unwrap()]).unwrap();
        request
    }
    #[test]
    fn sync_acknowledges_and_recovers_sequence() {
        use std::net::TcpListener;
        let d = tempfile::tempdir().unwrap();
        let device = Device::new(Roots {
            managed: Some(d.path().to_owned()),
            local: None,
        })
        .unwrap();
        let f: Value =
            serde_json::from_str(include_str!("../../../../../fixtures/skills.json")).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut g =
            GatewayConfig::new(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        g.engine_token = Some("fixture".into());
        let task = std::thread::spawn(move || {
            for (i, body) in [
                json!({"sequence":4}),
                json!({"sequence":5,"generation":1,"targets":f["plan"]["targets"]}),
                json!({"files":f["files"]}),
                json!({"sequence":6,"generation":1,"targets":f["plan"]["targets"]}),
            ]
            .iter()
            .enumerate()
            {
                let (mut socket, _) = listener.accept().unwrap();
                let req = read_request(&mut socket);
                assert!(req.starts_with(if i == 2 {
                    "POST /engine/skills/package"
                } else {
                    "POST /engine/skills/sync"
                }));
                let status = if i == 0 { "409 Conflict" } else { "200 OK" };
                let body = body.to_string();
                write!(
                    socket,
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
            }
        });
        let mut state = State::default();
        let (_stop, rx) = std::sync::mpsc::channel();
        state.exchange(&device, &Remote::new(g), &rx).unwrap();
        task.join().unwrap();
        assert_eq!(state.applied, 1);
        assert_eq!(state.sequence, 6);
        assert_eq!(device.report(6, 1).skills.len(), 1);
    }
    #[test]
    fn reject_redirect() {
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let mut g = GatewayConfig::new(&format!("http://{address}")).unwrap();
        g.engine_token = Some("fixture".into());
        let task = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            read_request(&mut socket);
            write!(socket,"HTTP/1.1 307 Temporary Redirect\r\nLocation: http://{address}/other\r\nContent-Length: 0\r\n\r\n").unwrap();
        });
        assert!(Remote::new(g).post("sync", &json!({})).is_none());
        task.join().unwrap();
    }
}
