# Spec Delta

## ADDED Requirements

### Requirement: Negotiated credential methods
Enabled Engines SHALL advertise the complete supported credential method set in `session.ready.methods`. Gateway and Engine MUST retain the existing session envelope, deduplication, deadline and size limits. Missing capability or incompatible versions MUST fail closed without breaking unrelated operations.

#### Scenario: Old or disabled Engine
- **WHEN** a ready peer omits a required credential method
- **THEN** no credential data is forwarded, authorized attempts return `CREDENTIAL_UNAVAILABLE` and advertised file and process methods remain usable

### Requirement: Private credential RPC contract
Rust and TypeScript SHALL validate strict, bounded camelCase parameters and results for internal `credential.prepare`, `credential.deposit`, `credential.invoke`, `credential.status` and `credential.revoke` calls. Authorization IDs MUST remain distinct from per-message request IDs. Only authenticated Gateway orchestration can issue these calls. Existing grant kinds MUST NOT authorize them.

#### Scenario: Cross-language fixtures
- **WHEN** both implementations process valid one-time, save, reuse, revoke and receipt fixtures
- **THEN** both produce equivalent payloads and reject unknown parameter fields, nulls, oversize inputs, invalid variants and plaintext credential fields as `INVALID_PARAMS`

#### Scenario: Client bypass attempt
- **WHEN** a client sends an internal method directly or through a single `tool.call` on the ordinary RPC path
- **THEN** the Gateway denies the call before forwarding even for a global client, and nested wrappers still return `INVALID_PARAMS`

#### Scenario: Untrusted reply
- **WHEN** a purported receipt has extra output, a mismatched authorization ID or an unrecognized result
- **THEN** the Gateway withholds the response payload and reports an uncertain outcome without replay
