# gateway-activity-audit Specification

## Purpose

Records what every ingress client asked every Engine to do, as metadata only, and streams Gateway activity live to the console so the owner can see and review bot actions on private devices.

## Requirements

### Requirement: Structured Gateway events
The Gateway SHALL emit typed events with a monotonically increasing id and timestamp. The event types are: `rpc.started`, `rpc.finished`, `rpc.denied`, `session.state`, `engine.heartbeat`, `client.connected`, `client.disconnected`, `auth.failed` and `admin.action`. Each event names its Engine and ingress client when they are known.

#### Scenario: Forwarded RPC
- **WHEN** a ready session forwards `fs.read` and receives a response
- **THEN** one `rpc.started` and one `rpc.finished` event with the same request id are emitted, the latter with outcome `ok`, latency in milliseconds and response size in bytes

#### Scenario: Engine error
- **WHEN** the Engine replies `FILE_NOT_FOUND`
- **THEN** `rpc.finished` carries outcome `error` and code `FILE_NOT_FOUND`

#### Scenario: Session transition
- **WHEN** an Engine session moves from `wanted` to `connecting` to `ready`
- **THEN** a `session.state` event is emitted for each distinct status with the Engine id and session id

### Requirement: Pipeline stage of a rejection
The Gateway SHALL record where a request was stopped. An authentication failure MUST produce stage `auth`. A missing or non-matching write or process grant MUST produce `rpc.denied` with stage `policy` and the error code. A request that cannot be routed to a ready session MUST produce stage `route`.

#### Scenario: Write without a grant
- **WHEN** a controller sends `fs.write` without a valid grant
- **THEN** the caller receives `PERMISSION_DENIED` and an `rpc.denied` event with stage `policy` is emitted, with no `rpc.started` event and no Engine forward

#### Scenario: No ready session
- **WHEN** `/session/rpc` is called while the Engine has no ready session
- **THEN** an `rpc.denied` event with stage `route` is emitted

### Requirement: Metadata-only audit content
Audit records SHALL contain only time, request and Engine IDs, ingress label and type, authenticated principal ID, event type, method and class, workspace and path for `fs.*`, workspace, script, process and launch IDs for `process.*`, outcome, code, stage, latency, response bytes and the optional diagnostic fields defined below.

Records MUST NOT contain file contents, `content`, `oldString` or `newString`, search patterns, process arguments, process output, tokens or grant ids.

#### Scenario: Write is audited without its body
- **WHEN** a client successfully writes `notes/a.md`
- **THEN** the stored record contains method `fs.write`, workspace and path, and no part of the written content

#### Scenario: Process launch audit
- **WHEN** a client calls `process.run` with arguments
- **THEN** the record contains the script, launch id and resulting process id, and does not contain the arguments

#### Scenario: Diagnostic data crosses audit sinks
- **WHEN** a caller encounters a timeout after forwarding
- **THEN** the same safe reference and execution evidence appear in live events, stored activity and exports without credential identifiers, raw nonces or exception text
- **AND** optional diagnostic fields are limited to diagnostic and parent IDs, private operation and hop references, diagnostic stage, observation, execution and recovery action

### Requirement: Ingress client attribution
Each event SHALL include an ingress type and label.
- `mcp-http` uses the HTTP MCP `initialize` name and version from `clientInfo`.
- `controller` uses optional `X-Reach-Client` (up to 64 printable characters), defaulting to `Controller API`.
- Heartbeats use `engine`.
- `console` actions use the username from the authenticated session, or `Setup` for setup and `Host CLI` for offline password resets.

Self-reported labels MUST be marked unverified and console labels verified.

#### Scenario: Remote MCP client
- **WHEN** an HTTP MCP session initialized with `clientInfo` `{name:"grok-bot", version:"1.2"}` calls `fs_read`
- **THEN** its events carry client type `mcp-http`, label `grok-bot 1.2` and `verified:false`

#### Scenario: Oversized client header
- **WHEN** a controller sends an `X-Reach-Client` header longer than 64 characters or containing control characters
- **THEN** the label falls back to `Controller API` and the request is otherwise processed normally

#### Scenario: Admin removes a device
- **WHEN** signed-in admin `alice` removes Engine `nas-01`
- **THEN** the `admin.action` event carries client type `console`, label `alice` and `verified:true`

### Requirement: Live event stream
The Gateway SHALL serve `GET /api/console/events` as `text/event-stream` to signed-in console sessions. It MUST replay buffered events after a `Last-Event-ID` header, from a buffer of at least the latest 1,000 events, and send a heartbeat comment at least every 20 seconds. A slow subscriber MUST be dropped rather than block the data plane.

#### Scenario: Reconnect after a gap
- **WHEN** the console reconnects with `Last-Event-ID: 4180` and events up to 4200 are buffered
- **THEN** events 4181 to 4200 are delivered in order before new events

#### Scenario: Stalled subscriber
- **WHEN** a subscriber's unsent buffer exceeds 1 MiB
- **THEN** the Gateway closes that stream and RPC forwarding latency is unaffected

#### Scenario: Unauthenticated stream
- **WHEN** a request to the event stream has no valid console session
- **THEN** the Gateway returns 401 without streaming

### Requirement: Audit persistence never blocks forwarding
`rpc.finished`, `rpc.denied`, `auth.failed`, `client.*` and `admin.action` events SHALL be persisted to the audit store asynchronously. A storage failure MUST be logged and surfaced as a console health warning. It MUST NOT fail, delay or change any RPC result.

#### Scenario: Disk full
- **WHEN** the audit store cannot be written
- **THEN** RPCs continue with unchanged results and the console Overview shows an audit-storage warning

