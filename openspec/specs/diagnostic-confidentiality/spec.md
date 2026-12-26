# diagnostic-confidentiality Specification

## Purpose

Defines confidentiality requirements for service logs, audit events and operational diagnostics across Reach components, while preserving explicitly authorized file and process-output responses as application data.

## Requirements

### Requirement: Sensitive payloads never enter service diagnostics
Gateway, Engine, Connector and installation/update tools SHALL exclude credentials, cookies, setup tokens, authorization codes, file bodies, script arguments and process output from normal and error logs. Raw upstream response bodies, token-bearing URLs and untrusted exception strings MUST NOT bypass this boundary. Authorized file reads and process log responses MUST remain data-plane payloads rather than service logs.

#### Scenario: An upstream error echoes credentials
- **WHEN** an authentication, WebSocket, TLS or update failure includes a sentinel credential or file body in the upstream message
- **THEN** captured stdout, stderr and audit records contain none of those sentinel values

#### Scenario: A caller intentionally requests process output
- **WHEN** an authorized task owner invokes `process.logs`
- **THEN** the bounded output is returned to that caller and is not copied into service logs or activity audit

### Requirement: Diagnostics use bounded approved metadata
Diagnostics SHALL use stable error codes and bounded allowlisted metadata sufficient to identify the failed operation and recovery action. HTTP logs MUST exclude query strings and credential-bearing headers. Audit attribution MUST use the authenticated principal rather than caller-supplied labels for security decisions. Untrusted strings MUST NOT inject additional log records.

#### Scenario: An HTTP request carries secrets in its query
- **WHEN** request logging is enabled and a failed request includes a credential-like query parameter
- **THEN** the log records only an approved route, method, result and timing without the query value

#### Scenario: Error text contains newlines and oversized fields
- **WHEN** a peer supplies newline characters or a large error field
- **THEN** diagnostics remain bounded and cannot create forged log entries

### Requirement: Trust and visibility are explained accurately
Security documentation SHALL state that the trusted Gateway can observe relayed RPC content, that activity audit retains selected metadata, and that trusted scripts run with the Engine account's OS permissions. Workspace path validation MUST NOT be described as script sandboxing. Diagnostic instructions MUST avoid requiring environment dumps, tokens or private file bodies in public issue reports.

#### Scenario: A user follows the troubleshooting procedure
- **WHEN** a user prepares a public issue from documented diagnostic steps
- **THEN** the requested evidence is limited to sanitized versions, error codes and reproduction details, with a separate private security reporting route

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
