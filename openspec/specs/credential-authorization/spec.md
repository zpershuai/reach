# credential-authorization Specification

## Purpose

Let an Agent request a specific use of a credential while keeping secret entry and the decision to grant access under human control.

## Requirements

### Requirement: Private request and status
HTTP and bundled stdio MCP SHALL support requesting, checking, cancelling and invoking a credential authorization. Requests MUST identify a device, registered Consumer, operation and target. They MUST reject secret fields and caller-provided approval details. A pending request SHALL return an opaque ID, state and expiry without waiting for browser approval. Legacy delivery includes a private HTTPS approval URL. URL elicitation replaces that field with `approvalDelivery: "elicitation"`.

#### Scenario: Host has no private input surface
- **WHEN** an authorized Skill requests login on a ready device
- **THEN** the caller can present the link and poll for status, and opening or previewing the link grants no authority

#### Scenario: Secret submitted as a tool argument
- **WHEN** a caller supplies an extra password, envelope or saved-record field
- **THEN** validation fails without echoing the value or creating an authorization

### Requirement: Human decision for each use
The trusted UI SHALL show the verified requester, device, Consumer, operation, target, expiry and retention choice. Each approval MUST require an explicit action by the designated recently re-authenticated console admin with valid Origin and CSRF checks. The UI SHALL encrypt new input for the registered recipient before submission and allow selection of a matching saved record only in this private flow.

#### Scenario: One-time approval
- **WHEN** the designated admin enters a credential and approves with the default retention choice
- **THEN** only ciphertext leaves the approval UI for delivery and the requester receives a scoped handle only after the device acknowledges deposit

#### Scenario: Wrong authority or changed request
- **WHEN** a link holder lacks the required session, submits a stale or foreign decision, or changes the target after review
- **THEN** the decision fails without deposit or disclosure of saved credentials

#### Scenario: Reject a request
- **WHEN** the approver denies a pending request
- **THEN** status reports denied and a subsequent approval or invocation cannot revive it

### Requirement: Cancellation and bounded outcomes
Cancellation MUST block future invocation immediately at the Gateway. The system SHALL distinguish confirmed cancellation before claim, a completed or in-flight claim and an uncertain outcome. Only an approved handle for that request can initiate use. No timeout or retry SHALL cause automatic replay.

#### Scenario: Cancel before approval
- **WHEN** the requester cancels a pending request twice
- **THEN** both calls report cancellation and a delayed approval cannot issue a handle

#### Scenario: Concurrent cancellation and invocation
- **WHEN** an invocation has been forwarded and cancellation arrives
- **THEN** confirmed cancellation requires device confirmation that no claim won, and an unavailable device yields an uncertain outcome until reconciled

#### Scenario: Receipt lost
- **WHEN** a claimed operation loses its reply
- **THEN** the owner can check for a redacted success, failure or unknown outcome without initiating another use

### Requirement: Confidential activity and diagnostics
Reach SHALL record attributed request, decision, revocation and use outcomes using allowlisted activity metadata. MCP, Skill and audit outputs MUST exclude secret values, envelopes, saved record IDs and raw Consumer output. Logs, events and exports MUST also omit approval URLs and handles. Only the initiating client SHALL receive the locator via the selected delivery channel and the handle via granted status.

#### Scenario: Target error echoes private input
- **WHEN** a Consumer error contains a synthetic password and session cookie
- **THEN** the Agent receives only a stable failure code and safe receipt metadata, and neither value occurs in diagnostics, live activity, persisted audit or exports

#### Scenario: URL delivered privately
- **WHEN** elicitation succeeds or fails
- **THEN** tool content, structured results, metadata, errors, logs and exports contain neither the approval URL nor its locator, and client responses are never echoed

### Requirement: Confirm an uncertain deposit before resolving approval
When the local reply timer expires after forwarding a deposit, the Gateway SHALL attempt at most one signed, read-only status check on the same live authorization before deciding. It MUST limit this check to two additional seconds and the remaining approval and session lifetime. Only a matching, validated granted receipt under unchanged authority SHALL allow a handle. Neither deposit nor invocation may be replayed.

