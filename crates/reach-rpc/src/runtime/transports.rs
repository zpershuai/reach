//! Transport ports (`HeartbeatTransport`, `SessionTransport`) plus concrete
//! authenticated HTTPS/WSS and local loopback HTTP/WebSocket adapters.
//!
//! Runtime code depends only on the traits; tests inject fakes.

use std::{
    io::{Read, Write},
    net::{SocketAddr, TcpStream, ToSocketAddrs},
    time::{Duration, Instant},
};

use tungstenite::{
    client::IntoClientRequest,
    protocol::{CloseFrame, Message},
    WebSocket,
};

use crate::runtime::{config::GatewayConfig, config::Origin};

/// A parsed session lease from the Gateway heartbeat.
#[derive(Clone, PartialEq, Eq)]
pub struct Lease {
    pub token: String,
    pub session_id: String,
    /// The Gateway-provided session endpoint (relative or origin-matching).
    pub endpoint: String,
    /// Absolute lease expiry in epoch milliseconds.
    pub lease_expires_at_ms: i64,
    /// Heartbeat interval requested alongside the lease.
    pub interval: Duration,
}

impl std::fmt::Debug for Lease {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Lease")
            .field("token", &"[REDACTED]")
            .field("session_id", &"[REDACTED]")
            .field("endpoint", &"[REDACTED]")
            .field("lease_expires_at_ms", &self.lease_expires_at_ms)
            .field("interval", &self.interval)
            .finish()
    }
}

impl Lease {
    pub fn is_valid(&self) -> bool {
        !self.token.is_empty() && !self.session_id.is_empty() && !self.endpoint.is_empty()
    }
}

/// The outcome of one heartbeat POST.
#[derive(Debug, Clone, PartialEq)]
pub enum HeartbeatOutcome {
    /// No session wanted (or already live): only an interval is returned.
    Idle { interval: Duration },
    /// A session lease is available to connect.
    Lease(Lease),
}

impl HeartbeatOutcome {
    pub fn interval(&self) -> Duration {
        match self {
            HeartbeatOutcome::Idle { interval }
            | HeartbeatOutcome::Lease(Lease { interval, .. }) => *interval,
        }
    }
}

/// Port used by the Runtime to acquire session leases from the Gateway.
pub trait HeartbeatTransport: Send {
    fn heartbeat(&mut self) -> Result<HeartbeatOutcome, String>;
}

/// A frame received on the session WebSocket.
#[derive(Debug, Clone, PartialEq)]
pub enum SessionIncoming {
    Text(String),
    Ping(Vec<u8>),
    Close {
        code: Option<u16>,
        reason: String,
    },
    /// Nothing available right now; the caller should poll again after its
    /// next deadline.
    WouldBlock,
}

/// Port used by the Runtime to drive one live session WebSocket.
pub trait SessionTransport: Send {
    fn recv(&mut self) -> Result<SessionIncoming, String>;
    fn send(&mut self, text: &str) -> Result<(), String>;
    fn send_pong(&mut self, payload: &[u8]) -> Result<(), String>;
    fn close(&mut self, code: u16, reason: &str) -> Result<(), String>;
}

/// Port used to open a `SessionTransport` for a validated endpoint+token.
pub trait SessionTransportFactory: Send {
    fn connect(
        &self,
        url: &str,
        token: &str,
        connection_timeout: Duration,
    ) -> Result<Box<dyn SessionTransport>, String>;
}

/// Parse an RFC3339 UTC timestamp into epoch milliseconds.
pub fn rfc3339_to_epoch_millis(input: &str) -> Result<i64, String> {
    let parsed = time::OffsetDateTime::parse(input, &time::format_description::well_known::Rfc3339)
        .map_err(|_| format!("invalid RFC3339 timestamp {input:?}"))?;
    Ok(parsed.unix_timestamp() * 1000 + i64::from(parsed.millisecond()))
}

