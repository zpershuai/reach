# Spec Delta

## MODIFIED Requirements

### Requirement: Authenticated Streamable HTTP transport
The Gateway SHALL serve `/mcp` before Engine routing, authenticate every method with the Controller token, a valid delegated credential or an OAuth access token (see mcp-oauth), reject unapproved supplied Origins, and permit unauthenticated use only on loopback.

#### Scenario: Required authenticated streamable http transport behavior
- **WHEN** a client uses an HTTP MCP session
- **THEN** it SHALL negotiate MCP 2025-03-26, 2025-06-18 or 2025-11-25, validate subsequent protocol headers, acknowledge notifications with empty 202, support GET notification streams, and support March batches after initialization.
- **AND** Received HTTP bodies MUST be bounded to 64 KiB; internal RPC metadata MUST NOT reduce this allowance, while forwarded WebSocket envelopes remain bounded.

#### Scenario: Latest handshake for dedicated desktop clients
- **WHEN** an authenticated OAuth principal configured for required desktop delivery initializes with an older handshake version
- **THEN** its only supported handshake version is 2025-11-25 and the Gateway offers that revision
- **AND** subsequent requests must use that revision and explicit URL capability remains necessary for prompting
- **AND** prefer, legacy and unconfigured principals retain their existing negotiation behavior

#### Scenario: Missing credentials
- **WHEN** an authenticated Gateway receives an MCP request without a valid credential
- **THEN** it returns 401 before creating any session

#### Scenario: Session lifecycle
- **WHEN** a client initializes successfully
- **THEN** it receives a secure Mcp-Session-Id; later missing ids receive 400 and unknown or expired ids receive 404

### Requirement: Tool list change notifications
The Gateway SHALL advertise `capabilities.tools.listChanged: true` and offer an authenticated SSE notification stream through GET `/mcp`. Ordinary POST calls SHALL return JSON. Only a call that issues an elicitation uses a request-associated POST event stream. The stream MUST enforce the same Origin, protocol-version and session-principal checks as other MCP requests and require an Accept header containing `text/event-stream`.

#### Scenario: Subscribe or reconnect
- **WHEN** an initialized MCP client opens or reopens its notification stream
- **THEN** it receives `notifications/tools/list_changed` and can fetch the current tool definitions through `tools/list`
- **AND** a stream opened before `notifications/initialized` waits for that notification before sending its tool-list invalidation

#### Scenario: Catalog invalidation
- **WHEN** the server signals a change to its tool catalog
- **THEN** each subscribed MCP session receives a tool-list change notification on its own stream
- **AND** invalidations without a stream coalesce until reconnection; ordinary tool calls and Engine heartbeats do not generate invalidations

#### Scenario: Stream bounds and lifecycle
- **WHEN** a client replaces or disconnects its notification stream
- **THEN** only one stream remains for that MCP session and stream disconnection alone does not retire the MCP session or close Engine ownership
- **AND** slow-reader buffering is bounded to 1 MiB and keepalives do not extend the MCP idle TTL
- **AND** retirement and Gateway closure end the stream; OAuth expiration or revocation closes it by the next 15-second authorization check
- **AND** the stream carries no POST responses or console audit events and does not promise event replay

### Requirement: Bounded owned sessions
HTTP sessions SHALL serialize tool dispatch with bounded queues and expire after configurable inactivity. Engine cleanup on DELETE, expiry, or shutdown SHALL affect only owned sessions; OAuth ownership MAY span multiple HTTP MCP sessions as defined below.

#### Scenario: Required bounded owned sessions behavior
- **WHEN** a client uses an HTTP MCP session
- **THEN** Reading bodies, queued work, and running requests SHALL count toward per-session admission limits. One additional bounded read slot SHALL be reserved for an outstanding server request when normal admission is full. It MUST NOT admit ordinary work.
- **AND** Body reads SHALL prevent idle expiry within the request budget.
- **AND** Retirement SHALL immediately schedule serialized cleanup and reject subsequent tool dispatch, including requests still reading or queued.
- **AND** Requests SHALL use a configurable response budget defaulting to 25 seconds.
- **AND** The Gateway SHALL bound active HTTP sessions and preserve failed cleanup for retry.

#### Scenario: Another controller owns the Engine
- **WHEN** an MCP session tries to connect to an Engine already held by another owner
- **THEN** the tool returns ENGINE_BUSY and leaves the existing session intact

#### Scenario: Delete an owner
- **WHEN** the client deletes its MCP session
- **THEN** its owned Engine sessions drain and later requests using that MCP id receive 404

#### Scenario: Delete while a request is reading or queued
- **WHEN** DELETE retires a session with a POST still reading its body or waiting for dispatch
- **THEN** that POST receives 404 without opening an Engine intent or forwarding a mutation; already running work drains before cleanup

#### Scenario: Slow body within the response budget
- **WHEN** an admitted POST is still reading its body past the idle TTL but within the response budget
- **THEN** the session remains active and the request counts toward admission limits until it completes or fails

#### Scenario: Request discovers an expired session
- **WHEN** a request finds an idle session past its TTL before the next sweep
- **THEN** it returns 404 and immediately schedules owned Engine cleanup

#### Scenario: Near-limit write
- **WHEN** a valid MCP write fits within the 64 KiB received body limit but added internal metadata expands its RPC envelope
- **THEN** the Gateway accepts it while retaining RPC validation and the WebSocket envelope limit

## ADDED Requirements

### Requirement: Request-associated elicitation stream
The Gateway SHALL deliver each server request and the final tool response on the original POST event stream, with independent JSON-RPC IDs for the two directions. GET notification streams MUST remain independent. A started stream MUST end within the original response budget and MUST NOT be replayed.

#### Scenario: Prompt and response
- **WHEN** an eligible tools/call issues an elicitation
- **THEN** the client receives the server request before the final result without opening a GET stream
- **AND** following a valid reply the Gateway sends exactly one final response with the original call ID and ends the stream

#### Scenario: Pending stream ends
- **WHEN** the deadline expires, the writer stalls, the pending POST disconnects, authority is lost, the session retires or the Gateway closes
- **THEN** the Gateway releases the waiter and its reserved capacity, bounds buffering to 1 MiB, and ends any open stream without a second HTTP response or automatic replay
- **AND** an unrelated GET disconnect has no effect on the pending POST

### Requirement: Bounded response admission
A single JSON-RPC response POST SHALL pass the existing authentication, Origin, version, session, content and body limits. A matching response MUST settle the server request independently of queued tool dispatch and receive empty HTTP 202. No response may execute a tool.

#### Scenario: Busy session
- **WHEN** normal admission is full behind a waiting call and the matching client response arrives
- **THEN** the reply can complete within the original deadline, including with an ordinary queue limit of one
- **AND** extra calls cannot use response capacity to skip the queue

#### Scenario: Control messages during navigation
- **WHEN** a single authenticated ping or cancellation notification arrives while the tool call awaits navigation
- **THEN** the Gateway handles it without waiting for serialized tool dispatch, even with a full queue
- **AND** cancellation interrupts only the original tool call with the matching request ID, session, user and grant
- **AND** a late navigation response cannot restore the cancelled request

#### Scenario: Invalid response envelope
- **WHEN** a batch, a response containing both result and error, or a request mixed with response fields is submitted as an elicitation reply
- **THEN** the Gateway rejects it without dispatch or echoing the payload and maintains the ordinary March batch contract
