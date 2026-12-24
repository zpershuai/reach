## Purpose

Provides Grok Bot with an MCP filesystem and trusted process surface that is bound to a user-selected Reach Engine device rather than the MCP host filesystem.

## Requirements

### Requirement: MCP initialization advertises dynamic tool-list support
The connector SHALL implement MCP initialization over stdio and SHALL return `capabilities.tools.listChanged` as `true`. It MUST NOT require or invoke a native Grok tool-registration API.

#### Scenario: Client initializes the connector
- **WHEN** an MCP client sends a valid `initialize` request
- **THEN** the connector returns MCP server information and declares `capabilities.tools.listChanged` as `true`

### Requirement: Device selection gates filesystem tools
In dynamic stdio mode, initial `tools/list` SHALL expose only `list_devices`, `pick_device`, `list_workspaces`, and `get_versions`. `list_devices` SHALL return configured devices. Both `pick_device` and `list_workspaces` SHALL select a configured device, open its Gateway session, wait for readiness, and bind the connector to it. Failed selection or session open MUST leave filesystem and process tools unavailable.

#### Scenario: Initial tool discovery
- **WHEN** a client calls `tools/list` before picking a device
- **THEN** the result contains `list_devices`, `pick_device`, `list_workspaces`, and `get_versions` and contains no filesystem, process, or session-close tool

#### Scenario: Pick a configured ready device
- **WHEN** a client calls `pick_device` with a configured device identifier and its Gateway reports a ready session
- **THEN** the connector binds that device and reports successful selection

#### Scenario: Reject an unknown or unready device
- **WHEN** a client selects a device identifier that is not configured or whose Gateway does not become ready
- **THEN** the call fails and the connector continues to expose only device-discovery and version tools

### Requirement: Discover advertised Engine workspaces
Stdio and HTTP MCP SHALL expose `list_workspaces` with required `deviceId`. Ready results SHALL contain `deviceId`, `status: "ready"`, `workspaces`, and `processWorkspaces`. Names MUST come from Engine metadata without assuming `default`, exposing absolute roots, or forwarding filesystem RPC. Discovery SHALL retain existing session identity and ownership protections.

#### Scenario: Discover before file access
- **WHEN** a client calls `list_workspaces` for a ready Engine advertising `notes` and `scripts`, with execution enabled only for `scripts`
- **THEN** the result lists both file workspace names and `processWorkspaces: ["scripts"]`, and a following file call can use a discovered name

#### Scenario: Stdio discovery selects a device
- **WHEN** a dynamic stdio client discovers workspaces before selecting a device
- **THEN** the connector selects the requested device, waits for readiness, and announces the newly available device tools

#### Scenario: Older or incomplete workspace metadata
- **WHEN** a ready Engine reports workspace names without execution metadata
- **THEN** discovery returns those names and an empty execution list
- **AND** if workspace metadata itself is absent, discovery returns `WORKSPACES_UNAVAILABLE` instead of inventing names

### Requirement: Tool-list change expands a selected device's surface
After successfully selecting a device, the connector SHALL send MCP `notifications/tools/list_changed`. A subsequent `tools/list` request SHALL expose `fs.read`, `fs.write`, `fs.edit`, `fs.list`, `fs.glob`, `fs.stat`, `fs.grep`, `process.run`, `process.status`, `process.logs`, `process.stop`, `process.list`, and `session.close`; those filesystem and process tool schemas MUST NOT require a `deviceId`, because every invocation is scoped to the selected device.

#### Scenario: Client refreshes after a list-change notification
- **WHEN** a client receives `notifications/tools/list_changed` after a successful device pick and re-fetches `tools/list`
- **THEN** it sees the selected-device filesystem and process tools and `session.close` in addition to device-selection tools

### Requirement: Gateway-mediated filesystem and lifecycle calls
The connector SHALL use the selected device's Reach Gateway for all session and filesystem work: `POST /session/open`, readiness polling through `POST /session/status`, `POST /session/rpc` for `fs.*`, renewal through `POST /session/renew` as needed, and `POST /session/close` for `session.close`. It MUST return Gateway failures as MCP tool errors and MUST NOT access a host-local workspace or register native Grok tools.

#### Scenario: Read through the selected device Gateway
- **WHEN** a client invokes `fs.read` after selecting a ready device
- **THEN** the connector sends an `fs.read` request to that device's Gateway `/session/rpc` and returns the Engine response as the tool result