/// Format epoch milliseconds as an RFC3339 UTC timestamp.
pub fn epoch_millis_to_rfc3339(epoch_ms: i64) -> String {
    use time::format_description::well_known::Rfc3339;
    use time::OffsetDateTime;
    let seconds = epoch_ms.div_euclid(1000);
    let millis = epoch_ms.rem_euclid(1000);
    let datetime = OffsetDateTime::from_unix_timestamp(seconds)
        .expect("epoch seconds in range")
        .replace_millisecond(millis as u16)
        .expect("millisecond in range");
    datetime.format(&Rfc3339).expect("RFC3339 formats")
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HeartbeatResponse {
    interval_seconds: u64,
    #[serde(default)]
    endpoint: Option<String>,
    #[serde(default)]
    token: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    lease_expires_at: Option<String>,
}

impl HeartbeatResponse {
    fn to_outcome(&self) -> Result<HeartbeatOutcome, String> {
        let interval = Duration::from_secs(self.interval_seconds.max(1));
        let lease_fields = (
            self.endpoint.as_deref(),
            self.token.as_deref(),
            self.session_id.as_deref(),
            self.lease_expires_at.as_deref(),
        );
        match lease_fields {
            (Some(endpoint), Some(token), Some(session_id), Some(expiry))
                if !endpoint.is_empty()
                    && !token.is_empty()
                    && !session_id.is_empty()
                    && !expiry.is_empty() =>
            {
                let lease_expires_at_ms = rfc3339_to_epoch_millis(expiry)?;
                Ok(HeartbeatOutcome::Lease(Lease {
                    token: token.to_owned(),
                    session_id: session_id.to_owned(),
                    endpoint: endpoint.to_owned(),
                    lease_expires_at_ms,
                    interval,
                }))
            }
            _ => Ok(HeartbeatOutcome::Idle { interval }),
        }
    }
}

/// Upper bound on a single heartbeat HTTP response (status line, headers, and
/// JSON body). The Gateway's own accept limit is 64 KiB; a larger response is
/// treated as hostile rather than buffered without bound.
const MAX_HEARTBEAT_RESPONSE_BYTES: usize = 64 * 1024;

/// Resolve a host/port pair into candidate socket addresses, tolerating a
/// bracketed IPv6 literal (`[::1]`). An empty resolution is an error.
fn resolve_addresses(
    host: &str,
    port: u16,
    loopback_only: bool,
) -> Result<Vec<SocketAddr>, String> {
    let bare = host
        .strip_prefix('[')
        .and_then(|host| host.strip_suffix(']'))
        .unwrap_or(host);
    let addresses: Vec<SocketAddr> = (bare, port)
        .to_socket_addrs()
        .map(|addrs| addrs.collect())
        .map_err(|_| "cannot resolve host".to_owned())?;
    if addresses.is_empty()
        || (loopback_only && addresses.iter().any(|address| !address.ip().is_loopback()))
    {
        return Err("Gateway must resolve exclusively to loopback addresses".into());
    }
    Ok(addresses)
}

/// Open a TCP stream to the first reachable candidate address, bounded overall
/// by `timeout`. The budget is shared across every address, so a slow or
/// black-holed first address cannot starve the remaining candidates; a host
/// that resolves to both `::1` and `127.0.0.1` connects whichever listens.
fn connect_try_all(addresses: &[SocketAddr], timeout: Duration) -> Result<TcpStream, String> {
    let deadline = Instant::now() + timeout;
    let mut last_error: Option<std::io::Error> = None;
    for address in addresses {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        match TcpStream::connect_timeout(address, remaining) {
            Ok(stream) => return Ok(stream),
            Err(error) => last_error = Some(error),
        }
    }
    Err(last_error
        .map(|error| error.to_string())
        .unwrap_or_else(|| "no address resolved".to_owned()))
}

use serde::Deserialize;

#[cfg(test)]
#[path = "tls_tests.rs"]
mod tls_tests;

/// Heartbeat adapter using verified TLS remotely and raw HTTP on loopback.
pub struct LocalHttpHeartbeatTransport {
    config: GatewayConfig,
    device_id: String,
    hardware: Option<super::hardware::HardwareDescriptor>,
    /// Upper bound on connect, write, and the whole response read of one
    /// heartbeat. A stalled or hostile Gateway cannot park the resident Engine
    /// on a single heartbeat.
    io_timeout: Duration,
    #[cfg(test)]
    test_tls: Option<ureq::tls::TlsConfig>,
}

impl LocalHttpHeartbeatTransport {
    pub fn new(
        config: GatewayConfig,
        device_id: &str,
        io_timeout: Duration,
    ) -> LocalHttpHeartbeatTransport {
        LocalHttpHeartbeatTransport {
            config,
            device_id: device_id.to_owned(),
            hardware: None,
            io_timeout,
            #[cfg(test)]
            test_tls: None,
        }
    }

    pub fn with_hardware(mut self, hardware: super::hardware::HardwareDescriptor) -> Self {
        self.hardware = Some(hardware);
        self
    }
}

impl HeartbeatTransport for LocalHttpHeartbeatTransport {
    fn heartbeat(&mut self) -> Result<HeartbeatOutcome, String> {
        let mut request = serde_json::json!({"device": {
            "id": self.device_id,
            "platform": "rust",
            "engineVersion": crate::ENGINE_VERSION,
        }});
        if let Some(hardware) = &self.hardware {
            request["device"]["hardware"] =
                serde_json::to_value(hardware).map_err(|error| error.to_string())?;
        }
        let request_body = request.to_string();
        if self.config.origin.scheme == "https" {
            let agent_config = ureq::Agent::config_builder()
                .timeout_global(Some(self.io_timeout))
                .max_redirects(0);
            #[cfg(test)]
            let agent_config = match &self.test_tls {
                Some(tls) => agent_config.tls_config(tls.clone()),
                None => agent_config,
            };
            let agent = agent_config.build().new_agent();
            let mut request = agent
                .post(self.config.heartbeat_url())
                .header("Content-Type", "application/json");
            if let Some(token) = &self.config.engine_token {
                request = request.header("Authorization", format!("Bearer {token}"));
            }
            let mut response = request
                .send(request_body.as_str())
                .map_err(|_| "HTTPS heartbeat failed".to_owned())?;
            let body = response
                .body_mut()
                .with_config()
                .limit(MAX_HEARTBEAT_RESPONSE_BYTES as u64)
                .read_to_string()
                .map_err(|_| "HTTPS heartbeat response failed".to_owned())?;
            let parsed: HeartbeatResponse = serde_json::from_str(&body)
                .map_err(|_| "gateway heartbeat body was invalid".to_owned())?;
            return parsed.to_outcome();
        }
        let origin = &self.config.origin;
        let authority = origin.authority();
        let path = &self.config.heartbeat_path;
        // Bound every phase of the round trip: resolve, connect (trying each
        // address within one shared budget), write, and read.
        let addresses = resolve_addresses(&origin.host, origin.port, true)?;
        let mut stream = connect_try_all(&addresses, self.io_timeout)
            .map_err(|_| "heartbeat connect failed".to_owned())?;
        stream
            .set_write_timeout(Some(self.io_timeout))
            .map_err(|_| "heartbeat write timeout setup failed".to_owned())?;
        stream
            .set_read_timeout(Some(self.io_timeout))
            .map_err(|_| "heartbeat read timeout setup failed".to_owned())?;
        let authorization = self
            .config
            .engine_token
            .as_ref()
            .map(|token| format!("Authorization: Bearer {token}\r\n"))
            .unwrap_or_default();
        write!(
            stream,
            "POST {path} HTTP/1.1\r\nHost: {authority}\r\n{authorization}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{request_body}",
            request_body.len()
        )
        .map_err(|_| "heartbeat write failed".to_owned())?;
        stream.shutdown(std::net::Shutdown::Write).ok();

        let mut response = Vec::new();
        let mut buffer = [0u8; 4096];
        loop {
            match stream.read(&mut buffer) {
                Ok(0) => break,
                Ok(read) => {
                    response.extend_from_slice(&buffer[..read]);
                    if response.len() > MAX_HEARTBEAT_RESPONSE_BYTES {
                        return Err("gateway heartbeat response exceeded the size limit".to_owned());
                    }
                }
                // The read timeout bounds a Gateway that accepts but never
                // responds; the size cap bounds one that streams forever.
                Err(_) => return Err("HEARTBEAT_READ_FAILED".into()),
            }
        }
        let response = String::from_utf8(response)
            .map_err(|_| "gateway heartbeat response was not UTF-8".to_owned())?;
        let (headers, body) = response
            .split_once("\r\n\r\n")
            .ok_or("gateway returned a malformed HTTP response")?;
        if !headers.starts_with("HTTP/1.1 200") {
            return Err("HEARTBEAT_STATUS_REJECTED".into());
        }
        let parsed: HeartbeatResponse = serde_json::from_str(body)
            .map_err(|_| "gateway heartbeat body was invalid".to_owned())?;
        parsed.to_outcome()
    }
}

// Count actual TCP writes below TLS. A successful WebSocket send can still
// leave an entire response waiting in the kernel ahead of the next Ping.
#[derive(Debug)]
struct SessionStream {
    tcp: TcpStream,
    written: u64,
}

impl Read for SessionStream {
    fn read(&mut self, bytes: &mut [u8]) -> std::io::Result<usize> {
        self.tcp.read(bytes)
    }
}

impl Write for SessionStream {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        let n = self.tcp.write(bytes)?;
        self.written += n as u64;
        Ok(n)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.tcp.flush()
    }
}

