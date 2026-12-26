use super::{local::*, valid_result, Command, METHODS};
use crate::{
    dispatch::{ExecutionPolicy, InvocationContext},
    AccessClass, Tool, ToolDescriptor, ToolError, ToolRegistry,
};
use serde_json::Value;
use std::{
    io,
    os::unix::net::UnixStream,
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};

pub fn register(registry: &mut ToolRegistry, path: &Path, engine_id: &str) -> io::Result<()> {
    let config = Enrollment::load(path)?;
    check(
        config.engine_id == engine_id && rustix::process::getuid().as_raw() == config.engine_uid,
    )?;
    install(registry, Arc::new(config));
    Ok(())
}
fn install(registry: &mut ToolRegistry, config: Arc<Enrollment>) {
    for method in METHODS {
        registry.register(Arc::new(VaultTool {
            config: config.clone(),
            descriptor: ToolDescriptor {
                method,
                access: AccessClass::Credential,
                default_deadline: Some(Duration::from_secs(2)),
                execution: ExecutionPolicy::Serial,
            },
        }));
    }
}
struct VaultTool {
    config: Arc<Enrollment>,
    descriptor: ToolDescriptor,
}
fn connect_vault(path: &str, deadline: Instant) -> io::Result<UnixStream> {
    use rustix::{
        event::{poll, PollFd, PollFlags},
        io::Errno,
        net::{
            connect, socket_with, sockopt, AddressFamily, SocketAddrUnix, SocketFlags, SocketType,
        },
    };
    let addr = SocketAddrUnix::new(path)?;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(io::ErrorKind::TimedOut.into());
        }
        let fd = socket_with(
            AddressFamily::UNIX,
            SocketType::STREAM,
            SocketFlags::NONBLOCK | SocketFlags::CLOEXEC,
            None,
        )?;
        match connect(&fd, &addr) {
            Ok(()) => {}
            Err(Errno::AGAIN) => {
                std::thread::sleep(remaining.min(Duration::from_millis(5)));
                continue;
            }
            Err(Errno::INPROGRESS) => {
                let timeout = remaining.try_into().map_err(|_| io::ErrorKind::TimedOut)?;
                if poll(&mut [PollFd::new(&fd, PollFlags::OUT)], Some(&timeout))? == 0 {
                    return Err(io::ErrorKind::TimedOut.into());
                }
                sockopt::socket_error(&fd)??;
            }
            Err(err) => return Err(err.into()),
        }
        let socket = UnixStream::from(fd);
        socket.set_nonblocking(false)?;
        return Ok(socket);
    }
}
impl Tool for VaultTool {
    fn descriptor(&self) -> &ToolDescriptor {
        &self.descriptor
    }
    fn verify_credential(&self, command: &Command) -> bool {
        self.config
            .authorize(&Request {
                method: self.descriptor.method.into(),
                command: command.clone(),
            })
            .is_ok()
    }
    fn execute(&self, ctx: &mut InvocationContext<'_>) -> Result<Value, ToolError> {
        if ctx.expired() || ctx.cancelled() {
            return Err(ToolError::permission_denied());
        }
        let command = ctx
            .credential
            .take()
            .ok_or_else(ToolError::permission_denied)?;
        let method = self.descriptor.method;
        let id = command.scope.authorization_id.clone();
        let mut phase = "unavailable";
        let exchange = || -> io::Result<LocalReply> {
            let deadline = ctx
                .deadline
                .min(Instant::now() + Duration::from_millis(500));
            check(!ctx.cancelled() && deadline > Instant::now())?;
            let slot = ctx
                .vault_socket
                .take()
                .ok_or(io::ErrorKind::PermissionDenied)?;
            if let Some(socket) = slot.as_ref() {
                use rustix::event::{poll, PollFd, PollFlags, Timespec};
                // No outstanding replies on a serial channel. Reconnect only before a send.
                if poll(
                    &mut [PollFd::new(socket, PollFlags::IN)],
                    Some(&Timespec::default()),
                )? > 0
                {
                    *slot = None;
                }
            }
            if slot.is_none() {
                let socket = connect_vault(&self.config.socket, deadline)?;
                peer(&socket, self.config.vault_uid)?;
                *slot = Some(socket);
            }
            let socket = slot.as_ref().unwrap();
            let budget = deadline.saturating_duration_since(Instant::now());
            check(!budget.is_zero() && !ctx.cancelled())?;
            socket.set_write_timeout(Some(budget))?;
            let msg = LocalRequest::Rpc {
                request: Request {
                    method: method.into(),
                    command,
                },
            };
            phase = "send_failed";
            let response = send(socket, &msg).and_then(|_| {
                phase = "reply_lost";
                let remaining = deadline.saturating_duration_since(Instant::now());
                check(!remaining.is_zero())?;
                recv_frame(socket, Some(remaining), remaining)
            });
            // Partial frames or lost responses desynchronize the stream. Never replay.
            if response.is_err() {
                *slot = None;
            }
            response
        };
        let reply = exchange();
        let (result, reason) = classify_reply(reply, method, &id, phase);
        if let Some(trace) = ctx.trace {
            trace.record("vault", reason);
        }
        result
    }
}

