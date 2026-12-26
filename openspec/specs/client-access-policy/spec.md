# client-access-policy Specification

## Purpose

Defines least-privilege client identities for a single-owner Reach Gateway, limiting resource discovery and data-plane actions to explicitly authorized Engines, workspaces and operation classes throughout credential and session lifetimes.

## Requirements

### Requirement: Owner-managed client identities
The Gateway SHALL let a recently re-authenticated console owner create, inspect, expire, rotate and revoke delegated client credentials and assign policies to OAuth clients. Delegated tokens MUST contain at least 256 random bits, be disclosed only on creation or rotation, and be persisted only as digests. Credential metadata and policies MUST survive restart.

#### Scenario: A delegated credential is issued
- **WHEN** the owner creates an expiring delegated credential
- **THEN** the response shows its token once, later listings show metadata only, and restart preserves its identity, expiry and policy

#### Scenario: Another credential type manages policies
- **WHEN** a delegated token, Engine token or Owner Controller token calls the console management API
- **THEN** the API rejects the request without issuing a credential or changing policy

### Requirement: Explicit resource and operation authorization
Clients MUST have no access until granted. Individual policies SHALL enumerate Engine IDs and workspace names with independent read, write and execute rights. Missing entries, future Engines and unlisted workspaces MUST be denied by these policies. Write MUST NOT imply execute or vice versa. The all-Engine OAuth rule is a separate scoped grant limited to the exact workspace `default`. Unknown operations MUST be denied.

#### Scenario: Read-only client attempts mutation
- **WHEN** a client authorized only to read `engine-a/docs` requests a write, edit, execution grant or process launch
- **THEN** the request fails with `PERMISSION_DENIED` before forwarding or side effects

#### Scenario: A new workspace appears
- **WHEN** `engine-a` advertises a workspace absent from the client's explicit policy
- **THEN** the client cannot discover or operate on that workspace

#### Scenario: An empty individual policy
- **WHEN** a delegated or OAuth client with an empty individual policy encounters an Engine offering `default`
- **THEN** the client gains no access to that Engine

### Requirement: All-Engine default workspace access
A client with the all-Engine OAuth rule SHALL discover all currently registered Engines and receive read, write and execute rights only for the exact name `default`. Registration changes MUST take effect on subsequent requests without reapproval or token replacement. Engine restrictions, grants, ownership, skill assignments and credential approvals MUST remain enforced. This scope MUST NOT confer Owner or legacy-global authority.

#### Scenario: Current and future devices
- **WHEN** an app is approved with one online and one offline Engine and another Engine registers later
- **THEN** the same token lists all three and can read, write and run an allowed script in each available `default` with the required grants
- **AND** removing a device stops further discovery and use of it

#### Scenario: Other workspaces are hidden
- **WHEN** an Engine reports `default`, `Default` and `docs`
- **THEN** only `default` is listed and requests for the others including grants and wrapped calls fail with `PERMISSION_DENIED` before forwarding

#### Scenario: No matching workspace
- **WHEN** an Engine reports only `docs`
- **THEN** the device remains discoverable but no workspace is listed and no request falls back to `docs`
- **AND** if the Engine later adds `default`, the app can use it without a new approval

#### Scenario: Local execution denied
- **WHEN** the Engine offers `default` for files but disables execution there
- **THEN** execution is absent from the reported process workspace list and no script starts

#### Scenario: No unrelated authority
- **WHEN** an app has only the all-Engine rule
- **THEN** it cannot read unassigned skills, request unassigned credentials or control another principal's processes

#### Scenario: Manual restriction supersedes the rule
- **WHEN** an admin replaces the rule with read access to `engine-a/docs`
- **THEN** prior grants are invalidated, affected sessions drain and only the new permission remains after refresh and restart
- **AND** later registrations do not extend that individual policy

### Requirement: One authorization boundary for all ingress paths
REST, HTTP MCP and Connector requests SHALL authenticate to a server-derived stable principal. Resource selection, session controls, grant issuance and RPC dispatch MUST enforce its current policy before forwarding. Direct calls and one valid `tool.call` wrapper MUST enforce identical policy; nested wrappers MUST remain `INVALID_PARAMS`. Caller-provided labels or identity fields MUST NOT grant authority.

