# Spec Delta

## ADDED Requirements

### Requirement: HTTP request failure reference
The Gateway SHALL assign an independent reference before authentication or body admission and return it in `X-Reach-Diagnostic-Id` on HTTP MCP failures. Existing HTTP and JSON-RPC status semantics MUST remain intact. Where a JSON-RPC error is returned its data SHALL carry safe diagnostic evidence. No new response may reveal hidden resources.

#### Scenario: Authentication or validation fails
- **WHEN** authentication fails or an admitted body cannot be parsed
- **THEN** the response identifies the safe stage and reference without creating an Engine session or echoing input
- **AND** the reference appears in bounded transport diagnostics even if repeated auth events are coalesced

#### Scenario: Queue expires
- **WHEN** an admitted call exceeds its budget before dispatch
- **THEN** HTTP 408 identifies the queue stage and not_sent execution, and draining the queue later does not dispatch it

### Requirement: Response expiry accounts for work already started
HTTP MCP SHALL keep a separate disposition per call under its HTTP request reference, including March batches. On response expiry it MUST stop undispatched work, retain the last evidence for active work and prevent late completions from producing another response or affecting the next request.

#### Scenario: Batch expires during a mutation
- **WHEN** one batch item has completed, a second has been sent without a reply and a third remains queued at the response deadline
- **THEN** the timeout references the batch and warns against replay, and operator evidence distinguishes the completed, uncertain and unsent children
- **AND** a late result stays associated with the second item alone

#### Scenario: Concurrent sessions share an owner
- **WHEN** two sessions for the same OAuth client issue calls with equal JSON-RPC IDs
- **THEN** the attempts and their deadlines remain distinguishable, and one timeout cannot relabel the other's result
