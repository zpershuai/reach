## Purpose

Provides hosted, authenticated MCP access to registered Reach Engines.

## Requirements

### Requirement: Authenticated Streamable HTTP transport
The Gateway SHALL serve `/mcp` before Engine routing, authenticate every method with the Controller token or an OAuth access token (see mcp-oauth), reject unapproved supplied Origins, and permit unauthenticated use only on loopback.

#### Scenario: Required authenticated streamable http transport behavior
- **WHEN** a client uses an HTTP MCP session
- **THEN** It SHALL negotiate MCP 2025-03-26 or 2025-06-18, validate subsequent protocol headers, acknowledge notifications with empty 202, support GET notification streams, and support March batches after initialization.
- **AND** Received HTTP bodies MUST be bounded to 64 KiB; internal RPC metadata MUST NOT reduce this allowance, while forwarded WebSocket envelopes remain bounded.

#### Scenario: Missing credentials
- **WHEN** an authenticated Gateway receives an MCP request without the Controller token
- **THEN** it returns 401 before creating any session

#### Scenario: Session lifecycle
- **WHEN** a client initializes successfully
- **THEN** it receives a secure Mcp-Session-Id; later missing ids receive 400 and unknown or expired ids receive 404

### Requirement: Tool list change notifications
The Gateway SHALL advertise `capabilities.tools.listChanged: true` and offer an authenticated SSE notification stream through GET `/mcp`. POST requests SHALL continue returning JSON. The stream MUST enforce the same Origin, protocol-version and session-principal checks as other MCP requests and require an Accept header containing `text/event-stream`.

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
HTTP sessions SHALL serialize work with bounded queues and expire after configurable inactivity. Engine cleanup on DELETE, expiry, or shutdown SHALL affect only owned sessions; OAuth ownership MAY span multiple HTTP MCP sessions as defined below.

#### Scenario: Required bounded owned sessions behavior
- **WHEN** a client uses an HTTP MCP session
- **THEN** Reading bodies, queued work, and running requests SHALL count toward per-session admission limits.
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

### Requirement: OAuth Engine ownership spans MCP sessions
HTTP MCP sessions for one OAuth client SHALL share Engine ownership, including after token refresh. Different clients and Controller-token callers MUST remain isolated. After the last session expires, ownership SHALL survive one additional idle TTL for reconnection, then be cleaned up. Explicit deletion of the last session, console disconnection, and shutdown SHALL clean up without grace. Each transport session SHALL emit exactly one connection and one disconnection event.

#### Scenario: Workspace discovery and file read use separate MCP sessions
- **WHEN** one OAuth client's MCP session discovers an Engine's workspaces and a newly initialized session for that same client reads a file in a discovered workspace
- **THEN** the file call reuses the owned Engine session without `ENGINE_BUSY`
- **AND** an unrelated OAuth client attempting the same Engine receives `ENGINE_BUSY`

#### Scenario: Idle grace and explicit closure
- **WHEN** the last MCP session for an OAuth client expires from inactivity
- **THEN** a new session for that client can reuse the Engine during one idle TTL, after which unused ownership is cleaned up
- **AND** explicit deletion of the last MCP session closes ownership without waiting for that grace period

### Requirement: HTTP MCP sessions are attributed
Each HTTP MCP session SHALL keep the `clientInfo` name and version from its `initialize` request as its ingress label. Every RPC, denial and Engine-session action it causes MUST be attributed to that label. Session creation and retirement MUST be published as `client.connected` and `client.disconnected` events when the console is enabled.

#### Scenario: Attributed tool call
- **WHEN** an HTTP MCP session initialized as `chatgpt 1.0` calls `fs_list`
- **THEN** the resulting audit record names client type `mcp-http` and label `chatgpt 1.0`

#### Scenario: Idle retirement
- **WHEN** an HTTP MCP session expires after inactivity
- **THEN** a `client.disconnected` event with reason `idle` is published

### Requirement: Console-initiated session retirement
The Gateway SHALL let the console retire every HTTP MCP session with a given ingress label. Retirement MUST follow the same path as a client DELETE. Later requests using a retired session id MUST receive 404, and the retirement MUST be recorded as an `admin.action`.

#### Scenario: Owner disconnects a bot
- **WHEN** the owner disconnects label `grok-bot 1.2` while it owns a ready Engine session
- **THEN** that Engine session drains and closes, and the bot's next request with its old `Mcp-Session-Id` receives 404

### Requirement: HTTP request failure reference
The Gateway SHALL assign an independent reference before authentication or body admission and return it in `X-Reach-Diagnostic-Id` on HTTP MCP failures. Existing HTTP and JSON-RPC status semantics MUST remain intact. Where a JSON-RPC error is returned its data SHALL carry safe diagnostic evidence. No new response may reveal hidden resources.

#### Scenario: Authentication or validation fails
- **WHEN** authentication fails or an admitted body cannot be parsed
- **THEN** the response identifies the safe stage and reference without creating an Engine session or echoing input
- **AND** the reference appears in bounded transport diagnostics even if repeated auth events are coalesced

#### Scenario: Queue expires
- **WHEN** an admitted call exceeds its budget before dispatch
- **THEN** HTTP 408 identifies the queue stage and not_sent execution, and draining the queue later does not dispatch it

### Requirement: Response expiry accounts for work already started
HTTP MCP SHALL keep a separate disposition per call under its HTTP request reference, including March batches. On response expiry it MUST stop undispatched work, retain the last evidence for active work and prevent late completions from producing another response or affecting the next request.

#### Scenario: Batch expires during a mutation
- **WHEN** one batch item has completed, a second has been sent without a reply and a third remains queued at the response deadline
- **THEN** the timeout references the batch and warns against replay, and operator evidence distinguishes the completed, uncertain and unsent children
- **AND** a late result stays associated with the second item alone

#### Scenario: Concurrent sessions share an owner
- **WHEN** two sessions for the same OAuth client issue calls with equal JSON-RPC IDs
- **THEN** the attempts and their deadlines remain distinguishable, and one timeout cannot relabel the other's result
