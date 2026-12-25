# credential-authorization Specification

## Purpose

Let an Agent request a specific use of a credential while keeping secret entry and the decision to grant access under human control.

## Requirements

### Requirement: Private request and status
HTTP and bundled stdio MCP SHALL support requesting, checking, cancelling and invoking a credential authorization. Requests MUST identify a device, registered Consumer, operation and target. They MUST reject secret fields and caller-provided approval details. A pending request SHALL return an opaque ID, expiry and a private HTTPS approval URL without waiting for human input.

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
Reach SHALL record attributed request, decision, revocation and use outcomes using allowlisted activity metadata. MCP, Skill and audit outputs MUST exclude secret values, envelopes, saved record IDs and raw Consumer output. Logs, events and exports MUST also omit approval URLs and handles. Only the initiating client SHALL receive the approval locator and invocation handle through tool results.

#### Scenario: Target error echoes private input
- **WHEN** a Consumer error contains a synthetic password and session cookie
- **THEN** the Agent receives only a stable failure code and safe receipt metadata, and neither value occurs in diagnostics, live activity, persisted audit or exports