#### Scenario: Renew an active session
- **WHEN** an active selected-device lease needs renewal before a filesystem invocation
- **THEN** the connector renews it through that device's Gateway before forwarding the invocation

#### Scenario: Close the selected session
- **WHEN** a client invokes `session.close`
- **THEN** the connector posts to the selected device's Gateway `/session/close` and clears its selected-device session state

### Requirement: Mutation grants remain Gateway-issued
Before forwarding `fs.write` or `fs.edit`, the connector SHALL obtain a grant through the selected device Gateway's `POST /grants` endpoint for the requested workspace, path, and method, and SHALL include the returned grant identifier in the forwarded RPC permission. It MUST NOT manufacture grant identifiers.

#### Scenario: Forward a granted write
- **WHEN** a client invokes `fs.write` for a selected device
- **THEN** the connector requests a matching Gateway grant and forwards the write with that grant identifier

### Requirement: Static compatibility fallback is available and documented
The connector SHALL provide a documented Path 1 mode for MCP hosts that ignore `notifications/tools/list_changed`. In that mode, `tools/list` SHALL expose a static filesystem and session tool surface from startup, and every filesystem and session tool SHALL accept an explicit `deviceId` parameter that identifies one configured device.

#### Scenario: Operator needs a non-refreshing host integration
- **WHEN** an operator uses an MCP host that does not re-fetch `tools/list` after a list-change notification
- **THEN** the documentation identifies how to enable the static `deviceId`-parameter fallback and its trade-off

### Requirement: Bounded readiness and session recovery
The connector MUST default readiness waiting to 150 seconds to cover the Engine's 120-second idle poll and setup.

#### Scenario: Required bounded readiness and session recovery behavior
- **WHEN** a client uses the connector or its configuration tools
- **THEN** Each HTTP request and response body MUST have a timeout, defaulting to 35 seconds.
- **AND** A failed readiness wait MUST attempt to release its own session intent.
- **AND** Before filesystem calls, the connector MUST verify selected-session readiness and identity and reopen an expired session before forwarding a new RPC.
- **AND** Device switching MUST drain the old session before opening the new one.
- **AND** Renew, close, and RPC MUST carry the bound session id.
- **AND** Stdio EOF MUST close the selected session after received work finishes.

#### Scenario: Idle session has expired
- **WHEN** a filesystem tool is invoked for a previously selected session whose Gateway reports no active session
- **THEN** the connector establishes a new ready session before sending that invocation

#### Scenario: Switch devices
- **WHEN** a client selects another configured device
- **THEN** the connector closes and drains the old selection before opening the new one

### Requirement: Uncertain mutations are never automatically replayed
The connector MUST NOT automatically replay a forwarded RPC after timeout or transport failure. It MUST return the failure as a tool error and remove stale dynamic tools when the selected session is no longer usable.

#### Scenario: Write reply is lost
- **WHEN** an RPC transport fails after the Engine may have committed a write
- **THEN** the connector returns an error and sends no retry of that write

### Requirement: Failure cleanup retains session ownership
On readiness, status, or transport failure, the connector MUST attempt to drain its owned intent.

#### Scenario: Required failure cleanup retains session ownership behavior
- **WHEN** a client uses the connector or its configuration tools
- **THEN** If drain fails, it MUST retain that Gateway client as an uncertain selection, hide its dynamic filesystem tools, and drain it before opening another session.
- **AND** Confirmed ownership loss MUST release only the stale local reference and MUST NOT close the replacement session.
- **AND** A request-scoped deadline error MUST NOT invalidate an otherwise healthy selection.
- **AND** Explicit close and shutdown MAY retry lifecycle cleanup, but MUST NOT replay a forwarded filesystem RPC.
- **AND** Known pre-forwarding HTTP RPC rejections, including invalid parameters, oversized payloads, duplicate ids, and a full queue, MUST return tool errors without draining a healthy selected session.
- **AND** Uncertain forwarding failures and session-unavailable errors MUST remain eligible for cleanup; HTTP 503 alone MUST NOT imply either category.

#### Scenario: Gateway status and cleanup are temporarily unavailable
- **WHEN** status fails and a best-effort close also fails
- **THEN** the connector retains the uncertain owner, hides dynamic filesystem tools, and a later device pick attempts cleanup before any new open

