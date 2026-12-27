## Purpose

Defines the bounded, authenticated session transport between a Reach engine and its local gateway.

## Requirements

### Requirement: Authenticated renewable engine session
The gateway SHALL accept an Engine WebSocket connection only when it presents the currently issued, unexpired session token and no session WebSocket is live.

#### Scenario: Required authenticated renewable engine session behavior
- **WHEN** the Gateway accepts or uses an Engine WebSocket
- **THEN** On successful upgrade it MUST consume the token, retain the Agent-controlled session state, and bind the WebSocket to the issued session id and lease.
- **AND** The gateway MUST reject a connection with a missing, invalid, expired, already-consumed token, wrong configured origin, or while another session WebSocket is open; rejection MUST not create a session.
- **AND** After accepting the session, the Gateway is the sole originator of data-plane filesystem `request` envelopes on that socket; the connected Engine is the executor.
- **AND** The gateway MUST wait for valid `session.ready` before forwarding data-plane requests.

#### Scenario: Engine connects with issued credentials
- **WHEN** an Engine connects with the currently issued token before its 30-second expiry and no session is live
- **THEN** the gateway accepts the WebSocket, consumes the token, binds the session id and lease, and waits for Engine readiness

#### Scenario: Invalid credential is rejected
- **WHEN** a client connects with no token, a stale or consumed token, an endpoint for a different configured origin, or while another session WebSocket remains open
- **THEN** the gateway rejects the WebSocket upgrade and does not create a second session

#### Scenario: Ready Engine receives an Agent RPC
- **WHEN** a session is live and ready and an Agent filesystem request is valid
- **THEN** the gateway sends a complete `reach-rpc/1.0` request envelope to the Engine and waits for the matching `response` or `error`

### Requirement: Agent-controlled session closure and Engine policy closure
The gateway SHALL keep a ready session open until the Agent requests close, the Engine reports policy closure, or the transport ends. On Agent close it MUST send `session.close` and stop forwarding new data-plane requests. On Engine `session.closed`, timeout, lease expiry, or transport closure it MUST clear the live session binding, expose the closure reason, and require a new Agent open request before issuing another token.

#### Scenario: Engine expires an abandoned lease
- **WHEN** the Engine sends `session.closed` with reason `lease_expired`
- **THEN** the gateway clears the live session and reports the closure without attempting to reuse the old session id

### Requirement: Bounded and valid session messages
The gateway SHALL reject WebSocket text messages larger than 1 MiB and SHALL close a session after the Engine or Gateway policy deadline.

#### Scenario: Required bounded and valid session messages behavior
- **WHEN** the Gateway accepts or uses an Engine WebSocket
- **THEN** Every data-plane request the gateway sends MUST be a complete `reach-rpc` version `1.0` request envelope with non-empty `sessionId`, `requestId`, and `method`, object `params`, and a session id equal to the bound connection.
- **AND** The Engine MUST answer each such request with a `response` or `error` that echoes `requestId`.
- **AND** The gateway MUST relay valid session control messages and MUST ignore inbound Engine filesystem `request` envelopes for dispatch purposes.
- **AND** Malformed data-plane or control messages MUST NOT dispatch filesystem work.

#### Scenario: Reject incomplete request envelope
- **WHEN** a session party sends a filesystem request missing `requestId` or using another protocol or version
- **THEN** the peer responds with `INVALID_PARAMS` without dispatching the request

#### Scenario: Reject a request for another session
- **WHEN** a party sends an otherwise valid request whose `sessionId` differs from the WebSocket session identifier
- **THEN** the peer responds with `INVALID_PARAMS`

#### Scenario: Bound a stalled or oversized session
- **WHEN** a session exceeds its hard timeout, idle timeout, or text-message limit
- **THEN** the gateway closes it and releases its session resources

#### Scenario: Reject oversized frames before application buffering
- **WHEN** an engine peer sends a WebSocket text frame larger than 1 MiB
- **THEN** the WebSocket layer rejects the frame via `maxPayload` and the gateway closes the session without treating the oversized payload as a valid RPC message

