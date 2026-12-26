# Spec Delta

## ADDED Requirements

### Requirement: Engine records the last observed RPC boundary
The Engine SHALL provide bounded diagnostic evidence for request receipt, queue expiry, authorization, execution and reply handling with a derived hop reference when available. Local records MUST distinguish a known outcome from an interrupted worker or an unconfirmed Consumer result and distinguish execution from serialization or send failure.

#### Scenario: Expired queued write
- **WHEN** a queued write reaches dispatch past its deadline
- **THEN** Engine evidence shows an expired request with no tool execution and the same hop reference as the Gateway when supplied

#### Scenario: Reply cannot be written
- **WHEN** a tool succeeds but the reply exceeds the byte limit or the socket write fails
- **THEN** the local success and separate reply failure remain distinguishable by stage and code without claiming caller receipt

#### Scenario: Local credential adapter fails
- **WHEN** the Engine observes a local Vault connection failure, an invalid receipt or an uncertain Consumer result
- **THEN** evidence identifies the observed local boundary and a bounded reason without attributing an unobserved result to the Consumer

### Requirement: Active-session evidence remains bounded
Engine diagnostic reporting SHALL make available evidence observable during active work without waiting for session teardown. It MUST preserve the lifecycle event bound, cancellation, worker drain and transport deadlines. A blocked sink MUST NOT stall execution or produce unbounded backlog.

#### Scenario: Stalled worker and slow diagnostic sink
- **WHEN** an active worker exceeds its hard bound and the diagnostic sink is slow
- **THEN** earlier receipt and dispatch evidence can be emitted before worker completion, excess diagnostics can be dropped with bounded accounting, and cancellation and cleanup still follow the existing deadlines
- **AND** cancellation does not imply rollback of committed effects
