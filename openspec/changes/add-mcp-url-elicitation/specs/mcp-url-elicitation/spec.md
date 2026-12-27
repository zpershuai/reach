# mcp-url-elicitation Specification

## Purpose

Let a verified user open a private approval page through the initiating MCP client while keeping sensitive input outside the conversation.

## MODIFIED Requirements

### Requirement: Explicit URL capability
The Gateway SHALL offer URL elicitation only during an eligible HTTP tool call on a session negotiated as MCP 2025-11-25 with an explicit object-valued `capabilities.elicitation.url` at initialization. Client labels, version alone and capabilities of another session MUST NOT enable it.

#### Scenario: Client advertises both modes
- **WHEN** an eligible request arrives with both form and URL capabilities but no MCP Apps support
- **THEN** the Gateway sends one `elicitation/create` with mode `url`, a concise navigation message, a unique elicitationId and the validated URL
- **AND** it sends no form schema or secret input prompt

#### Scenario: Absent or unusable capability
- **WHEN** the capability is missing, empty, form-only, malformed or declared under an older negotiated version
- **THEN** the Gateway treats URL navigation as unsupported and selects the card or authenticated inbox before starting the interaction

### Requirement: Private navigation
The Gateway MUST send only a server-generated HTTPS URL on the configured trusted console origin. The URL MUST carry only an opaque review locator and confer no authority. The Gateway MUST keep the locator out of the message, correlation IDs, model-visible results, errors, diagnostic metadata, activity and logs. It MUST NOT request secrets through MCP.

#### Scenario: Unexpected destination
- **WHEN** a prepared link differs from the configured origin or the exact console review route
- **THEN** no elicitation or text link is delivered and the prepared request is invalidated

#### Scenario: Client sees the navigation prompt
- **WHEN** the client presents the request
- **THEN** only the protocol URL field contains the link and a browser visit alone cannot approve, deposit or invoke
- **AND** client compatibility requires displaying the full URL before consent, no prefetch or automatic opening and a browser surface isolated from the model and client

### Requirement: Navigation decisions
The Gateway SHALL match a response once to its active server request, originating tool call, MCP session, verified principal and user. Only `accept` with omitted `content` or an empty JSON object permits continuing to the independent approval flow. The Gateway MUST NOT interpret navigation as approval, issue a handle on that basis or send another prompt automatically.

#### Scenario: Accepted navigation
- **WHEN** a valid accept arrives before the deadline
- **THEN** the original tool call completes without waiting for browser approval and the caller can observe the original authorization separately

#### Scenario: Empty response compatibility
- **WHEN** the client returns accept with `content: {}`
- **THEN** the response has the same effect as omitting content
- **AND** null, arrays, scalars and objects with any field are invalid

#### Scenario: Declined, dismissed or interrupted
- **WHEN** the client replies decline, cancel, a matching invalid result or a JSON-RPC error, or the pending exchange ends without a valid decision
- **THEN** the Gateway stops the interaction, blocks use and initiates bounded cancellation of the original pending authorization without falling back to text
- **AND** a late acceptance cannot revive it and no confirmed cancellation is reported without evidence

#### Scenario: Unrelated response
- **WHEN** an unknown, duplicate, late or foreign response arrives
- **THEN** it cannot resume a call, reveal pending work or change any live authorization, even if the sessions share Engine ownership