impl SessionStream {
    fn new(tcp: TcpStream) -> Self {
        Self { tcp, written: 0 }
    }

    // If queue inspection is unavailable, only count successful TCP writes.
    fn drained(&self) -> u64 {
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        {
            use std::os::fd::AsRawFd;
            let fd = self.tcp.as_raw_fd();
            let mut queued: libc::c_int = 0;
            // SAFETY: the socket is borrowed for the call and the kernel writes
            // one int into the live output variable on both platforms.
            #[cfg(target_os = "linux")]
            let result = unsafe { libc::ioctl(fd, libc::TIOCOUTQ, &mut queued) };
            #[cfg(target_os = "macos")]
            let result = unsafe {
                let mut len = std::mem::size_of_val(&queued) as libc::socklen_t;
                libc::getsockopt(
                    fd,
                    libc::SOL_SOCKET,
                    libc::SO_NWRITE,
                    (&mut queued as *mut libc::c_int).cast(),
                    &mut len,
                )
            };
            if result == 0 {
                return self.written.saturating_sub(queued.max(0) as u64);
            }
        }
        self.written
    }
}

type SessionSocket = WebSocket<tungstenite::stream::MaybeTlsStream<SessionStream>>;

/// Concrete session transport backed by a tungstenite WebSocket. The socket is
/// switched to non-blocking reads so the Runtime can also honor its lease, idle,
/// and rotation deadlines while no message is pending.
pub struct LocalWebSocketSessionTransport {
    socket: SessionSocket,
    probe: SessionProbe,
    pending_flush: Option<&'static str>,
}

