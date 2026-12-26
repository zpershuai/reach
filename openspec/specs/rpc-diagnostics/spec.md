# rpc-diagnostics Specification

## Purpose

Help callers and operators diagnose failed Reach operations from a single attempt and choose a safe next action.

## Requirements

### Requirement: Consistent MCP failure evidence
Hosted HTTP and bundled stdio MCP SHALL supply `result._meta["reach/diagnostic"]` with a fresh diagnosticId, stable code, stage, execution and nextAction for failed tools and failed or uncertain operation receipts. Ordinary error text MUST retain the leading code and include the stage, recovery guidance and reference. Strict credential content and existing tool error semantics MUST remain compatible.

#### Scenario: Same deadline code at different boundaries
- **WHEN** a file operation expires before dispatch and another expires after send without a reply
- **THEN** both adapters preserve DEADLINE_EXCEEDED and distinguish dispatch with not_sent from reply with unknown
- **AND** the caller can use each reference to locate the corresponding evidence without running an unrelated operation

#### Scenario: Valid status with an uncertain receipt
- **WHEN** an authorized caller receives a valid status result for an uncertain operation
- **THEN** the call remains a successful observation, the original JSON payload is unchanged and diagnostic execution is unknown

### Requirement: Evidence determines execution
Execution SHALL be one of `not_sent`, `rejected`, `pending`, `succeeded`, `failed` or `unknown`. A known timeout MUST remain identifiable independently of execution. Rejection requires evidence of refusal. Failure and success require a definitive result. Missing evidence after a possible handoff MUST yield unknown.

#### Scenario: Remote deadline
- **WHEN** an Engine returns a deadline error without evidence about committed effects
- **THEN** the caller sees an Engine error with unknown execution, distinguishable from a local reply timer

#### Scenario: Duplicate of an uncertain operation
- **WHEN** a later attempt is rejected as a duplicate
- **THEN** rejection applies only to that attempt and does not resolve the earlier operation

### Requirement: Recovery follows the requested operation
Reach SHALL select bounded recovery instructions by method, stage, evidence and ownership. It MUST NOT automatically replay a mutation, widen access or acquire another session to reconcile an uncertain result.

#### Scenario: File or skill operation
- **WHEN** a file mutation loses its reply or a read-only call encounters a transient failure
- **THEN** a mutation directs the caller to re-read and verify the revision, while a read can suggest retry after readiness

#### Scenario: Process control loses a reply
- **WHEN** a launch or stop may have executed
- **THEN** guidance directs the owner to process status on the original session and retains same-launchId and identical-parameter restrictions for a launch retry after confirmed absence
- **AND** lost ownership requires inspection without automatic relaunch

#### Scenario: Missing credential reference
- **WHEN** a credential request may have reached the Gateway but no authorization identifier was received
- **THEN** the caller is directed to inspect the diagnostic reference without resubmitting the operation

### Requirement: Stdio preserves evidence across controller HTTP
Bundled stdio SHALL retain validated Gateway diagnostics when available. If the response is lost or a legacy Gateway omits diagnostics, stdio MUST return a local reference and classify only facts it can establish. A lost response from an updated Gateway SHALL be traceable through a separate per-request client reference when both sides recorded the request.

#### Scenario: Connection breaks after submission
- **WHEN** a controller write loses its HTTP response
- **THEN** the stdio caller sees an uncertain result and a local reference, and the matching client reference links stderr to Gateway evidence if received
- **AND** stdout contains only protocol messages

#### Scenario: Older Gateway
- **WHEN** an older peer returns a known refusal or an ambiguous transport error
- **THEN** established refusal and cleanup behavior is preserved and no unsupported execution guarantee is inferred