#### Scenario: Engine-originated filesystem requests are not dispatched by gateway
- **WHEN** the engine sends a `type=request` filesystem envelope on the live session
- **THEN** the gateway does not execute filesystem operations against a gateway-local workspace

### Requirement: Local session RPC proxy
While a ready Engine session is live and not draining, the gateway SHALL accept JSON `POST /session/rpc` bodies with `requestId`, `method`, object `params`, and any required permission. Callers MAY omit `type`, `protocol`, `version`, and `sessionId`; the gateway MUST fill and validate them before forwarding a complete `reach-rpc/1.0` envelope to the bound Engine.

#### Scenario: Required local session rpc proxy behavior
- **WHEN** the Gateway accepts or uses an Engine WebSocket
- **THEN** The gateway MUST return the Engine’s `response` or `error` payload to the HTTP caller.
- **AND** When no ready session is live or draining has started, the gateway MUST return HTTP 409 or 503 without inventing filesystem results.
- **AND** Mutation methods MUST pass grant validation before forward as required by `gateway-write-grants`.
- **AND** The gateway MUST reject nested `tool.call` (a `tool.call` whose unwrap leaves a `tool.call`, or whose unwrap fails) with `INVALID_PARAMS` before grant matching and MUST NOT forward it.
- **AND** The gateway MUST allow at most 16 concurrent pending forwarded RPCs; an additional request while 16 are outstanding MUST return HTTP 503 without forwarding.
- **AND** When a forwarded RPC exceeds the session RPC timeout, the gateway MUST fail that waiter with an error, close the live session WebSocket to abort in-flight Engine work, and fail any other pending waiters for that session.
- **AND** Timed-out request identifiers MUST be retained in a bounded set that survives session teardown, and a later retry of a timed-out `requestId` MUST be rejected as a duplicate (HTTP 409) rather than re-executed, because the Engine may already have applied the timed-out mutation on disk.

#### Scenario: Forward a read through the gateway
- **WHEN** an engine session is live and a caller POSTs a valid `fs.read` envelope to `/session/rpc`
- **THEN** the gateway forwards the request, waits for the engine reply, and returns that result to the caller

#### Scenario: Fill omitted HTTP envelope fields
- **WHEN** a ready Engine session is live and a caller POSTs a valid read body with `requestId`, `method`, and `params` but without `type`, `protocol`, `version`, or `sessionId`
- **THEN** the gateway fills `type: request`, `protocol: reach-rpc`, `version: 1.0`, and the live session id, validates the complete envelope, and forwards it to the bound Engine

#### Scenario: Reject explicit invalid HTTP envelope fields
- **WHEN** a ready Engine session is live and a caller explicitly supplies an invalid `type`, protocol, or version, or a different `sessionId`
- **THEN** the gateway returns HTTP 400 with `INVALID_PARAMS` without forwarding the request

#### Scenario: Reject RPC without a live session
- **WHEN** a caller POSTs to `/session/rpc` while no engine WebSocket is live
- **THEN** the gateway returns an error status and does not fabricate filesystem data

#### Scenario: Reject RPC while session is draining
- **WHEN** a caller posts to `/session/rpc` after Agent close, Engine expiry, or timeout has begun draining
- **THEN** the gateway returns an error status and does not forward the request

#### Scenario: Reject nested tool.call before forward
- **WHEN** a caller POSTs `tool.call` whose nested leaf method is still `tool.call`
- **THEN** the gateway returns `INVALID_PARAMS` and does not forward the envelope to the Engine

#### Scenario: Cap concurrent pending RPCs
- **WHEN** 16 forwarded RPCs are already awaiting Engine replies and a caller POSTs another `/session/rpc`
- **THEN** the gateway returns HTTP 503 and does not forward the new request

#### Scenario: Timeout closes the live session
- **WHEN** a forwarded `/session/rpc` exceeds the session RPC timeout before an Engine reply arrives
- **THEN** the gateway returns an error to that caller, closes the live session WebSocket, rejects other pending RPC waiters for that session, and retains the timed-out `requestId` for later duplicate rejection

