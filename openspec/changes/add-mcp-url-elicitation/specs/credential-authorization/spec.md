# Spec Delta

## MODIFIED Requirements

### Requirement: Private request and status
HTTP and bundled stdio MCP SHALL support requesting, checking, cancelling and invoking a credential authorization. Requests MUST identify a device, registered Consumer, operation and target. They MUST reject secret fields and caller-provided approval details. A pending request SHALL return an opaque ID, state and expiry without waiting for browser approval. Legacy delivery includes a private HTTPS approval URL. URL elicitation replaces that field with `approvalDelivery: "elicitation"`.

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

## ADDED Requirements

### Requirement: Desktop delivery policy
The Gateway SHALL select delivery by authenticated principal for assigned `desktop/unlock` requests. Existing installations default to legacy delivery. Prefer mode allows legacy delivery only when URL support is absent before preparation. Required mode MUST reject paths without URL support before creating an authorization. Tool arguments and client labels MUST NOT select policy.

#### Scenario: Compatibility
- **WHEN** the principal uses legacy delivery or requests another assigned operation
- **THEN** existing HTTP and bundled stdio receipts retain their private link and no elicitation is sent
- **AND** connecting, busy, invalid or unauthorized requests never prompt

#### Scenario: Client lacks URL support
- **WHEN** an old, form-only, bundled stdio or direct control client requests desktop unlock
- **THEN** prefer mode preserves legacy delivery and required mode returns a safe failure without a locator or pending authorization

#### Scenario: Eligible desktop request
- **WHEN** a URL-capable HTTP client in prefer or required mode accepts navigation for its prepared request
- **THEN** the caller receives only authorizationId, state requested, expiresAt and approvalDelivery set to elicitation
- **AND** status and cancellation continue to use the same device and authorization, with no extension of the original deadline

### Requirement: Same user and explicit one-time approval
For elicited desktop requests the Gateway MUST verify that the originating single-user OAuth grant belongs to the designated approver and that the recently authenticated browser actor is that same admin. It MUST enforce the assigned device, target, Consumer revision, operation and original owner throughout. Only one-time approval is permitted.

#### Scenario: Identity cannot be established
- **WHEN** URL delivery is selected but the initiating identity is absent, shared, invalid or mismatched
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
A compatible desktop host SHALL accept a URL-free receipt only for its original request and keep at most one live request per target. It MUST keep the original watch active, check status and reconfirm the exact locked target before a single invocation. It MUST NOT infer success from a prompt, browser action or grant.

#### Scenario: Original session restored
- **WHEN** the matching unexpired request is granted and the original watch and lock checks remain valid
- **THEN** the host invokes at most once and reports success only after consumed, outcome success, retention none and independent confirmation of the same ready unlocked desktop

#### Scenario: Interrupted or uncertain operation
- **WHEN** cancellation, watch loss, target change, manual unlock, expiry or an uncertain invocation occurs
- **THEN** the host stops further invocation, cancels pending work where possible and uses read-only reconciliation for uncertain use without automatic retry or replacement
