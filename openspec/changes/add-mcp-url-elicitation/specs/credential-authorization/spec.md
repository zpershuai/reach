# Spec Delta

## MODIFIED Requirements

### Requirement: Private request and status
HTTP and bundled stdio MCP SHALL support requesting, checking, cancelling and invoking a credential authorization. Requests MUST identify a device, registered Consumer, operation and target. They MUST reject secret fields and caller-provided approval details. A pending request SHALL return an opaque ID, state and expiry without waiting for browser approval. Only non-desktop requests may return a private HTTPS approval URL. Desktop tool receipts MUST exclude private URLs and review locators.

#### Scenario: Host has no private input surface
- **WHEN** an authorized Skill requests login on a ready device
- **THEN** the caller can present the link and poll for status, and opening or previewing the link grants no authority

#### Scenario: Secret submitted as a tool argument
- **WHEN** a caller supplies an extra password, envelope or saved-record field
- **THEN** validation fails without echoing the value or creating an authorization

### Requirement: Confidential activity and diagnostics
Reach SHALL record attributed request, decision, revocation and use outcomes using allowlisted activity metadata. MCP, Skill and audit outputs MUST exclude secret values, envelopes, saved record IDs and raw Consumer output. Logs, events and exports MUST also omit approval URLs and handles. Only the initiating client SHALL receive the locator via the selected delivery channel and the handle via granted status.

#### Scenario: Target error echoes private input
- **WHEN** a Consumer error contains a synthetic password and session cookie
- **THEN** the Agent receives only a stable failure code and safe receipt metadata, and neither value occurs in diagnostics, live activity, persisted audit or exports

#### Scenario: URL delivered privately
- **WHEN** elicitation succeeds or fails
- **THEN** tool content, structured results, metadata, errors, logs and exports contain neither the approval URL nor its locator, and client responses are never echoed

### Requirement: Automatic desktop approval delivery
The Gateway MUST select a single approval interface for an assigned desktop unlock according to the initiating session's capabilities. Client labels, tool arguments and deployment mode strings MUST NOT select delivery. Desktop receipts MUST contain only authorizationId, state requested, expiresAt and approvalDelivery, plus approvalsUrl for console delivery only. Other operations keep their existing contracts.

#### Scenario: MCP Apps with or without native prompts
- **WHEN** an authorized HTTP client advertises the MCP Apps HTML MIME type
- **THEN** the credential request tool references the approval resource and desktop delivery is app
- **AND** the card opens only the configured HTTPS console inbox on a user gesture, without passing a locator or accepting secrets

#### Scenario: Native prompt
- **WHEN** a bound OAuth client lacks card support and accepts an eligible URL prompt
- **THEN** delivery is elicitation and no additional inbox request is created

#### Scenario: Console inbox
- **WHEN** an authorized client cannot display either interface
- **THEN** delivery is console and the Agent SHALL display approvalsUrl as a clickable link to the configured HTTPS /console/approvals page without credentials, query, fragment or authorization parameters
- **AND** only the designated recently authenticated administrator can list active inbox requests and review them, including requests presented by card

### Requirement: Bounded desktop approval wait
The Gateway SHALL automatically renew only the original authorized Engine session for a pending desktop unlock, without requiring polls. The deadline MUST be fixed at creation and MUST NOT exceed 30 minutes. The wait MUST NOT extend ordinary one-time use or other operations.

#### Scenario: Waiting past the initial lease
- **WHEN** the lease approaches expiry while the desktop request remains pending
- **THEN** the Gateway renews within the original deadline and stops on cancellation, authority loss, ownership change or expiry

#### Scenario: Approval or session expiry
- **WHEN** a host checks a timed-out authorization with the original session still active
- **THEN** status reports expired
- **AND** an observed lease or idle timeout of the original Engine session returns SESSION_EXPIRED without opening a replacement or disclosing another owner's request

### Requirement: Same user and explicit one-time approval
For all OAuth desktop requests the Gateway MUST verify that the originating single-user OAuth grant belongs to the designated approver and that the recently authenticated browser actor is that same admin. It MUST enforce the assigned device, target, Consumer revision, operation and original owner throughout. Only one-time approval is permitted.

#### Scenario: Identity cannot be established
- **WHEN** an OAuth desktop request arrives but the initiating identity is absent, shared, invalid or mismatched
- **THEN** the request fails before preparation without a text fallback or disclosure of the expected identity

#### Scenario: Untrusted review or premature submission
- **WHEN** an actor differs, the link changes, the approval is stale, navigation remains unaccepted or the reviewer attempts save or reuse
- **THEN** no deposit or grant is possible and foreign reviews remain indistinguishable from unavailable reviews

#### Scenario: Browser arrives before navigation acceptance
- **WHEN** the recently authenticated designated administrator opens the page while navigation is pending
- **THEN** lookup returns only a waiting state and the page retries lookup without showing a password field
- **AND** acceptance allows a fresh review while cancellation or expiry stops retries without a decision

#### Scenario: Browser completes independently
- **WHEN** the verified admin explicitly approves a fresh review after navigation acceptance
- **THEN** the existing encrypted deposit and acknowledgment checks apply and only granted status exposes a handle to the bound owner
- **AND** denial yields denied, while closing the page alone keeps the request pending until cancellation or expiry

### Requirement: Desktop host observes the original request
A compatible desktop host SHALL accept a receipt without private links only for its original request and keep at most one live request per target. It MUST keep the original watch active, check status and reconfirm the exact locked target before a single invocation. It MUST NOT infer success from a prompt, browser action or grant.

#### Scenario: Original session restored
- **WHEN** the matching unexpired request is granted and the original watch and lock checks remain valid
- **THEN** the host invokes at most once and reports success only after consumed, outcome success, retention none and independent confirmation of the same ready unlocked desktop

#### Scenario: Interrupted or uncertain operation
- **WHEN** cancellation, watch loss, target change, manual unlock, expiry or an uncertain invocation occurs
- **THEN** the host stops further invocation, cancels pending work where possible and uses read-only reconciliation for uncertain use without automatic retry or replacement
