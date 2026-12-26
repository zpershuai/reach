# Proposal

## Why

Reach can return the same deadline error for an unsent request and a write whose reply never arrived. As reported in #20, the first failure gives the caller too little evidence to recover safely, and even a successful credential status query can hide an uncertain operation in the audit trail.

## What Changes

- Give each failed call a safe diagnostic reference, a stable code, the last observed stage, evidence about execution and a method-specific next step. Cover hosted HTTP MCP, bundled stdio MCP and the Gateway controller routes they use.
- Link Gateway evidence to Engine dispatch, local execution and reply handling, including when the reply never reaches the Gateway. Preserve the original cause and uncertainty when a caller budget expires first.
- Separate the result of checking status from the operation being checked. Let an authorized operator follow a credential request through approval, delivery, confirmation and use without exposing capabilities.
- Keep existing protocol versions, tool names, error codes, HTTP statuses, strict credential payloads, authority checks, time limits and replay protections. Make diagnostic metadata optional for older peers.

## Capabilities

### New Capabilities

- `rpc-diagnostics` defines the common evidence model, MCP presentation and safe recovery behavior across methods and transports.

### Modified Capabilities

- `mcp-streamable-http` correlates ingress, queue and response failures, including batches.
- `gateway-session-transport` distinguishes refusal, attempted delivery, reply deadline, disconnection and remote error.
- `reach-rpc-contract` adds optional, bounded diagnostic correlation to the existing request envelope.
- `engine-runtime` reports correlated local dispatch, execution and reply evidence.
- `credential-authorization` separates observation from use and preserves safe reasons across private approval and authorized calls.
- `gateway-activity-audit` extends the metadata allowlist and makes related evidence searchable without double counting.
- `diagnostic-confidentiality` limits diagnostic references and error details at each trust boundary.

## Impact

The work spans TypeScript MCP adapters, Gateway forwarding and authorization, console activity storage and exports, Rust Engine runtime, shared fixtures and bilingual operator guides. It requires an additive activity schema migration. Existing applications can keep parsing their current result payloads. No tracing service, new privileges, automated retries or deployment changes are required. The live Vault acceptance work tracked separately in #19 remains independent.