#### Scenario: Retry of a timed-out requestId is rejected after reconnect
- **WHEN** a caller retries a `requestId` that previously timed out, after the session has been re-established
- **THEN** the gateway rejects the retry as a duplicate and does not forward it

### Requirement: Connecting session timeout
The gateway SHALL close a live Engine WebSocket that has not sent a valid `session.ready` within a connecting bound. The default bound MUST be 15 seconds and MUST be overridable for tests. After that close, the live session binding MUST be cleared so a later Agent `/session/open` is accepted. The gateway MUST still reject `/session/open` with `session already active` while a live WebSocket exists, including during the connecting window.

#### Scenario: Engine connects but never becomes ready
- **WHEN** an Engine WebSocket upgrades successfully and does not send valid `session.ready` before the connecting bound
- **THEN** the gateway closes that WebSocket and a subsequent `/session/open` succeeds

#### Scenario: Open remains rejected while connecting
- **WHEN** an Engine WebSocket is live and has not yet sent `session.ready`
- **THEN** `/session/open` returns HTTP 409 with `session already active`

### Requirement: Repeated readiness refreshes session metadata
The Gateway SHALL accept a valid `session.ready` that arrives after the bound session is already ready, and treat it as a metadata refresh. It SHALL replace the cached `workspaces`, `processWorkspaces`, `workspaceGenerations` and `methods`, publish a session state event, and keep forwarding without closing the session. A refresh with a different `sessionId` or authenticated `engineId` SHALL be rejected with `INVALID_PARAMS` and leave the cached metadata unchanged.

#### Scenario: Workspace discovery reflects a refresh
- **WHEN** a ready session receives a refreshed `session.ready` that adds workspace `docs`
- **THEN** a subsequent `list_workspaces` for that device returns `docs` without reopening the session

#### Scenario: Mismatched refresh is rejected
- **WHEN** a refreshed `session.ready` names a different `sessionId`
- **THEN** the Gateway replies with `INVALID_PARAMS` and keeps the previous workspace metadata

#### Scenario: In-flight requests are unaffected by refresh
- **WHEN** a refreshed `session.ready` arrives while an RPC is pending
- **THEN** the pending RPC still completes or times out under its original rules

### Requirement: Malformed ingress is isolated
The Gateway MUST catch HTTP and upgrade request-target parsing errors and return 400. Rejected upgrade sockets MUST be destroyed after the response is written, even when the client keeps its write side open. It MUST parse Engine JSON as unknown and validate object and message schemas before accessing fields or resolving RPC waiters. Invalid payloads MUST be rejected without terminating the shared process or disrupting another Engine session.

#### Scenario: Malformed targets and primitive Engine frames
- **WHEN** a client sends an invalid URL target or an Engine sends null, an array, a primitive, or an invalid response/control object
- **THEN** the Gateway remains alive, health succeeds, and another Engine session completes RPC

#### Scenario: Malformed upgrade from a half-open client
- **WHEN** an upgrade request has an invalid target and the client keeps its write side open after receiving 400
- **THEN** the Gateway destroys its accepted socket without waiting for the client's FIN

### Requirement: Serialized response byte budget
Engine responses MUST fit the shared 1 MiB serialized WebSocket budget, counting JSON escaping and envelope fields including requestId. Results exceeding that budget MUST return RESPONSE_TOO_LARGE without closing the session. The limit MUST agree with fixtures/rpc-limits.json and Gateway policy.

#### Scenario: Long or heavily escaped file content
- **WHEN** fs.read would exceed the budget through a long line, UTF-8 bytes or JSON escaping
- **THEN** a bounded error is returned and subsequent RPCs on that session and another Engine session succeed

