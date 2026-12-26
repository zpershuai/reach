# Spec Delta

## ADDED Requirements

### Requirement: Diagnostic joins carry no authority
Public diagnostics SHALL contain only a fresh opaque diagnostic reference, approved codes, stages, execution and recovery information. Private operation and hop references MUST stay in operator evidence. Diagnostic values MUST NOT grant access, identify a credential, replace replay protection or change authority. Untrusted fields MUST NOT be copied verbatim into new diagnostic fields.

#### Scenario: Forged correlation fields
- **WHEN** a controller supplies plausible diagnostic IDs, credential-shaped strings or repeated nonce values
- **THEN** distinct attempts retain independent Gateway references and no supplied hint authorizes access or joins a private authorization
- **AND** an optional client correlation hint is treated only as unverified evidence

#### Scenario: Caller uses a diagnostic reference as a capability
- **WHEN** a caller presents a reference in place of authorization, a grant or an invocation handle
- **THEN** existing authentication and ownership checks reject it without disclosing another caller's data

### Requirement: Errors are reconstructed from approved evidence
MCP adapters, Gateway and Engine SHALL use bounded allowlisted reasons and locally authored recovery text at public and operator diagnostic boundaries. Unknown upstream codes MUST map to safe fallback codes. Credential and skill restrictions MUST apply even during validation, shutdown and logging failures. Existing authorized application payloads remain separate.

#### Scenario: Untrusted error injection
- **WHEN** a peer embeds markers, newlines, target URLs, private content or capabilities in error fields, exceptions or invalid receipts
- **THEN** no marker reaches MCP error text or metadata, HTTP diagnostic headers, service logs, events, stored activity or exports
- **AND** no error can inject a second log line or defeat message size limits

#### Scenario: Authorized data remains usable
- **WHEN** an authorized caller reads a file, retrieves process logs or checks a granted authorization
- **THEN** existing permitted data remains in its application result and none of it is copied into diagnostic fields
