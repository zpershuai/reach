//! In-memory authorization ledger. All transitions run under one lock, without socket I/O.
use super::{
    local::{check, nonce, record_scope, Inventory, Registration, Request},
    Binding, Command, Prepared, Receipt,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

#[derive(Clone, Copy)]
pub struct Now {
    pub ms: u64,
    pub tick: Instant,
}
impl Now {
    pub fn current() -> Self {
        Self {
            ms: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
            tick: Instant::now(),
        }
    }
    fn until(self, ms: u64, limit: u64) -> io::Result<Instant> {
        let remaining = ms.saturating_sub(self.ms);
        check(remaining > 0 && remaining <= limit)?;
        Ok(self.tick + Duration::from_millis(remaining))
    }
}
struct Entry {
    initial: Binding,
    challenge: String,
    deadline: Instant,
    delivery: Option<Command>,
    queued: bool,
    saving: bool,
    created: Instant,
    receipt: Receipt,
}
impl Entry {
    fn terminate(&mut self, state: &str) {
        self.delivery = None;
        self.queued = false;
        self.receipt = Receipt::new(&self.initial.authorization_id, state);
    }
    fn active(&self) -> bool {
        matches!(self.receipt.state.as_str(), "requested" | "granted")
    }
    fn expire(&mut self, now: Now) {
        let until = self
            .delivery
            .as_ref()
            .map_or(self.initial.expires_at, |c| c.scope.use_until);
        if self.active() && (now.tick >= self.deadline || now.ms >= until) {
            self.terminate("expired");
        }
        if self.receipt.state == "claimed" && now.tick >= self.deadline {
            self.terminate("unknown");
        }
    }
}
#[derive(Default)]
pub struct Vault {
    desktop_test_engine: Option<String>,
    entries: HashMap<String, Entry>,
    authority: String,
    owners: HashMap<String, String>,
    inventory: HashMap<String, (Instant, Inventory)>,
}
fn denied() -> io::Error {
    io::ErrorKind::PermissionDenied.into()
}
impl Vault {
    pub fn with_desktop_test_engine(mut self, engine: Option<String>) -> Self {
        self.desktop_test_engine = engine;
        self
    }

    fn limit(engine: Option<&str>, scope: &Binding, normal_ms: u64) -> u64 {
        if engine == Some(scope.engine_id.as_str())
            && scope.consumer_id == "desktop"
            && scope.operation == "unlock"
            && matches!(scope.mode.as_str(), "pending" | "once")
        {
            30 * 60 * 1000
        } else {
            normal_ms
        }
    }

    pub fn receipt_timeout(&self, scope: &Binding) -> Duration {
        Duration::from_millis(Self::limit(
            self.desktop_test_engine.as_deref(),
            scope,
            30_000,
        ))
    }
    fn prepare_timeout(&self, scope: &Binding) -> u64 {
        if scope.consumer_id == "desktop" && scope.operation == "unlock" && scope.mode == "pending"
        {
            30 * 60 * 1000
        } else {
            300_000
        }
    }

    pub fn new(authority: String) -> Self {
        Self {
            authority,
            ..Self::default()
        }
    }
    fn fresh_inventory(entry: Option<&(Instant, Inventory)>, now: Now) -> Option<&Inventory> {
        let (tick, items) = entry?;
        (items.available && now.tick.saturating_duration_since(*tick) < Duration::from_secs(3))
            .then_some(items)
    }
    pub fn advertise(&mut self, consumer: &str, items: Inventory, now: Now) -> io::Result<()> {
        check(
            items.records.len() <= 64
                && items
                    .records
                    .iter()
                    .all(|(s, id, _)| super::hex_size(s, 32) && super::hex_size(id, 32)),
        )?;
        self.inventory
            .insert(consumer.to_owned(), (now.tick, items));
        Ok(())
    }

    pub fn sweep(&mut self, now: Now) {
        self.entries.retain(|_, e| {
            e.expire(now);
            now.tick < e.deadline + Duration::from_secs(300)
        });
    }
    pub fn drain(&mut self, session: &str) {
        for e in self
            .entries
            .values_mut()
            .filter(|e| e.initial.session_id == session && e.active())
        {
            e.terminate("cancelled");
        }
    }
    // The first signed prepare only probes this connection. Only a second
    // signature covering its fresh epoch can reserve state or acquire ownership.
    pub fn exchange(
        &mut self,
        epoch: &str,
        req: Request,
        consumer: &Registration,
        now: Now,
    ) -> io::Result<Value> {
        let s = &req.command.scope;
        let session = s.session_id.clone();
        if req.method == "credential.prepare" {
            now.until(s.expires_at, self.prepare_timeout(s))?;
            if req.command.payload.is_empty() {
                return Ok(json!({"authorizationId":s.authorization_id,"epoch":epoch}));
            }
            check(req.command.payload == epoch)?;
            check(self.owners.get(&session).is_none_or(|owner| owner == epoch))?;
        } else {
            check(
                self.owners
                    .get(&session)
                    .is_some_and(|owner| owner == epoch),
            )?;
        }
        let result = self.apply(req, consumer, now)?;
        self.owners
            .entry(session)
            .or_insert_with(|| epoch.to_owned());
        Ok(result)
    }
    pub fn disconnect(&mut self, session: &str, epoch: &str) {
        if self.owners.get(session).is_some_and(|owner| owner == epoch) {
            self.owners.remove(session);
            self.drain(session);
        }
    }
    fn apply(&mut self, req: Request, consumer: &Registration, now: Now) -> io::Result<Value> {
        self.sweep(now);
        let c = req.command;
        let s = &c.scope;
        let id = s.authorization_id.clone();
        if req.method == "credential.prepare" {
            check(!self.entries.contains_key(&id))?;
            let live = |e: &&Entry| e.active() || e.receipt.state == "claimed";
            check(
                self.entries.values().filter(live).count() < 256
                    && self
                        .entries
                        .values()
                        .filter(live)
                        .filter(|e| e.initial.principal_id == s.principal_id)
                        .count()
                        < 8,
            )?;
            // Terminal receipts have separate per-principal and global budgets.
            for local in [true, false] {
                let old = self.entries.iter().filter(|(_, e)| {
                    !live(e) && (!local || e.initial.principal_id == s.principal_id)
                });
                if old.clone().count() >= if local { 32 } else { 256 } {
                    if let Some((key, _)) = old.min_by_key(|(_, e)| e.created) {
                        self.entries.remove(&key.clone());
                    }
                }
            }
            let deadline = now.until(s.expires_at, self.prepare_timeout(s))?;
            let challenge = nonce()?;
            let items = Self::fresh_inventory(self.inventory.get(&consumer.consumer_id), now);
            let result = Prepared {
                authorization_id: id.clone(),
                challenge: challenge.clone(),
                recipient: consumer.recipient.clone(),
                can_save: items.is_some(),
                record: items
                    .and_then(|i| i.find(&record_scope(s, &self.authority), now.ms))
                    .unwrap_or("")
                    .into(),
            };
            self.entries.insert(
                id.clone(),
                Entry {
                    initial: c.scope,
                    challenge,
                    deadline,
                    delivery: None,
                    queued: false,
                    saving: false,
                    created: now.tick,
                    receipt: Receipt::new(&id, "requested"),
                },
            );
            return Ok(json!(result));
        }
        if req.method == "credential.deposit" && s.mode != "once" {
            let items = Self::fresh_inventory(self.inventory.get(&consumer.consumer_id), now)
                .ok_or_else(denied)?;
            check(match s.mode.as_str() {
                "reuse" => {
                    items.find(&record_scope(s, &self.authority), now.ms) == Some(&c.payload)
                }
                "save" => s.retain_until <= now.ms.saturating_add(86_400_000),
                _ => false,
            })?;
        }
        let use_limit = Self::limit(self.desktop_test_engine.as_deref(), s, 60_000);
        let e = self.entries.get_mut(&id).ok_or_else(denied)?;
        let mut pending = s.clone();
        pending.mode = "pending".into();
        pending.challenge.clear();
        pending.use_until = 0;
        pending.retain_until = 0;
        check(pending == e.initial && (s.mode == "pending" || s.challenge == e.challenge))?;
        match req.method.as_str() {
            "credential.deposit" => {
                check(e.receipt.state == "requested")?;
                e.deadline = e.deadline.min(now.until(s.use_until, use_limit)?);
                e.saving = s.mode == "save";
                e.delivery = Some(c);
                e.receipt.state = "granted".into();
            }
            "credential.invoke" => {
                check(!e.queued && e.delivery.as_ref().is_some_and(|d| d.scope == *s))?;
                e.queued = true;
            }
            "credential.status" => {
                check(e.receipt.state != "requested")?;
            }
            "credential.revoke" => {
                if e.active() {
                    e.terminate("cancelled");
                }
            }
            _ => return Err(denied()),
        }
        Ok(json!(e.receipt))
    }
    pub fn claim(&mut self, consumer: &str, now: Now) -> Option<Command> {
        self.sweep(now);
        let items = Self::fresh_inventory(self.inventory.get(consumer), now);
        for e in self
            .entries
            .values_mut()
            .filter(|e| e.queued && e.initial.consumer_id == consumer)
        {
            let Some(c) = e.delivery.as_ref() else {
                continue;
            };
            if c.scope.mode == "reuse" {
                let scope = record_scope(&c.scope, &self.authority);
                if items.and_then(|i| i.find(&scope, now.ms)) != Some(c.payload.as_str()) {
                    e.terminate("cancelled");
                    continue;
                }
            }
            e.queued = false;
            e.receipt.state = "claimed".into();
            e.deadline = now.tick
                + Duration::from_millis(Self::limit(
                    self.desktop_test_engine.as_deref(),
                    &c.scope,
                    30_000,
                ));
            return e.delivery.take();
        }
        None
    }
    pub fn complete(&mut self, id: &str, receipt: Receipt, now: Now) -> io::Result<()> {
        self.sweep(now);
        let e = self.entries.get_mut(id).ok_or_else(denied)?;
        check(
            receipt.valid()
                && receipt.authorization_id == id
                && receipt.state == "consumed"
                && (e.saving == (receipt.retention != "none"))
                && e.receipt.state == "claimed",
        )?;
        e.receipt = receipt;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    fn setup() -> (Vault, Registration, Now, Command) {
        let f: Value = serde_json::from_str(include_str!(
            "../../../../fixtures/credential-envelope.json"
        ))
        .unwrap();
        let mut cmd: Command = serde_json::from_value(f["command"].clone()).unwrap();
        let now = Now {
            ms: cmd.scope.use_until - 60_000,
            tick: Instant::now(),
        };
        let reg = Registration {
            consumer_id: "synthetic".into(),
            recipient: f["recipient"].as_str().unwrap().into(),
            uid: 12003,
            operation: "login".into(),
            target: cmd.scope.target.clone(),
            revision: cmd.scope.revision.clone(),
            executable: String::new(),
            proof_key: String::new(),
        };
        let mut vault = Vault::default();
        let mut prepare = cmd.clone();
        prepare.scope.mode = "pending".into();
        prepare.scope.use_until = 0;
        prepare.scope.challenge.clear();
        prepare.payload.clear();
        let prep = vault
            .apply(request("prepare", &prepare), &reg, now)
            .unwrap();
        cmd.scope.challenge = prep["challenge"].as_str().unwrap().into();
        (vault, reg, now, cmd)
    }
    fn request(m: &str, c: &Command) -> Request {
        let mut command = c.clone();
        if m != "deposit" {
            command.payload.clear();
        }
        Request {
            method: format!("credential.{m}"),
            command,
        }
    }
    #[test]
    fn desktop_test_window_is_scoped_and_does_not_renew() {
        let (_, mut reg, start, mut c) = setup();
        let after = |ms| Now {
            ms: start.ms + ms,
            tick: start.tick + Duration::from_millis(ms),
        };
        let mut vault = Vault::default().with_desktop_test_engine(Some(c.scope.engine_id.clone()));
        assert_eq!(vault.prepare_timeout(&c.scope), 300_000);
        reg.consumer_id = "desktop".into();
        reg.operation = "unlock".into();
        c.scope.consumer_id = reg.consumer_id.clone();
        c.scope.operation = reg.operation.clone();
        c.scope.mode = "pending".into();
        c.scope.challenge.clear();
        c.scope.use_until = 0;
        c.scope.retain_until = 0;
        c.scope.expires_at = start.ms + 1_800_001;
        assert!(vault.apply(request("prepare", &c), &reg, start).is_err());
        c.scope.expires_at -= 1;
        let mut normal = Vault::default();
        let pending = normal.apply(request("prepare", &c), &reg, start).unwrap();
        let mut once = c.clone();
        once.scope.challenge = pending["challenge"].as_str().unwrap().into();
        once.scope.mode = "once".into();
        once.scope.use_until = once.scope.expires_at;
        assert!(normal
            .apply(request("deposit", &once), &reg, after(600_000))
            .is_err());
        once.scope.use_until = start.ms + 655_000;
        normal
            .apply(request("deposit", &once), &reg, after(600_000))
            .unwrap();
        let prep = vault.apply(request("prepare", &c), &reg, start).unwrap();
        c.scope.challenge = prep["challenge"].as_str().unwrap().into();
        c.scope.mode = "once".into();
        c.scope.use_until = c.scope.expires_at;
        vault
            .apply(request("deposit", &c), &reg, after(190_000))
            .unwrap();
        vault
            .apply(request("invoke", &c), &reg, after(1_740_000))
            .unwrap();
        assert!(vault.claim("desktop", after(1_800_000)).is_none());
    }
    #[test]
    fn scope_expiry_restart_and_duplicates() {
        let (mut v, r, now, c) = setup();
        for i in 0..3 {
            let mut bad = c.clone();
            match i {
                0 => bad.scope.session_id.push('x'),
                1 => bad.scope.target.push('x'),
                _ => bad.scope.challenge = "00".repeat(32),
            }
            assert!(v.apply(request("deposit", &bad), &r, now).is_err());
        }
        assert!(Vault::default()
            .apply(request("deposit", &c), &r, now)
            .is_err());
        v.apply(request("deposit", &c), &r, now).unwrap();
        assert!(v.apply(request("deposit", &c), &r, now).is_err());
        v.apply(request("invoke", &c), &r, now).unwrap();
        assert!(v.apply(request("invoke", &c), &r, now).is_err());
        assert!(v.claim("other", now).is_none());
        assert!(v
            .claim(
                "synthetic",
                Now {
                    tick: now.tick + Duration::from_secs(60),
                    ..now
                }
            )
            .is_none());
        let (mut v, r, now, c) = setup();
        assert!(v
            .apply(
                request("deposit", &c),
                &r,
                Now {
                    ms: c.scope.expires_at,
                    ..now
                }
            )
            .is_err());
    }
    #[test]
    fn drain_and_lost_receipt() {
        for drain in [true, false] {
            let (mut v, r, now, c) = setup();
            v.apply(request("deposit", &c), &r, now).unwrap();
            v.apply(request("invoke", &c), &r, now).unwrap();
            v.drain("other");
            if drain {
                v.drain(&c.scope.session_id)
            }
            assert_eq!(v.claim("synthetic", now).is_some(), !drain);
            let status = v.apply(request("status", &c), &r, now).unwrap();
            assert_eq!(status["state"], if drain { "cancelled" } else { "claimed" });
            let later = Now {
                tick: now.tick + Duration::from_secs(31),
                ..now
            };
            let status = v.apply(request("status", &c), &r, later).unwrap();
            assert_eq!(status["state"], if drain { "cancelled" } else { "unknown" });
            assert!(v.apply(request("invoke", &c), &r, later).is_err());
            assert!(v.claim("synthetic", later).is_none());
        }
    }
    #[test]
    fn only_the_bound_connection_can_drain_or_revoke() {
        let (mut v, r, now, c) = setup();
        let id = &c.scope.authorization_id;
        let mut prep = request("prepare", &c);
        prep.command.scope = v.entries.remove(id).unwrap().initial;
        let session = &c.scope.session_id;
        let a = nonce().unwrap();
        let b = nonce().unwrap();
        let probe = v.exchange(&a, prep.clone(), &r, now).unwrap();
        assert_eq!(probe["epoch"], a);
        assert!(v.entries.is_empty() && v.owners.is_empty());
        prep.command.payload = a.clone();
        v.exchange(&a, prep.clone(), &r, now).unwrap();
        assert!(v.exchange(&b, request("revoke", &c), &r, now).is_err());
        assert!(Vault::default()
            .exchange(&b, prep.clone(), &r, now)
            .is_err());
        prep.command.payload = b.clone();
        prep.command.scope.authorization_id = nonce().unwrap();
        assert!(v.exchange(&b, prep, &r, now).is_err());
        v.disconnect(session, &b);
        assert!(v.entries[id].active());
        v.disconnect(session, &a);
        assert_eq!(v.entries[id].receipt.state, "cancelled");
    }
    #[test]
    fn terminal_records_do_not_consume_active_capacity() {
        let (mut v, r, now, c) = setup();
        let mut prep = request("prepare", &c);
        prep.command.scope = v.entries[&c.scope.authorization_id].initial.clone();
        for _ in 0..40 {
            let id = nonce().unwrap();
            prep.command.scope.authorization_id = id.clone();
            v.apply(prep.clone(), &r, now).unwrap();
            v.entries.get_mut(&id).unwrap().terminate("cancelled");
        }
        assert_eq!(v.entries.len(), 33);
        assert!(v.entries[&c.scope.authorization_id].active());
    }
    #[test]
    fn stale_or_missing_inventory_cancels_reuse_without_blocking_once() {
        for missing in [false, true] {
            let (mut v, r, now, mut c) = setup();
            let mut prep = request("prepare", &c);
            prep.command.scope = v.entries[&c.scope.authorization_id].initial.clone();
            let mut once = c.clone();
            once.scope.authorization_id = nonce().unwrap();
            prep.command.scope.authorization_id = once.scope.authorization_id.clone();
            let result = v.apply(prep, &r, now).unwrap();
            once.scope.challenge = result["challenge"].as_str().unwrap().into();
            c.scope.mode = "reuse".into();
            c.payload = nonce().unwrap();
            v.advertise(
                "synthetic",
                Inventory {
                    available: true,
                    records: vec![(
                        record_scope(&c.scope, ""),
                        c.payload.clone(),
                        now.ms + 30000,
                    )],
                },
                now,
            )
            .unwrap();
            for command in [&c, &once] {
                v.apply(request("deposit", command), &r, now).unwrap();
                v.apply(request("invoke", command), &r, now).unwrap();
            }
            if missing {
                v.inventory.clear();
            }
            let later = Now {
                tick: now.tick + Duration::from_secs(3),
                ..now
            };
            assert!(v.claim("synthetic", later).unwrap().scope == once.scope);
            assert!(v.claim("synthetic", later).is_none());
            assert_eq!(
                v.entries[&c.scope.authorization_id].receipt.state,
                "cancelled"
            );
        }
    }
    #[test]
    fn claim_races() {
        for revoke in [false, true] {
            let (mut v, r, now, c) = setup();
            v.apply(request("deposit", &c), &r, now).unwrap();
            v.apply(request("invoke", &c), &r, now).unwrap();
            let shared = Arc::new(Mutex::new(v));
            let gate = Arc::new(std::sync::Barrier::new(8));
            let handles: Vec<_> = (0..8)
                .map(|i| {
                    let (v, g, r, c) = (shared.clone(), gate.clone(), r.clone(), c.clone());
                    std::thread::spawn(move || {
                        g.wait();
                        let mut v = v.lock().unwrap();
                        if revoke && i == 0 {
                            return v.apply(request("revoke", &c), &r, now).unwrap()["state"]
                                == "cancelled";
                        }
                        v.claim("synthetic", now).is_some()
                    })
                })
                .collect();
            assert_eq!(
                handles
                    .into_iter()
                    .map(|h| h.join().unwrap() as usize)
                    .sum::<usize>(),
                1
            );
            let mut v = shared.lock().unwrap();
            assert!(v.claim("synthetic", now).is_none());
            assert!(v.apply(request("invoke", &c), &r, now).is_err());
        }
    }
}
