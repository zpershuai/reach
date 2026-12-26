# Spec Delta

## ADDED Requirements

### Requirement: Bounded WebSocket failure detection
The Gateway SHALL probe ready Engine WebSockets with standard Ping frames at least every 15 seconds by default. Only a matching Pong on the same socket within 10 seconds SHALL satisfy the outstanding probe. Probes MUST NOT renew a lease, reset application idle time or acknowledge an RPC.

#### Scenario: Unresponsive peer with no close frame
- **WHEN** a probe fails to send or the matching Pong deadline passes
- **THEN** the Gateway stops forwarding, fails outstanding waiters once and releases the failed binding without waiting for the full lease
- **AND** it reports a transport failure, preserves duplicate protection and requires a fresh Agent open

#### Scenario: Responsive transport with a lost application reply
- **WHEN** a credential acknowledgment times out while the socket answers probes
- **THEN** the Gateway checks liveness promptly and preserves the original RPC deadline
- **AND** a Pong alone neither confirms delivery nor triggers replay

#### Scenario: Probes during application inactivity
- **WHEN** both peers answer probes but no application activity extends the idle window
- **THEN** the ordinary idle and lease bounds still apply

### Requirement: Bounded session close and socket isolation
The Gateway SHALL stop forwarding when close starts and release an unresponsive closing socket within 10 seconds by default, even if control frames continue. Cleanup, replies and timers MUST affect only the socket that owns them.

#### Scenario: Close stalls despite a responsive peer
- **WHEN** the Agent requests closure and the peer never completes the close handshake
- **THEN** the binding leaves closing by the close deadline and reports an unconfirmed disconnect without asserting successful remote cleanup

#### Scenario: Stale callbacks after a new open
- **WHEN** a stale Pong, reply, timer or close callback arrives after a replacement socket becomes ready
- **THEN** the replacement keeps its timers, pending work and ownership, and other Engines remain unaffected
