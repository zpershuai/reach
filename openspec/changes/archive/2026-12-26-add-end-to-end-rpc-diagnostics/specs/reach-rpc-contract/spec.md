# Spec Delta

## ADDED Requirements

### Requirement: Optional per-hop diagnostic correlation
Gateway-to-Engine request envelopes SHALL support an optional `diagnosticNonce` of 32 lowercase hexadecimal characters, generated independently for each send. Both peers SHALL derive the same hopRef from the first 32 lowercase hex digits of SHA-256 over ASCII `reach-hop-v1/` concatenated with the nonce text. Only the derived reference may appear in diagnostics.

#### Scenario: Cross-language correlation
- **WHEN** Rust and TypeScript read a shared request fixture with a valid nonce
- **THEN** they preserve the field and produce the same expected reference without requiring an echoed diagnostic field in a response

#### Scenario: Caller attempts to choose correlation
- **WHEN** a controller supplies diagnostic fields or a forged hop reference
- **THEN** the Gateway ignores those values and independently assigns any outgoing nonce
- **AND** the hint never replaces requestId, changes grant or signature validation, or determines reply matching

### Requirement: Optional hints preserve protocol compatibility
Peers SHALL ignore missing or malformed diagnostic hints without changing the disposition of otherwise valid frames. Reach MUST preserve version 1.0, method-specific validation, deadline and byte limits. If the hint alone would exceed the existing frame budget the Gateway MUST omit it.

#### Scenario: Mixed peers or invalid optional hint
- **WHEN** either peer lacks support or an otherwise valid envelope contains a null, oversized or non-hex hint within the frame budget
- **THEN** the RPC proceeds under the original rules and no remote evidence is inferred from a missing reference

#### Scenario: Envelope at capacity
- **WHEN** a valid request fits only without the hint
- **THEN** it is forwarded without the hint, while a request already over the limit remains rejected
