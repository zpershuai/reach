# Spec Delta

## ADDED Requirements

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
