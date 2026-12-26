# Spec Delta

## ADDED Requirements

### Requirement: Gateway forwarding preserves failure provenance
The Gateway SHALL report liveness, policy, validation, duplicate, capacity, serialization and deadline failures before handoff separately from attempted delivery, local reply expiry, transport loss and valid Engine errors. Controller responses SHALL expose the Gateway reference in `X-Reach-Diagnostic-Id` and bounded code, stage and execution headers for failures without changing HTTP status or application payload.

#### Scenario: Refused before forwarding
- **WHEN** the deadline is already exhausted, a duplicate arrives, the pending limit is reached or the envelope exceeds the frame limit
- **THEN** no send or rpc.started occurs, and one terminal record identifies the correct local cause without fabricating a session closure

#### Scenario: Send or reply fails
- **WHEN** sending was attempted and an asynchronous send failure, missing valid reply or disconnect prevents confirmation
- **THEN** diagnostics identify the observed cause and uncertain execution, and preserve duplicate protection across teardown
- **AND** neither a Pong nor a malformed reply establishes success

#### Scenario: Valid Engine error
- **WHEN** the active socket returns a validated matching error
- **THEN** diagnostics identify the Engine stage and safe code, separately from local timeout or transport loss

### Requirement: Waiter evidence is isolated
The Gateway SHALL finalize each waiter once under its owning socket and diagnostic reference. Existing shorter caller deadlines, hard session timeout teardown, deduplication windows and concurrency limits MUST remain enforced.

#### Scenario: Session timeout interrupts other work
- **WHEN** one session timeout closes a socket with multiple requests outstanding
- **THEN** the triggering request reports its timeout and other waiters report transport loss with their own references
- **AND** later timers, callbacks or replies cannot reclassify a settled request or affect a replacement session

#### Scenario: Policy changes after dispatch
- **WHEN** authorization is withdrawn after handoff and the reply must be withheld
- **THEN** access remains denied, private data is withheld and operator evidence retains the dispatch without asserting that the operation was prevented