const PROBE_INTERVAL: Duration = Duration::from_secs(15);
const PONG_TIMEOUT: Duration = Duration::from_secs(10);

struct SessionProbe {
    next: Instant,
    sequence: u64,
    deadline: Option<Instant>,
    // Present only when the probe was queued behind earlier writes.
    draining: Option<u64>,
}

impl SessionProbe {
    fn new(now: Instant) -> Self {
        Self {
            next: now + PROBE_INTERVAL,
            sequence: 0,
            deadline: None,
            draining: None,
        }
    }

    fn progress(&mut self, now: Instant, drained: u64, backlog: bool) {
        let (Some(previous), Some(deadline)) = (self.draining, self.deadline) else {
            return;
        };
        if now < deadline && drained > previous {
            self.deadline = Some(now + PONG_TIMEOUT);
        }
        self.draining = backlog.then_some(drained);
    }

    fn poll(
        &mut self,
        now: Instant,
        send: impl FnOnce(Message) -> Result<(), String>,
    ) -> Result<(), String> {
        if let Some(deadline) = self.deadline {
            if now >= deadline {
                return Err("SESSION_PONG_TIMEOUT".into());
            }
        } else if now >= self.next {
            self.sequence += 1;
            send(Message::Ping(self.sequence.to_be_bytes().to_vec().into()))?;
            self.deadline = Some(now + PONG_TIMEOUT);
            self.next = now + PROBE_INTERVAL;
        }
        Ok(())
    }

    fn pong(&mut self, now: Instant, payload: &[u8]) {
        if self.deadline.is_some_and(|limit| now < limit) && payload == self.sequence.to_be_bytes()
        {
            self.deadline = None;
            self.draining = None;
        }
    }
}

// Tungstenite buffers the frame on WouldBlock. Retry only the flush, never the frame.
fn buffered_write(
    result: tungstenite::Result<()>,
    code: &'static str,
) -> Result<Option<&'static str>, String> {
    match result {
        Ok(()) => Ok(None),
        Err(tungstenite::Error::Io(error)) if error.kind() == std::io::ErrorKind::WouldBlock => {
            Ok(Some(code))
        }
        Err(_) => Err(code.into()),
    }
}

impl LocalWebSocketSessionTransport {
    fn stream(socket: &SessionSocket) -> Result<&SessionStream, String> {
        match socket.get_ref() {
            tungstenite::stream::MaybeTlsStream::Plain(stream) => Ok(stream),
            tungstenite::stream::MaybeTlsStream::Rustls(stream) => Ok(&stream.sock),
            _ => Err("unsupported TLS backend".into()),
        }
    }
}