fn classify_reply(
    reply: io::Result<LocalReply>,
    method: &str,
    id: &str,
    phase: &'static str,
) -> (Result<Value, ToolError>, &'static str) {
    match reply {
        Ok(LocalReply::Accepted(value)) if valid_result(method, id, &value) => {
            let reason = match value["outcome"].as_str() {
                Some("unknown") => "outcome_unknown",
                Some("failure") => "outcome_failed",
                Some("success") => "outcome_succeeded",
                _ => "accepted",
            };
            (Ok(value), reason)
        }
        Ok(LocalReply::Denied) => (Err(ToolError::permission_denied()), "denied"),
        Ok(_) => (
            Err(ToolError::new("CREDENTIAL_UNAVAILABLE")),
            "invalid_receipt",
        ),
        Err(error) => {
            let invalid = phase == "reply_lost"
                && matches!(
                    error.kind(),
                    io::ErrorKind::InvalidData | io::ErrorKind::PermissionDenied
                );
            (
                Err(ToolError::new("CREDENTIAL_UNAVAILABLE")),
                if invalid { "invalid_receipt" } else { phase },
            )
        }
    }
}

#[test]
fn local_dispositions_preserve_unknown_use() {
    let id = "a".repeat(64);
    let classify = |reply| classify_reply(reply, "credential.status", &id, "unavailable").1;
    assert_eq!(
        classify(Err(io::ErrorKind::ConnectionRefused.into())),
        "unavailable"
    );
    assert_eq!(
        classify(Ok(LocalReply::Accepted(
            serde_json::json!({"private":"sentinel"})
        ))),
        "invalid_receipt"
    );
    assert_eq!(
        classify(Ok(LocalReply::Accepted(
            serde_json::json!({"authorizationId":id,"state":"consumed","outcome":"unknown","retention":"none"})
        ))),
        "outcome_unknown"
    );
}

#[test]
fn credential_authority_precedes_ipc() {
    use crate::{runtime::SessionContext, Permission, SessionDispatcher, WorkspaceFilesystem};
    let f: Value = serde_json::from_str(include_str!(
        "../../../../fixtures/credential-envelope.json"
    ))
    .unwrap();
    let conf = Enrollment {
        version: 1,
        engine_id: "engine-a".into(),
        engine_uid: 12001,
        vault_uid: 12002,
        socket: String::new(),
        gateway_key: f["gatewaySigner"].as_str().unwrap().into(),
        consumers: vec![Registration {
            consumer_id: "synthetic".into(),
            uid: 12003,
            executable: String::new(),
            revision: "01".repeat(32),
            recipient: f["recipient"].as_str().unwrap().into(),
            proof_key: "02".repeat(32),
            operation: "login".into(),
            target: "https://login.example.test/".into(),
        }],
    };
    let mut registry = crate::default_registry();
    install(&mut registry, Arc::new(conf));
    let run = |session: &str, params: Value, permission: Option<Permission>| {
        let mut dispatcher =
            SessionDispatcher::new(session.into(), registry.clone(), Duration::from_secs(1));
        let mut ws = WorkspaceFilesystem::new(Default::default());
        let mut ctx = SessionContext::new(session.into(), 1900000300000, 1900000000000, &mut ws);
        let mut req=crate::parse_request_envelope(&serde_json::json!({"type":"request","protocol":"reach-rpc","version":"1.0","requestId":"test","sessionId":session,"method":"credential.deposit","params":params}).to_string()).unwrap();
        req.permission = permission;
        dispatcher
            .dispatch(&mut ctx, &req, 1900000000000)
            .unwrap_err()
    };
    let cmd = f["command"].clone();
    assert_eq!(
        run("session-a", cmd.clone(), None),
        "CREDENTIAL_UNAVAILABLE"
    );
    for kind in [None, Some("execute"), Some("control")] {
        assert_eq!(
            run(
                "session-a",
                cmd.clone(),
                Some(Permission {
                    grant_id: "g".into(),
                    kind: kind.map(String::from)
                })
            ),
            "PERMISSION_DENIED"
        );
    }
    assert_eq!(run("session-b", cmd.clone(), None), "PERMISSION_DENIED");
    let mut altered = cmd;
    altered["signature"] = Value::String("00".repeat(64));
    assert_eq!(run("session-a", altered, None), "PERMISSION_DENIED");
}