### Requirement: Legacy Gateway identity acquisition
If `/session/open` returns a session id, the connector MUST bind that acknowledged id before polling and reject any subsequent different id. If a legacy Gateway omits the id from the open reply, the connector MAY adopt the first non-empty id observed during acquisition, then MUST reject later identity changes. Ready status MUST contain a non-empty id. Legacy Gateways without intent binding are supported only under the single-controller assumption.

#### Scenario: Legacy Gateway generates its id at heartbeat
- **WHEN** an open reply and initial wanted status omit the session id, then a ready status exposes the Gateway-generated id
- **THEN** the connector adopts that id and includes it in subsequent RPC, renew, and close requests

### Requirement: Shared remote static tool surface
The Gateway HTTP MCP server SHALL reuse connector schemas and filesystem dispatch in process.

#### Scenario: Required shared remote static tool surface behavior
- **WHEN** a client uses the connector or its configuration tools
- **THEN** It SHALL expose static underscore names with required deviceId on filesystem and close tools, and list every registered Engine without a client devices file.
- **AND** Existing stdio names, dynamic behavior, and standalone artifacts SHALL remain compatible.
- **AND** Remote session_close SHALL report ENGINE_BUSY when this MCP session has no bound client but the Engine remains owned by another caller.
- **AND** It SHALL report success only after closing its own Engine session or confirming that no Engine session exists.

#### Scenario: Remote discovery
- **WHEN** an HTTP MCP client lists tools and devices
- **THEN** it sees static filesystem tools and all Gateway registered Engine ids with last-seen and version information

#### Scenario: Close another caller's Engine
- **WHEN** a remote client without ownership calls session_close on an occupied Engine
- **THEN** the tool returns ENGINE_BUSY and leaves the owner's session intact

### Requirement: Private Grok plugin configuration
The repository SHALL distribute a plugin template using a reserved example HTTPS endpoint and a generator that creates a private installation with a literal public HTTPS /mcp URL.

#### Scenario: Required private grok plugin configuration behavior
- **WHEN** a client uses the connector or its configuration tools
- **THEN** Only the Authorization header SHALL use the Controller token setup variable.
- **AND** The generator MUST NOT copy deployment tokens and MUST refuse to overwrite an existing private installation.
- **AND** Verification SHALL optionally send the actual client's exact Origin and report an allowlist rejection without weakening the Gateway's Origin checks.
- **AND** Interactive deployment instructions SHALL configure a 15-second heartbeat without changing existing installations automatically.

#### Scenario: Configure a public Gateway
- **WHEN** the user generates a plugin from a private deployment JSON containing a public HTTPS Gateway root
- **THEN** the private plugin contains a literal /mcp URL, preserves the token placeholder for host setup, and includes its manifest, skills and assets

#### Scenario: Existing private plugin
- **WHEN** a generated private plugin already exists
- **THEN** generation fails without overwriting its configuration

#### Scenario: Actual client Origin is not allowed
- **WHEN** verification sends a configured mcpOrigin that is absent from the Gateway allowlist
- **THEN** verification fails with a REACH_MCP_ALLOWED_ORIGINS setup hint, while unapproved requests remain rejected

### Requirement: Nonblocking remote readiness
Remote pick_device, list_workspaces, and first filesystem calls SHALL immediately create an owned intent and report connecting with retryAfterMs when not ready. device_status SHALL observe that intent without canceling it. Independent Engine ownership SHALL coexist in one HTTP MCP session. Once ready, list_workspaces SHALL return the Engine's advertised workspace metadata.

#### Scenario: Sleeping Engine
- **WHEN** the first remote call targets an idle Engine
- **THEN** it returns promptly and repeated status polls retain the same intent until readiness or cleanup

### Requirement: Remote filesystem safety
Remote filesystem calls MUST retain Gateway canonicalization, grant validation, deduplication, and deadlines. Errors SHALL preserve known Engine codes with human explanations and leave local validation messages intact. Mutation descriptions SHALL instruct callers to read revision, pass ifMatch, and re-read uncertain outcomes before another write. No forwarded mutation SHALL be automatically retried.

#### Scenario: Stale revision
- **WHEN** a remote edit uses an outdated ifMatch
- **THEN** the tool returns REVISION_CONFLICT without changing the file

#### Scenario: Invalid local arguments
- **WHEN** a tool call omits a required filesystem argument
- **THEN** its error preserves the local validation message without describing it as an Engine failure