impl SessionTransport for LocalWebSocketSessionTransport {
    fn recv(&mut self) -> Result<SessionIncoming, String> {
        if let Some(code) = self.pending_flush {
            self.pending_flush = buffered_write(self.socket.flush(), code)?;
        }
        let now = Instant::now();
        if self.probe.draining.is_some()
            || (self.probe.deadline.is_none() && now >= self.probe.next)
        {
            let stream = Self::stream(&self.socket)?;
            let drained = stream.drained();
            let backlog = self.pending_flush.is_some() || drained < stream.written;
            if self.probe.deadline.is_none() {
                self.probe.draining = backlog.then_some(drained);
            } else {
                self.probe.progress(now, drained, backlog);
            }
        }
        self.probe.poll(now, |ping| {
            self.pending_flush = buffered_write(self.socket.send(ping), "SESSION_PING_FAILED")?;
            Ok(())
        })?;
        // Drain adjacent Pongs without sleeping, but yield to lease checks even under a flood.
        for _ in 0..16 {
            return match self.socket.read() {
                Ok(Message::Pong(payload)) => {
                    self.probe.pong(Instant::now(), &payload);
                    continue;
                }
                Ok(Message::Text(text)) => Ok(SessionIncoming::Text(text.to_string())),
                Ok(Message::Ping(payload)) => Ok(SessionIncoming::Ping(payload.to_vec())),
                Ok(Message::Close(frame)) => Ok(SessionIncoming::Close {
                    code: frame.as_ref().map(|frame| frame.code.into()),
                    reason: frame
                        .map(|frame| frame.reason.to_string())
                        .unwrap_or_default(),
                }),
                // Binary / Frame are not part of the reach protocol.
                Ok(_) => Ok(SessionIncoming::WouldBlock),
                Err(tungstenite::Error::Io(error))
                    if error.kind() == std::io::ErrorKind::WouldBlock =>
                {
                    Ok(SessionIncoming::WouldBlock)
                }
                Err(_) => Err("SESSION_READ_FAILED".to_owned()),
            };
        }
        Ok(SessionIncoming::WouldBlock)
    }

    fn send(&mut self, text: &str) -> Result<(), String> {
        self.pending_flush = buffered_write(
            self.socket.send(Message::Text(text.into())),
            "SESSION_SEND_FAILED",
        )?;
        Ok(())
    }

    fn send_pong(&mut self, payload: &[u8]) -> Result<(), String> {
        self.pending_flush = buffered_write(
            self.socket.send(Message::Pong(payload.to_vec().into())),
            "SESSION_PONG_FAILED",
        )?;
        Ok(())
    }

    fn close(&mut self, code: u16, reason: &str) -> Result<(), String> {
        let frame = CloseFrame {
            code: code.into(),
            reason: reason.into(),
        };
        self.socket
            .close(Some(frame))
            .map_err(|_| "SESSION_CLOSE_FAILED".to_owned())
    }
}

/// Concrete factory that opens pinned WebSocket sessions with a bounded
/// connection attempt.
pub struct LocalWebSocketSessionTransportFactory;

impl SessionTransportFactory for LocalWebSocketSessionTransportFactory {
    fn connect(
        &self,
        url: &str,
        token: &str,
        connection_timeout: Duration,
    ) -> Result<Box<dyn SessionTransport>, String> {
        connect_session(url, token, connection_timeout, None)
    }
}