#### Scenario: Switching transport does not bypass policy
- **WHEN** the same scoped credential requests an unauthorized Engine or workspace through REST, HTTP MCP or a stdio Connector
- **THEN** every path denies it without forwarding, and changing a client label does not change the result

#### Scenario: A forged identity is supplied
- **WHEN** a request claims another principal in headers, parameters or attribution fields
- **THEN** authorization continues using the authenticated credential identity

### Requirement: Policy-filtered discovery and observation
Scoped clients SHALL discover only authorized Engines, workspaces and supported operations. Status and version responses MUST omit unauthorized resource metadata. Queries for unknown and unauthorized Engine IDs MUST use indistinguishable 404 responses. Workspace and operation denials on a visible Engine MUST use `PERMISSION_DENIED` without exposing hidden workspace metadata.

#### Scenario: Device discovery is filtered
- **WHEN** a client authorized for `engine-a/docs` lists devices, queries versions or lists workspaces
- **THEN** no metadata from `engine-b` or another workspace is returned

#### Scenario: Hidden device is probed
- **WHEN** a scoped client queries a hidden Engine ID or a nonexistent Engine ID
- **THEN** both responses have the same 404 status and public error shape

### Requirement: Principal-owned sessions and processes
Session ownership SHALL bind authenticated principal and Engine, never display labels. A principal MUST NOT renew, close, adopt or use another principal's session, grants or process identifiers. Process status, logs, list and stop MUST require current execute permission for the task's workspace and its owner session. Administrative cleanup MUST remain possible without restoring client authority.

#### Scenario: Client B presents client A's session identifier
- **WHEN** client B attempts session control or process access using A's identifiers
- **THEN** no data or control is granted and A's session is unaffected

#### Scenario: Execute permission is absent
- **WHEN** a filesystem-read client requests process logs or process control
- **THEN** it receives no process content and no process is signaled

### Requirement: Immediate expiry revocation and policy reduction
Expired or revoked credentials MUST fail authentication with 401. Policy reductions MUST take effect before admitting further work, invalidate affected grants, and drain the principal's affected sessions and owned processes using bounded cleanup. Already committed atomic mutations MUST NOT be represented as rolled back. Cleanup failure MUST retain ownership and prevent unsafe reuse.

#### Scenario: Permission is removed during an active session
- **WHEN** the owner removes execute or workspace access while the client has an active task
- **THEN** further work is denied, affected grants expire immediately, and owned tasks are stopped through bounded session cleanup

#### Scenario: A credential expires without another request
- **WHEN** an active delegated credential reaches its expiry
- **THEN** its sessions drain and owned processes are cleaned up without waiting for a later client request

### Requirement: Explicit legacy Owner compatibility
The configured Controller token SHALL retain its documented global Owner role. OAuth clients predating resource policies SHALL migrate to explicit global legacy policies marked for owner review, without silently changing existing authority. New OAuth registrations MUST have no access before approval. Upgrades MUST preserve existing policies. Public-readiness approval MUST require owner review of all legacy policies. Shared Owner credentials MUST NOT be described as isolated client identities.

#### Scenario: An existing installation upgrades
- **WHEN** a database with OAuth approvals predating resource policies is migrated
- **THEN** each client's prior authority is represented by a visible legacy policy, the Owner token continues to work, and new clients receive no inherited global policy

#### Scenario: Legacy review is incomplete
- **WHEN** a public candidate includes an unreviewed global legacy approval
- **THEN** its readiness gate remains incomplete until the owner explicitly approves or restricts that authority

#### Scenario: An existing scoped approval survives upgrade
- **WHEN** the Gateway upgrades and an existing read-only app refreshes its token
- **THEN** it retains its individual permissions without automatic access to other devices or new operations

### Requirement: Local Engine limits remain authoritative
Gateway policy SHALL only narrow the capabilities available from an Engine. An execute grant MUST NOT enable a locally disabled process workspace, expand an Engine workspace root or grant OS isolation. The product MUST identify Gateway operators and explicitly authorized Owner credentials as trusted and describe script execution with the Engine account's privileges.

#### Scenario: Remote policy exceeds local configuration
- **WHEN** Gateway policy permits execute but the Engine workspace has execution disabled
- **THEN** the Engine returns `PROCESS_EXECUTION_DISABLED` without spawning a process