### Requirement: Shared managed process tools
MCP SHALL expose process.run, process.status, process.logs, process.stop and process.list through common schemas and dispatch.

#### Scenario: Required shared managed process tools behavior
- **WHEN** a client uses the connector or its configuration tools
- **THEN** Dynamic stdio SHALL expose dot-named tools after device selection without deviceId; static stdio SHALL require deviceId; HTTP SHALL expose underscore names with required deviceId.
- **AND** Calls MUST use the target Engine through Gateway and MUST NOT execute scripts on the MCP host.
- **AND** Older Engines lacking process methods MUST produce a clear unsupported-capability error without attempted execution.
- **AND** Existing filesystem tool behavior and transports MUST remain compatible.

#### Scenario: HTTP run targets selected remote device
- **WHEN** process_run is called with deviceId and a valid script request on a ready owned session
- **THEN** MCP acquires an execution grant and forwards process.run to that Engine

#### Scenario: Older Engine has no process methods
- **WHEN** the ready Engine's advertised method list omits process.run
- **THEN** a run call returns a clear unsupported-capability error without forwarding a launch

### Requirement: Accurate shared process and filesystem descriptions
Both MCP transports SHALL share process descriptions explaining trusted-code privileges, fixed runtime, workspace-relative entry/cwd, mandatory launchId, asynchronous results, owner-scoped observation, bounded logs and idempotent stop.

#### Scenario: Required accurate shared process and filesystem descriptions behavior
- **WHEN** a client uses the connector or its configuration tools
- **THEN** Running status MUST NOT be described as service readiness.
- **AND** Write/edit descriptions SHALL both explain revision/ifMatch and uncertain-outcome rereads; mode=create guidance MUST appear only on write.
- **AND** Initialization and documentation MUST explain Engine's optional script use of its private runtime rather than state that Engine never executes Node.

#### Scenario: Client inspects tools over either transport
- **WHEN** tools/list returns process and filesystem definitions
- **THEN** descriptions convey the same safety and recovery semantics and fs.edit never instructs callers to provide mode=create

### Requirement: Process launch recovery preserves session identity
MCP MUST NOT automatically replay a forwarded process.run or silently establish a replacement session to look up an old task. Uncertain launch errors MUST preserve launchId and instruct lookup using process.status on the same session. Request-scoped deadlines MUST leave an otherwise healthy session usable. Actual disconnect or ownership loss SHALL follow existing session cleanup semantics and terminate session-owned tasks. Observation calls MUST renew active sessions using existing policy.

#### Scenario: Run result is uncertain but session remains healthy
- **WHEN** a run request times out without transport/session failure
- **THEN** the tool error includes launchId, no automatic retry occurs and status lookup remains possible on the same session

### Requirement: Process release version reporting
The feature release SHALL upgrade Engine from 0.1.0 to 0.2.0 and Gateway/MCP from 0.2.0 to 0.3.0, synchronizing component manifests and lockfiles.

#### Scenario: Required process release version reporting behavior
- **WHEN** a client uses the connector or its configuration tools
- **THEN** Built CLI versions, MCP serverInfo/get_versions, Gateway health/status and Engine heartbeat/session.ready MUST report actual component artifacts.
- **AND** Wire protocol and bundled Node runtime versions MUST remain unchanged.
- **AND** If intervening changes advance versions before implementation, targets MUST be reconciled to a later compatible feature release without downgrading.

#### Scenario: Built release artifacts are inspected
- **WHEN** release verification queries CLI and protocol version reporting paths
- **THEN** each reports its updated component version and protocol/runtime versions remain unchanged

### Requirement: HTTP close explicitly reports no-op
HTTP session_close SHALL preserve closedDeviceId and SHALL include closed and owned booleans. Closing this MCP client's owned session successfully MUST return closed=true and owned=true. When no Engine session and no local ownership exist it MUST return closed=false and owned=false. A session owned by another client MUST remain untouched and return ENGINE_BUSY. Failed cleanup MUST NOT claim success.

#### Scenario: Close without an active session
- **WHEN** a client calls session_close for a device with no session
- **THEN** it receives closedDeviceId with closed=false and owned=false

#### Scenario: Close an owned session
- **WHEN** the client successfully closes its owned Engine session
- **THEN** it receives closedDeviceId with closed=true and owned=true

#### Scenario: Protect another client's session
- **WHEN** the client has no ownership and another client holds the Engine session
- **THEN** session_close returns ENGINE_BUSY and leaves that session intact