fn connect_session(
    url: &str,
    token: &str,
    connection_timeout: Duration,
    connector: Option<tungstenite::Connector>,
) -> Result<Box<dyn SessionTransport>, String> {
    let origin = Origin::parse_ws_endpoint(url)?;
    // Try every resolved address within the one connection budget, so the
    // session connect agrees with the heartbeat on dual-stack hosts where
    // `localhost` resolves to both `::1` and `127.0.0.1`.
    let addresses = resolve_addresses(&origin.host, origin.port, origin.scheme == "ws")?;
    let stream = connect_try_all(&addresses, connection_timeout)
        .map_err(|_| "SESSION_CONNECT_FAILED".to_owned())?;
    // Bound the HTTP upgrade read too; a stalled Gateway cannot hang us.
    stream
        .set_read_timeout(Some(connection_timeout))
        .map_err(|_| "failed to set session read timeout".to_owned())?;
    stream
        .set_write_timeout(Some(connection_timeout))
        .map_err(|_| "failed to set session write timeout".to_owned())?;

    let separator = if url.contains('?') { '&' } else { '?' };
    let session_url = format!("{url}{separator}token={token}");
    let request = session_url
        .into_client_request()
        .map_err(|_| "invalid session URL".to_owned())?;
    let (socket, response) =
        tungstenite::client_tls_with_config(request, SessionStream::new(stream), None, connector)
            .map_err(|_| "session upgrade failed".to_owned())?;
    // A successful WebSocket upgrade is HTTP 101 Switching Protocols, not
    // a 2xx response.
    if response.status().as_u16() != 101 {
        return Err(format!("session upgrade rejected: {}", response.status()));
    }
    LocalWebSocketSessionTransport::stream(&socket)?
        .tcp
        .set_nonblocking(true)
        .map_err(|_| "failed to set session socket non-blocking".to_owned())?;
    Ok(Box::new(LocalWebSocketSessionTransport {
        socket,
        probe: SessionProbe::new(Instant::now()),
        pending_flush: None,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::config::GatewayConfig;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    #[test]
    fn probes_match_only_the_current_response_before_its_deadline() {
        let start = Instant::now();
        let at = |s| start + Duration::from_secs(s);
        let mut probe = SessionProbe::new(start);
        probe.poll(at(14), |_| panic!()).unwrap();
        probe.poll(at(15), |_| Ok(())).unwrap();
        probe.pong(at(16), &1u64.to_be_bytes());
        probe.poll(at(29), |_| panic!()).unwrap();
        probe.poll(at(30), |_| Ok(())).unwrap();
        probe.pong(at(31), &1u64.to_be_bytes());
        probe.pong(at(39), b"other");
        probe.poll(at(39), |_| panic!()).unwrap();
        probe.pong(at(40), &2u64.to_be_bytes());
        assert!(probe.poll(at(40), |_| panic!()).is_err());
        assert!(SessionProbe::new(start)
            .poll(at(15), |_| Err("send failed".into()))
            .is_err());
    }

    #[test]
    fn a_backlogged_probe_needs_real_write_progress_and_a_matching_pong() {
        let start = Instant::now();
        let at = |s| start + Duration::from_secs(s);
        let mut probe = SessionProbe::new(start);
        probe.draining = Some(0);
        probe.poll(at(15), |_| Ok(())).unwrap();
        probe.progress(at(23), 4096, true);
        probe.poll(at(26), |_| panic!()).unwrap();
        probe.progress(at(30), 8192, false);
        probe.progress(at(35), 12288, false); // Later writes cannot mask a missing Pong.
        probe.pong(at(36), b"other");
        assert!(probe.poll(at(40), |_| panic!()).is_err());

        let mut stalled = SessionProbe::new(start);
        stalled.draining = Some(50);
        stalled.poll(at(15), |_| Ok(())).unwrap();
        stalled.progress(at(23), 50, true);
        assert!(stalled.poll(at(25), |_| panic!()).is_err());
    }

    #[test]
    fn control_frames_retry_only_transient_flush_failures() {
        use std::io::ErrorKind;
        let code = "SESSION_PING_FAILED";
        let blocked = tungstenite::Error::Io(ErrorKind::WouldBlock.into());
        let closed = tungstenite::Error::Io(ErrorKind::BrokenPipe.into());
        assert_eq!(buffered_write(Err(blocked), code).unwrap(), Some(code));
        assert_eq!(buffered_write(Ok(()), code).unwrap(), None);
        assert_eq!(buffered_write(Err(closed), code).unwrap_err(), code);
    }

    #[test]
    #[cfg(unix)]
    fn slow_reader_gets_the_buffered_reply_once_then_the_next_frame() {
        use tungstenite::protocol::Role;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let stream = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (peer, _) = listener.accept().unwrap();
        rustix::net::sockopt::set_socket_send_buffer_size(&stream, 8192).unwrap();
        stream.set_nonblocking(true).unwrap();
        peer.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let mut engine = LocalWebSocketSessionTransport {
            socket: WebSocket::from_raw_socket(
                tungstenite::stream::MaybeTlsStream::Plain(SessionStream::new(stream)),
                Role::Client,
                None,
            ),
            probe: SessionProbe::new(Instant::now()),
            pending_flush: None,
        };
        let reply = "x".repeat(1024 * 1024);
        engine.send(&reply).unwrap();
        assert_eq!(engine.pending_flush, Some("SESSION_SEND_FAILED"));
        engine.probe.next = Instant::now();
        engine.recv().unwrap();
        assert!(engine.probe.draining.is_some());
        let initial_deadline = engine.probe.deadline.unwrap();
        let (sent, next) = std::sync::mpsc::channel();
        let reader = std::thread::spawn(move || {
            let mut server = WebSocket::from_raw_socket(peer, Role::Server, None);
            assert_eq!(server.read().unwrap(), Message::Text(reply.into()));
            // Delay the automatic Pong until after we check the deadline.
            next.recv_timeout(Duration::from_secs(5)).unwrap();
            assert!(matches!(server.read().unwrap(), Message::Ping(_)));
            assert_eq!(server.read().unwrap(), Message::Text("next".into()));
        });
        let deadline = Instant::now() + Duration::from_secs(5);
        while engine.pending_flush.is_some() || engine.probe.draining.is_some() {
            assert!(Instant::now() < deadline);
            engine.recv().unwrap();
            std::thread::sleep(Duration::from_millis(1));
        }
        assert!(engine.probe.deadline.unwrap() > initial_deadline);
        engine.send("next").unwrap();
        sent.send(()).unwrap();
        reader.join().unwrap();
    }

    #[test]
    fn loopback_peer_can_probe_while_engine_waits_for_pong() {
        use tungstenite::protocol::Role;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let stream = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (peer, _) = listener.accept().unwrap();
        for s in [&stream, &peer] {
            s.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        }
        let mut server = WebSocket::from_raw_socket(peer, Role::Server, None);
        let mut engine = LocalWebSocketSessionTransport {
            socket: WebSocket::from_raw_socket(
                tungstenite::stream::MaybeTlsStream::Plain(SessionStream::new(stream)),
                Role::Client,
                None,
            ),
            probe: SessionProbe::new(Instant::now() - PROBE_INTERVAL),
            pending_flush: None,
        };
        server.send(Message::Ping(vec![9].into())).unwrap();
        let SessionIncoming::Ping(payload) = engine.recv().unwrap() else {
            panic!()
        };
        engine.send_pong(&payload).unwrap();
        assert!(matches!(server.read().unwrap(), Message::Ping(_)));
        assert!(matches!(server.read().unwrap(), Message::Pong(p) if p.as_ref() == [9]));
        server.send(Message::Text("next".into())).unwrap();
        assert_eq!(engine.recv().unwrap(), SessionIncoming::Text("next".into()));
        assert!(engine.probe.deadline.is_none());
    }

    #[test]
    fn rfc3339_round_trips_epoch_millis() {
        let millis = rfc3339_to_epoch_millis("2026-09-03T12:00:00Z").unwrap();
        assert_eq!(
            millis,
            rfc3339_to_epoch_millis("2026-09-03T12:00:00.000Z").unwrap()
        );
        // The RFC3339 formatter drops a zero subsecond fraction.
        assert_eq!(epoch_millis_to_rfc3339(millis), "2026-09-03T12:00:00Z");
        assert!(rfc3339_to_epoch_millis("not-a-time").is_err());
    }

    #[test]
    fn heartbeat_response_maps_credentials_to_lease() {
        let response: HeartbeatResponse = serde_json::from_str(
            r#"{"intervalSeconds":5,"endpoint":"/session","token":"t","sessionId":"s","leaseExpiresAt":"2026-09-03T12:00:00Z"}"#,
        )
        .unwrap();
        match response.to_outcome().unwrap() {
            HeartbeatOutcome::Lease(lease) => {
                assert_eq!(lease.token, "t");
                assert_eq!(lease.session_id, "s");
                assert_eq!(lease.endpoint, "/session");
                assert!(lease.is_valid());
            }
            other => panic!("expected lease, got {other:?}"),
        }
    }

    #[test]
    fn lease_debug_never_discloses_credentials_or_token_bearing_endpoints() {
        let secret = "PRIVATE_SENTINEL\nFORGED_LOG".repeat(1000);
        let lease = Lease {
            token: secret.clone(),
            session_id: secret.clone(),
            endpoint: secret.clone(),
            lease_expires_at_ms: 1,
            interval: Duration::from_secs(1),
        };
        for debug in [
            format!("{lease:?}"),
            format!("{:?}", HeartbeatOutcome::Lease(lease)),
        ] {
            assert!(!debug.contains("PRIVATE_SENTINEL"));
            assert!(!debug.contains('\n'));
            assert!(debug.len() < 300);
        }
    }

    #[test]
    fn heartbeat_status_and_websocket_rejection_do_not_echo_peer_headers_or_bodies() {
        for websocket in [false, true] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let peer = std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(2)))
                    .unwrap();
                let mut request = Vec::new();
                let mut buffer = [0; 4096];
                loop {
                    let n = stream.read(&mut buffer).unwrap();
                    if n == 0 {
                        break;
                    }
                    request.extend_from_slice(&buffer[..n]);
                    if websocket && request.windows(4).any(|value| value == b"\r\n\r\n") {
                        break;
                    }
                }
                let body = "private-body-sentinel";
                write!(stream, "HTTP/1.1 403 Forbidden\r\nX-Private: private-token-sentinel\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            });
            let error = if websocket {
                LocalWebSocketSessionTransportFactory
                    .connect(
                        &format!("ws://{address}/session"),
                        "private-token-sentinel",
                        Duration::from_secs(2),
                    )
                    .err()
                    .unwrap()
            } else {
                heartbeat_transport(loopback_gateway_config(address), Duration::from_secs(2))
                    .heartbeat()
                    .unwrap_err()
            };
            peer.join().unwrap();
            assert!(!error.contains("sentinel"));
            assert!(!error.contains('\n'));
            assert!(error.len() < 128);
        }
    }

    #[test]
    fn heartbeat_response_without_credentials_is_idle() {
        let response: HeartbeatResponse =
            serde_json::from_str(r#"{"intervalSeconds":120}"#).unwrap();
        assert_eq!(
            response.to_outcome().unwrap(),
            HeartbeatOutcome::Idle {
                interval: Duration::from_secs(120)
            }
        );
        let partial: HeartbeatResponse =
            serde_json::from_str(r#"{"intervalSeconds":5,"endpoint":"/session","token":"t"}"#)
                .unwrap();
        assert!(matches!(
            partial.to_outcome().unwrap(),
            HeartbeatOutcome::Idle { .. }
        ));
    }

    /// A heartbeat transport pointed at a live loopback listener.
    fn heartbeat_transport(
        config: GatewayConfig,
        io_timeout: Duration,
    ) -> LocalHttpHeartbeatTransport {
        LocalHttpHeartbeatTransport::new(config, "test-device", io_timeout).with_hardware(
            super::super::hardware::HardwareDescriptor {
                kind: "server".into(),
                model: "Example server".into(),
                os: "Linux".into(),
                os_version: "1.0".into(),
                arch: "aarch64".into(),
            },
        )
    }

    fn loopback_gateway_config(address: std::net::SocketAddr) -> GatewayConfig {
        GatewayConfig::new(&format!("http://{address}")).expect("loopback URL parses")
    }

    #[test]
    fn connect_tries_every_address_within_the_budget() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let live = listener.local_addr().unwrap();
        // A freed loopback port refuses connections: bind and drop.
        let refused = {
            let probe = TcpListener::bind("127.0.0.1:0").unwrap();
            probe.local_addr().unwrap()
        };
        // The first address is refused; the connect must fall through to the
        // listening address instead of giving up.
        let stream = connect_try_all(&[refused, live], Duration::from_secs(2)).unwrap();
        assert_eq!(stream.peer_addr().unwrap(), live);

        // A zero budget fails fast and reports an error rather than waiting.
        assert!(connect_try_all(&[live], Duration::ZERO).is_err());
    }

    #[test]
    fn heartbeat_succeeds_against_a_local_gateway() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            // Drain the request to EOF (the client sends Connection: close) so
            // closing with unread data does not RST the response back.
            let mut request = String::new();
            stream.read_to_string(&mut request).unwrap();
            let payload: serde_json::Value =
                serde_json::from_str(request.split("\r\n\r\n").nth(1).unwrap()).unwrap();
            assert_eq!(payload["device"]["engineVersion"], crate::ENGINE_VERSION);
            assert_eq!(
                payload["device"]["hardware"],
                serde_json::json!({"kind":"server","model":"Example server","os":"Linux","osVersion":"1.0","arch":"aarch64"})
            );
            let body = r#"{"intervalSeconds":30}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(response.as_bytes()).unwrap();
        });
        let mut transport =
            heartbeat_transport(loopback_gateway_config(address), Duration::from_secs(2));
        match transport.heartbeat().unwrap() {
            HeartbeatOutcome::Idle { interval } => {
                assert_eq!(interval, Duration::from_secs(30))
            }
            other => panic!("expected an idle interval, got {other:?}"),
        }
    }

    #[test]
    fn heartbeat_times_out_when_gateway_never_responds() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        // Accept the connection but hold it open without replying; the read
        // timeout must bound the heartbeat instead of hanging the engine.
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 4096];
            let _ = stream.read(&mut request);
            std::thread::sleep(Duration::from_secs(5));
        });
        let mut transport =
            heartbeat_transport(loopback_gateway_config(address), Duration::from_millis(200));
        let started = Instant::now();
        assert!(transport.heartbeat().is_err());
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "heartbeat did not honor its I/O timeout"
        );
    }

    #[test]
    fn heartbeat_rejects_an_oversized_response() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        // Stream more bytes than the cap; the client must stop buffering and
        // fail instead of growing memory without bound.
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 4096];
            let _ = stream.read(&mut request);
            let junk = "x".repeat(MAX_HEARTBEAT_RESPONSE_BYTES + 1);
            stream.write_all(junk.as_bytes()).unwrap();
            std::thread::sleep(Duration::from_secs(1));
        });
        let mut transport =
            heartbeat_transport(loopback_gateway_config(address), Duration::from_secs(2));
        let error = transport.heartbeat().unwrap_err();
        assert!(error.contains("size limit"), "{error}");
    }
}