### Requirement: Activity query
Signed-in sessions SHALL be able to query audit records newest first through a cursor-paginated API. The query MUST accept filters for time range, Engine id, client label, method class (read, write, exec, control, skill) and outcome. It MUST also accept an optional flag that excludes `auth.failed` records; when the flag is absent, `auth.failed` records MUST be included as before.

#### Scenario: Filter by device and failures
- **WHEN** the console requests records for Engine `nas-01` with outcome not `ok`
- **THEN** only that Engine's error and denied records are returned, newest first, with a cursor when more exist

#### Scenario: Exclude authentication failures
- **WHEN** the console requests a page of 50 records with the exclude-authentication-failures flag and the newest 80 stored records are `auth.failed`
- **THEN** the page contains the newest 50 records that are not `auth.failed`, with a cursor when more exist

#### Scenario: Flag absent
- **WHEN** the console requests records without the exclude-authentication-failures flag
- **THEN** `auth.failed` records are returned alongside other records

#### Scenario: Filter skill activity
- **WHEN** an operator selects the skill class
- **THEN** matching skill RPC outcomes appear in the activity list and filtered CSV and JSONL exports with the same pagination filter semantics as other classes

### Requirement: Audit retention
The Gateway SHALL delete audit records older than the retention period. The period defaults to 30 days, is configurable through `REACH_AUDIT_RETENTION_DAYS` or console settings from 1 to 365 days, and pruning MUST run at least daily.

#### Scenario: Records past retention
- **WHEN** retention is 30 days and a record is 31 days old at the daily prune
- **THEN** the record is deleted

### Requirement: Audit export
Signed-in sessions SHALL be able to export filtered audit records as CSV or JSONL. The export MUST be streamed, MUST use the same filters as the activity query, MUST use a dated filename, and MUST itself be recorded as an `admin.action`.

#### Scenario: CSV export
- **WHEN** the owner exports the last 7 days as CSV
- **THEN** the response is `text/csv` with a header row and one line per record, and an `admin.action` export record is stored

### Requirement: Skill activity confidentiality
The Gateway SHALL classify canonical skill calls as `skill`, record policy denials and successful or failed calls through existing RPC events, and record privileged catalogue, device target and assignment changes as `admin.action`. Events, exports and diagnostics MUST omit manifests, descriptions, reference paths and contents, package bytes, absolute roots and credentials.

#### Scenario: Denied read and successful report
- **WHEN** one client is denied a wrapped skill read and another successfully retrieves a reference
- **THEN** the denial records the policy stage with no forwarded call and the successful call records the canonical method and outcome
- **AND** neither event exposes requested paths or skill contents

#### Scenario: Managed update
- **WHEN** an administrator publishes a release and changes a device target
- **THEN** attributed management actions are recorded without the uploaded data

### Requirement: Correlated credential delivery evidence
The Gateway SHALL record the stage, elapsed time, outcome and allowlisted reason for approval checks, deposit attempts, confirmation and revocation using existing audit fields. Related stages SHALL share a Gateway-generated diagnostic request identifier independent of any credential or capability. Transport failure MUST be distinguishable from an unconfirmed business outcome.

#### Scenario: Timeout followed by successful confirmation
- **WHEN** a deposit exceeds its reply deadline and a status check confirms the grant
- **THEN** the audit shows both the original timeout and the successful check under the same diagnostic identifier with separate durations
- **AND** no duplicate invocation or approval is counted

#### Scenario: Rejection or stalled route
- **WHEN** approval requires reauthentication, review is unavailable, forwarding fails, the Engine rejects the operation, the receipt fails validation or the session loses liveness
- **THEN** the operator can distinguish these causes and determine whether forwarding was attempted, without inferring remote execution from a timeout

#### Scenario: Confidentiality across sinks
- **WHEN** a synthetic test injects secret markers into credentials, untrusted errors, URLs and remote replies
- **THEN** logs, live events, persisted audit and exports omit those markers, approval locators, raw authorization identifiers, handles, saved references, target URLs, ciphertext and tokens
- **AND** audit failures do not alter approval or RPC outcomes

### Requirement: One terminal record per RPC attempt
Each admitted logical RPC SHALL produce exactly one terminal event under normal reporting, including early validation and deadline exits. Operation evidence MUST accompany the existing summary outcome. Failed or unknown observed operations MUST appear in non-OK filters even when the observation succeeded. Existing auth aggregation and asynchronous audit failure handling MUST remain intact.

#### Scenario: Forwarding fails before send
- **WHEN** a validated RPC exhausts its budget before handoff
- **THEN** one terminal record identifies the deadline, stage and lack of delivery without a start event

#### Scenario: Multiple credential steps
- **WHEN** an approval includes a deposit, confirmation and revocation
- **THEN** each approval step remains separately traceable without inflating tool counts, and late callbacks cannot duplicate terminal records

### Requirement: Authenticated activity correlation
Signed-in console users SHALL be able to look up exact diagnostic, parent and private operation references and inspect safe stages, observations, execution and next actions. Activity pages, CSV and JSONL MUST apply identical reference filters, access controls, ordering and retention. Older activity MUST remain readable without inferred evidence.

#### Scenario: Find evidence starting with one failure
- **WHEN** an operator supplies the diagnostic reference from a failed tool and follows a related batch or credential reference
- **THEN** matching records are discoverable without unrelated RPCs and the same filters work across pages and exports
- **AND** possession of a reference alone grants no access

#### Scenario: Upgrade and degraded storage
- **WHEN** old rows lack diagnostic fields or newer audit writes fail
- **THEN** old rows show missing evidence as unavailable and storage failure preserves RPC behavior and the existing health warning
- **AND** bounded service diagnostics still provide local correlation when the console is disabled or unavailable