#### Scenario: Lost acknowledgment with a reachable device
- **WHEN** the deposit reply times out and the original session, policy and approval remain valid with time available
- **THEN** the Gateway sends one status check without the credential payload, keeping public status depositing without a handle while it waits
- **AND** a matching granted receipt before the deadline allows the owner to obtain exactly one usable handle through status

#### Scenario: No confirmation
- **WHEN** confirmation is unavailable, invalid, mismatched, too late or inconclusive
- **THEN** the decision returns unknown without a handle and requests best-effort revocation where still authorized
- **AND** neither late replies nor subsequent polling can grant that authorization or initiate another deposit

#### Scenario: Revocation races with confirmation
- **WHEN** cancellation, expiry, session loss, policy change or assignment replacement wins before the decision commits
- **THEN** a returned grant cannot displace the newer state or authorize invocation, including after reconnect

#### Scenario: Definitive failure or a request never forwarded
- **WHEN** the Engine returns an explicit error or the Gateway rejects the deposit before sending it
- **THEN** the Gateway withholds the handle and does not use a status check to convert the failure into approval

### Requirement: Approval page distinguishes review failures from uncertain delivery
The approval page MUST distinguish required reauthentication and an unavailable or expired review from an uncertain submitted decision. It SHALL clear sensitive input on interruption and require fresh explicit confirmation after reauthentication. It MUST preserve identical public rejection behavior for missing, stale and unauthorized reviews.

#### Scenario: Reauthentication during approval
- **WHEN** lookup or decision requires recent authentication
- **THEN** no deposit is dispatched for that rejected attempt and successful reauthentication loads a fresh review without resubmitting the previous decision

#### Scenario: Review unavailable or decision response lost
- **WHEN** the server definitively rejects an unavailable review before dispatch
- **THEN** the page indicates that the review is unavailable without identifying another approver or disclosing a saved credential
- **AND** if a submitted decision instead loses its response, the page indicates uncertainty and never retries automatically

### Requirement: Credential observation and operation outcomes are independent
Reach SHALL preserve the validity of a status observation separately from the authorization state and Consumer outcome. A successful observation MUST NOT imply successful use. Public receipt fields, handle restrictions and error vocabulary MUST remain compatible. An unavailable query MUST NOT manufacture a definitive use result.

#### Scenario: Consumed receipt with uncertain outcome
- **WHEN** a valid status query returns state consumed and outcome unknown
- **THEN** MCP returns the unchanged receipt as a successful query with separate unknown execution evidence
- **AND** audit shows a successful observation, unknown execution and a non-success summary with a safe reason

#### Scenario: Pending, failed and successful uses
- **WHEN** a caller observes an in-progress use or a consumed receipt with failure or success
- **THEN** operation evidence respectively shows pending, failed or succeeded, and only the last confirms successful use

#### Scenario: Query fails after possible use
- **WHEN** an authorized status check cannot obtain a valid reply after an invocation
- **THEN** evidence distinguishes failed observation from unknown use and permits only existing read-only reconciliation without replay

### Requirement: Private credential evidence follows the original authorization
Only authorized operator evidence SHALL link preparation, valid review, decision, delivery, confirmation, status, invocation and revocation with an independent private operation reference. Each request and internal send MUST remain independently identifiable. Public diagnostics MUST preserve indistinguishable rejection and existing authority boundaries.

#### Scenario: Unavailable preparation
- **WHEN** preparation fails before sending, loses transport or produces an invalid receipt
- **THEN** public content keeps the safe credential error and the operator can distinguish the observed causes under its diagnostic reference

#### Scenario: Lost deposit reply
- **WHEN** an eligible deposit timeout triggers the existing single bounded confirmation
- **THEN** the operator can relate each distinct send and the final decision to a later authorized status observation
- **AND** unconfirmed delivery issues no handle and triggers no additional deposit or invocation

#### Scenario: Inaccessible review or authorization
- **WHEN** a caller supplies a missing, stale or foreign identifier
- **THEN** the response and diagnostic metadata do not reveal existence or link the rejected attempt to another owner's private operation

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
