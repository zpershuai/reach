# credential-vault Specification

## Purpose

Protect credentials on the destination device while enforcing one use per authorization independently of how long a credential is retained.

## Requirements

### Requirement: Desktop deadline across renewals
Gateway, Engine and Vault SHALL enforce one signed deadline for desktop unlock review, approval and single use, at most 30 minutes from request creation. The original session MAY renew while waiting for approval or use. Each operation MUST require the same live session and current authority.

#### Scenario: Delayed use after approval
- **WHEN** an approved desktop unlock spans a lease renewal and the client polls more than 55 seconds after opening review
- **THEN** the original deadline still applies and the client may invoke at most once
- **AND** expired sessions, revoked authority and use at or after the deadline are rejected

### Requirement: Bound opaque deposit
The Engine SHALL accept only authenticated, unexpired deposits bound to the authorization, requester, session, device, Consumer identity and revision, operation, target, retention choice and expiry. Gateway and Engine MUST handle encrypted payloads or restricted references without receiving decryption keys. The designated recipient MUST verify protected context before use.

#### Scenario: Substitution
- **WHEN** a valid delivery is moved to another device, session, Consumer, target or request, or its retention flag or expiry is altered
- **THEN** the mismatched delivery cannot release a credential or create a retained item

#### Scenario: Delayed deposit
- **WHEN** an expired, denied, cancelled or already consumed authorization receives another deposit
- **THEN** the Engine cannot grant a use or extend the original deadline

### Requirement: Atomic single-use claim
The device SHALL atomically transition a live grant to claimed once, conditional on matching scope, authenticated Consumer, current authorization and local deadline. The transition MUST precede delivery. A failed operation, crash or lost receipt MUST NOT restore a claim. Expiry, session loss, revocation or restart MUST invalidate outstanding unclaimed grants.

#### Scenario: Two competing claims
- **WHEN** concurrent invocations race for a single grant with different transport IDs
- **THEN** at most one claim wins and only its Consumer can receive the protected payload

#### Scenario: Expiry or revocation wins
- **WHEN** a grant expires without traffic or the device processes revocation before claim
- **THEN** the device deletes the one-time payload and no later invocation can claim it

#### Scenario: Failure beyond the claim boundary
- **WHEN** the Consumer fails or the device restarts after claim and before receipt
- **THEN** the original authorization stays unusable and a retry requires fresh consent

### Requirement: Retention and reuse
One-time records SHALL be deleted after consumption, cancellation, revocation or expiry. Only explicit opt-in MAY create a reusable record in OS-backed secure storage or a reviewed equivalent. Each reuse MUST require a new short-lived authorization for the same approver, device, Consumer, operation and target. No general secret listing, export or read interface SHALL be available.

#### Scenario: Save and reuse
- **WHEN** the approver explicitly saves a credential and later requests the same operation after restart
- **THEN** the matching private approval flow can offer reuse without re-entry, and no delivery occurs until a fresh approval

#### Scenario: Wrong approver or changed scope
- **WHEN** a different approver or a request for a different target attempts reuse
- **THEN** the record is neither offered nor usable

#### Scenario: Store unavailable
- **WHEN** secure storage is missing, locked or reports a save failure
- **THEN** the system reports retention unavailable and never silently saves elsewhere or changes the user's choice

#### Scenario: Saved record revoked or expired
- **WHEN** the owner revokes a saved credential or its retention deadline passes
- **THEN** the device blocks pending and subsequent claims against it and deletes it, keeping failed deletions inaccessible until cleanup succeeds
