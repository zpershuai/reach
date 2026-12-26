//! Best effort evidence independent of the lifecycle buffer and the socket.
use serde_json::{json, Value};
use std::{
    io::Write,
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc::{sync_channel, SyncSender},
        OnceLock,
    },
    time::Instant,
};

struct Sink {
    tx: SyncSender<Value>,
    dropped: AtomicU64,
}
static SINK: OnceLock<Sink> = OnceLock::new();

pub(super) fn start() {
    SINK.get_or_init(|| {
        let (tx, rx) = sync_channel::<Value>(256);
        let _ = std::thread::Builder::new()
            .name("rpc-diagnostics".into())
            .spawn(move || {
                for event in rx {
                    let _ = writeln!(std::io::stderr().lock(), "{event}");
                }
            });
        Sink {
            tx,
            dropped: AtomicU64::new(0),
        }
    });
}

impl Sink {
    fn emit(&self, mut event: Value) {
        let lost = self.dropped.swap(0, Ordering::Relaxed);
        if lost != 0 {
            event["dropped"] = lost.into();
        }
        if self.tx.try_send(event).is_err() {
            self.dropped
                .fetch_add(lost.saturating_add(1), Ordering::Relaxed);
        }
    }
}

#[derive(Debug)]
pub struct Trace {
    hop: Option<String>,
    method: &'static str,
    start: Instant,
}

impl Trace {
    pub(crate) fn new(req: &crate::RequestEnvelope) -> Self {
        const METHODS: &[&str] = &[
            "fs.read",
            "fs.write",
            "fs.edit",
            "fs.list",
            "fs.grep",
            "fs.stat",
            "fs.glob",
            "skill.list",
            "skill.get",
            "skill.read_file",
            "process.run",
            "process.stop",
            "process.list",
            "process.logs",
            "process.status",
            "session.complete",
            "tool.call",
        ];
        let method = METHODS
            .iter()
            .chain(crate::credential::METHODS.iter())
            .find(|m| **m == req.method)
            .copied()
            .unwrap_or("unknown");
        Self {
            hop: req.diagnostic_nonce.as_deref().map(crate::hop_reference),
            method,
            start: Instant::now(),
        }
    }
    fn event(&self, stage: &'static str, reason: &'static str) -> Value {
        json!({"event":"rpc_stage","hopRef":self.hop,"method":self.method,"stage":stage,
            "reason":reason,"elapsedMs":self.start.elapsed().as_millis() as u64})
    }
    pub(crate) fn record(&self, stage: &'static str, reason: &'static str) {
        if let Some(sink) = SINK.get() {
            sink.emit(self.event(stage, reason));
        }
    }
    pub(crate) fn reply(&self, sent: &Result<(), String>) {
        self.record("reply", if sent.is_ok() { "sent" } else { "send_failed" });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn blocked_sink_is_bounded_and_drops_are_reported() {
        let (tx, rx) = sync_channel(1);
        let sink = Sink {
            tx,
            dropped: AtomicU64::new(0),
        };
        sink.emit(json!({}));
        for _ in 0..1025 {
            sink.emit(json!({}));
        }
        rx.recv().unwrap();
        sink.emit(json!({}));
        assert_eq!(rx.recv().unwrap()["dropped"], 1025);
    }
    #[test]
    fn trace_only_serializes_approved_evidence() {
        let mut f: Value =
            serde_json::from_str(include_str!("../../../../fixtures/rpc-diagnostic.json")).unwrap();
        f["request"]["requestId"] = json!("PRIVATE");
        f["request"]["method"] = json!("PRIVATE");
        let t = Trace::new(&crate::parse_request_envelope(&f["request"].to_string()).unwrap());
        let e = t.event("execution", "succeeded");
        assert_eq!(e["hopRef"], f["hopRef"]);
        assert!(!e.to_string().contains("PRIVATE"));
        assert!(!e
            .to_string()
            .contains(f["request"]["diagnosticNonce"].as_str().unwrap()));
    }
}