### Requirement: Explicit skill assignments
The Gateway SHALL persist assignments by stable delegated or OAuth principal, Engine, source, name and revision. Scoped access MUST require a visible Engine, an explicit assignment and a matching active skill. New and upgraded scoped identities start with none. Existing global identities retain global access to enabled active skills. Assignments MUST NOT change workspace rights, grants or session ownership.

#### Scenario: Two clients use one device
- **WHEN** two scoped clients have the same label and workspace rights but only the first has local report revision A on engine-a
- **THEN** only the first can discover or read that copy
- **AND** neither gains access to a managed namesake, another device or a new revision B

#### Scenario: One client uses two devices
- **WHEN** a client has local report on engine-a and managed review on engine-b
- **THEN** each device lists only its assigned active entry and an unavailable device never causes substitution from another

#### Scenario: Read-only instructions
- **WHEN** an assigned skill tells a read-only client to edit a file or start a process
- **THEN** the original write and execute denials still apply

#### Scenario: Global access
- **WHEN** the Controller, trusted loopback owner or existing legacy-global OAuth identity requests skills
- **THEN** it can read enabled active copies subject to local limits and cannot use its data-plane credential to administer releases

### Requirement: Uniform enforcement and invalidation
REST RPC, HTTP MCP and stdio SHALL apply current policy before forwarding reads and before returning skill data, including one canonicalized `tool.call`. Lists MUST exclude hidden metadata and counts. Hidden and nonexistent skills on a visible device MUST be indistinguishable. Revocation, loss of Engine visibility or managed removal MUST block subsequent access even through cached tools.

#### Scenario: Only stale assignments remain
- **WHEN** none of a scoped client’s assigned revisions match the latest active inventory
- **THEN** HTTP discovery omits skill tools and cached calls on visible devices return `SKILL_NOT_FOUND` with a policy denial event and no session wakeup
- **AND** the console retains the outdated bindings for review

#### Scenario: Forged call
- **WHEN** an unassigned client guesses a skill key and supplies another principal's label or id through a direct or wrapped read
- **THEN** no read is forwarded and the public response matches an unknown skill
- **AND** a nested wrapper still fails with `INVALID_PARAMS`

#### Scenario: Policy changes during a read
- **WHEN** an administrator withdraws access while the Engine is reading a reference
- **THEN** the Gateway withholds the pending body and rejects later reads without requiring a tool refresh

#### Scenario: Persistence and identity lifecycle
- **WHEN** the Gateway restarts or a delegated credential is rotated without changing its principal
- **THEN** assignments remain bound to that principal and the old credential cannot access them
- **AND** revoking the principal or replacing OAuth consent clears its assignments

### Requirement: Explicit credential request permission
The Gateway SHALL require an authenticated principal, a visible Engine and an explicit assignment for that principal, device, Consumer revision, operation and target before accepting a credential request. Only a recently re-authenticated console admin can grant this permission. No workspace right, global role, Skill assignment, OAuth consent or automatic grant SHALL confer it or approve a use.

#### Scenario: Default after upgrade
- **WHEN** a new or existing client, including a global Owner, lacks an assignment
- **THEN** it has no credential tools for that scope and its existing non-credential permissions remain unchanged

#### Scenario: Assignment without consent
- **WHEN** an assigned client requests a login and supplies a valid execution grant
- **THEN** the request still requires human approval and the grant cannot invoke the Consumer

### Requirement: Credential ownership and invalidation
All client entry points SHALL enforce the authenticated request owner, bound Engine session and current policy at admission and before forwarding. A leaked handle, matching label or client-provided identity MUST NOT grant access. Rotation, revocation, loss of scope and session retirement MUST block new use and invalidate outstanding authorizations without granting another client ownership.

#### Scenario: Foreign request
- **WHEN** a client attempts status, cancellation or invocation with another client's ID or handle
- **THEN** the response matches an unknown request and leaves the owner's authorization unchanged

#### Scenario: Queued invocation loses authority
- **WHEN** a client loses permission after approval but before a queued invocation is forwarded
- **THEN** no invocation is sent, the authorization is invalidated and a cached tool cannot recover access

#### Scenario: Unauthenticated local trial
- **WHEN** a loopback caller without authentication attempts a credential operation
- **THEN** the Gateway denies it even if ordinary local operations are enabled
