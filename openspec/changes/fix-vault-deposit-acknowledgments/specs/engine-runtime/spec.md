# Spec Delta

## ADDED Requirements

### Requirement: Engine detects a silent Gateway
The Engine SHALL independently test its active WebSocket using standard Ping frames at least every 15 seconds by default, including during tool execution. It MUST treat a failed probe send or absence of a matching Pong on that connection within 10 seconds as a disconnect. Probe traffic MUST NOT extend application idle, authorization, lease, execution or rotation deadlines.

#### Scenario: Connection remains open locally after remote loss
- **WHEN** an idle Engine receives no matching Pong and no close frame
- **THEN** the Engine starts draining by the probe deadline, discards session authority and resumes heartbeat only after successful cleanup and applicable backoff
- **AND** a later session cannot continue the old approval or replay old work

#### Scenario: Worker in progress
- **WHEN** a tool is running while the peer answers probes
- **THEN** normal work and control messages continue under existing limits
- **AND** losing probe responses requests cancellation and bounded draining without claiming that committed effects were undone

#### Scenario: Probe traffic alone
- **WHEN** the Engine exchanges Ping and Pong frames with an otherwise idle Gateway
- **THEN** it answers peer probes and still enforces the original application idle deadline and the earlier of lease and rotation limits