### Requirement: Bounded WebSocket failure detection
The Gateway SHALL probe ready Engine WebSockets with standard Ping frames at least every 15 seconds by default. Only a matching Pong on the same socket SHALL satisfy the outstanding probe. The 10-second deadline SHALL restart on progress receiving an outstanding RPC reply. Probes MUST NOT renew a lease, reset application idle time or acknowledge an RPC.

#### Scenario: Engine reply delays a Pong
- **WHEN** an outstanding RPC response continues to arrive in chunks while the Gateway awaits a Pong
- **THEN** each chunk MAY extend the Pong deadline without changing the RPC or close deadlines
- **AND** a stalled transfer, a readiness refresh or an unrelated Pong MUST NOT keep the probe alive

#### Scenario: Unresponsive peer with no close frame
- **WHEN** a probe fails to send or the matching Pong deadline passes
- **THEN** the Gateway stops forwarding, fails outstanding waiters once and releases the failed binding without waiting for the full lease
- **AND** it reports a transport failure, preserves duplicate protection and requires a fresh Agent open

#### Scenario: Responsive transport with a lost application reply
- **WHEN** a credential acknowledgment times out while the socket answers probes
- **THEN** the Gateway checks liveness promptly and preserves the original RPC deadline
- **AND** a Pong alone neither confirms delivery nor triggers replay

#### Scenario: Probes during application inactivity
- **WHEN** both peers answer probes but no application activity extends the idle window
- **THEN** the ordinary idle and lease bounds still apply

### Requirement: Bounded session close and socket isolation
The Gateway SHALL stop forwarding when close starts and release an unresponsive closing socket within 10 seconds by default, even if control frames continue. Cleanup, replies and timers MUST affect only the socket that owns them.

#### Scenario: Close stalls despite a responsive peer
- **WHEN** the Agent requests closure and the peer never completes the close handshake
- **THEN** the binding leaves closing by the close deadline and reports an unconfirmed disconnect without asserting successful remote cleanup

#### Scenario: Stale callbacks after a new open
- **WHEN** a stale Pong, reply, timer or close callback arrives after a replacement socket becomes ready
- **THEN** the replacement keeps its timers, pending work and ownership, and other Engines remain unaffected

### Requirement: Gateway forwarding preserves failure provenance
The Gateway SHALL report liveness, policy, validation, duplicate, capacity, serialization and deadline failures before handoff separately from attempted delivery, local reply expiry, transport loss and valid Engine errors. Controller responses SHALL expose the Gateway reference in `X-Reach-Diagnostic-Id` and bounded code, stage and execution headers for failures without changing HTTP status or application payload.

#### Scenario: Refused before forwarding
- **WHEN** the deadline is already exhausted, a duplicate arrives, the pending limit is reached or the envelope exceeds the frame limit
- **THEN** no send or rpc.started occurs, and one terminal record identifies the correct local cause without fabricating a session closure

#### Scenario: Send or reply fails
- **WHEN** sending was attempted and an asynchronous send failure, missing valid reply or disconnect prevents confirmation
- **THEN** diagnostics identify the observed cause and uncertain execution, and preserve duplicate protection across teardown
- **AND** neither a Pong nor a malformed reply establishes success

#### Scenario: Valid Engine error
- **WHEN** the active socket returns a validated matching error
- **THEN** diagnostics identify the Engine stage and safe code, separately from local timeout or transport loss

### Requirement: Waiter evidence is isolated
The Gateway SHALL finalize each waiter once under its owning socket and diagnostic reference. Existing shorter caller deadlines, hard session timeout teardown, deduplication windows and concurrency limits MUST remain enforced.

#### Scenario: Session timeout interrupts other work
- **WHEN** one session timeout closes a socket with multiple requests outstanding
- **THEN** the triggering request reports its timeout and other waiters report transport loss with their own references
- **AND** later timers, callbacks or replies cannot reclassify a settled request or affect a replacement session

#### Scenario: Policy changes after dispatch
- **WHEN** authorization is withdrawn after handoff and the reply must be withheld
- **THEN** access remains denied, private data is withheld and operator evidence retains the dispatch without asserting that the operation was prevented
