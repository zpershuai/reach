# Proposal

## Why

[PR #19](https://github.com/zpershuai/reach/pull/19) raises two distinct acceptance problems. An approval can stop at reauthentication, or an approved deposit can succeed on the device while the Gateway reports `unknown` and continues routing work to an unresponsive session.

## What Changes

- Detect unresponsive ready WebSockets at both ends, release stalled sessions within a bounded interval and require fresh session authority. Preserve normal RPC, idle and lease deadlines.
- When a forwarded deposit exceeds its acknowledgment deadline, allow one bounded, read-only check on the original authorized session before resolving the decision. Keep the grant unusable unless the device confirms it while approval remains valid. Never replay a deposit or invocation.
- Distinguish reauthentication, expired review, remote rejection, missing acknowledgment, reconciliation and session loss in safe diagnostics. Keep existing MCP result shapes and recent-authentication checks.
- Exercise lost replies and sustained stalls independently with synthetic credentials. Require clean recovery and repeatable end-to-end approval, invocation and closure before declaring acceptance.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `gateway-session-transport` detects a silent peer and bounds cleanup of ready and closing sessions.
- `engine-runtime` detects an unreachable Gateway even when the socket remains locally open and keeps probes separate from application activity.
- `credential-authorization` resolves uncertain deposit acknowledgments under the original approval and separates pre-submission failures from uncertain execution.
- `gateway-activity-audit` records correlated, redacted outcomes for the approval and delivery stages.

## Impact

The change touches the TypeScript Gateway, console, Rust Engine transport and runtime, protocol and operator documentation, and Linux integration tests. It uses standard WebSocket control frames and the existing signed credential status RPC. No new MCP tool, stored secret, deployment dependency or change to Consumer permissions is required. The broader diagnostics work in [PR #20](https://github.com/zpershuai/reach/pull/20) remains separate.
