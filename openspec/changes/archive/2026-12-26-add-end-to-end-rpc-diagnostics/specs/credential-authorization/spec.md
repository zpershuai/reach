# Spec Delta

## ADDED Requirements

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