### Requirement: Process guidance and standalone distribution integrity
The plugin SHALL provide process tool guidance covering opt-in execution, execution/control grants, same-session launchId recovery, and termination on session close. Connector builds MUST verify copied core content and MUST produce a standalone distribution whose imports resolve independently of the source workspace.

#### Scenario: Use a process after an uncertain launch
- **WHEN** a remote model consults the plugin process guidance after an uncertain process_run result
- **THEN** it is instructed to query process_status using the same launchId and owned session without replaying the launch or silently replacing the session

#### Scenario: Validate an installed connector layout
- **WHEN** the connector build and distribution checks run
- **THEN** copied core files match the core build and an isolated distribution initializes, lists tools and reports its packaged version

### Requirement: Review fixes have identifiable patch releases
This change SHALL raise Engine from 0.2.0 to 0.2.1 and Gateway/MCP from 0.3.0 to 0.3.1, synchronizing current manifests, lockfiles, version documentation and built artifacts. If intervening versions advance, implementation MUST choose a later patch without downgrade. RPC/MCP protocol and bundled Node runtime versions MUST remain unchanged.

#### Scenario: Verify patched components
- **WHEN** patched artifacts are built
- **THEN** Engine/Gateway/MCP CLI versions, MCP serverInfo/get_versions, Gateway health/status and Engine heartbeat/session.ready report their actual component artifact versions

### Requirement: Static stdio close respects selected ownership
Static stdio session.close MUST inspect the requested device without selecting it or opening a session. Closing an unowned device MUST return closed=false and owned=false and preserve the current selection and its tasks. Stale ownership MUST clear only the local reference and report ENGINE_BUSY without closing a successor.

#### Scenario: Closing another or offline device
- **WHEN** device A is selected and the client closes device B
- **THEN** A remains usable and B is never opened, including when B is offline

### Requirement: Stdio Gateway credentials require secure transport
Stdio Gateway URLs MUST use HTTPS except for HTTP on localhost, IPv4 127/8 or IPv6 ::1. Credentials, queries and fragments in base URLs MUST be rejected. Configuration and every HTTP request MUST validate the URL before Authorization is attached; redirects MUST be refused.

#### Scenario: Misconfigured remote plaintext URL
- **WHEN** a configured or directly constructed Gateway client uses remote HTTP or a malformed URL
- **THEN** it fails before sending credentials while HTTPS and loopback HTTP remain supported

### Requirement: Shared MCP skill discovery
HTTP MCP SHALL map `list_skills`, `get_skill` and `read_skill_file` to the three read-only skill RPCs. Stdio SHALL use `skill.list`, `skill.get` and `skill.read_file`. HTTP and static stdio MUST require `deviceId`. Dynamic stdio MUST use only its selected device. Tools MUST use Gateway authorization and MUST NOT read files on the Connector host.

#### Scenario: HTTP discovery
- **WHEN** an assigned client calls `list_skills` for a sleeping Engine
- **THEN** the call follows existing nonblocking readiness, returning connecting and retryAfterMs until ready
- **AND** after readiness the client can request instructions and a single reference by the returned identity and revision

#### Scenario: Dynamic selection
- **WHEN** a dynamic stdio user selects an authorized capable Engine
- **THEN** the list-change notification makes permitted dot-named tools discoverable without deviceId
- **AND** closing or switching the selection discards the old device's skill context

#### Scenario: Static selection
- **WHEN** static stdio invokes a skill tool without a deviceId
- **THEN** it fails validation without using a previous selection
- **AND** a valid deviceId uses the corresponding configured Gateway and credential

### Requirement: Metadata-safe tool catalog
Initialization and tool descriptions SHALL explain list-before-read and device binding. They MUST NOT embed individual skill names, descriptions, paths or bodies. The Gateway MUST filter the HTTP tool surface by principal and recheck every call. Generic tools MUST remain usable without generating one MCP tool per skill or relying on hosts to process catalog notifications.

#### Scenario: No assignments
- **WHEN** a scoped client has no assigned skills on visible Engines
- **THEN** HTTP tools/list offers no skill tools and guessing a tool call cannot reveal skill data

#### Scenario: Host caches tool definitions
- **WHEN** a host already has the generic tools and an assignment is removed
- **THEN** cached calls cannot return the removed entry even if the host ignores tool-list changes
