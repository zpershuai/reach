# Spec Delta

## ADDED Requirements

### Requirement: Shared MCP skill discovery
HTTP MCP SHALL map `list_skills`, `get_skill` and `read_skill_file` to the three read-only skill RPCs. Stdio SHALL use `skill.list`, `skill.get` and `skill.read_file`. HTTP and static stdio MUST require `deviceId`. Dynamic stdio MUST use only its selected device. Tools MUST use Gateway authorization and MUST NOT read files on the Connector host.

#### Scenario: HTTP discovery
- **WHEN** an assigned client calls `list_skills` for a sleeping Engine
- **THEN** the call follows existing nonblocking readiness, returning connecting and retryAfterMs until ready
- **AND** after readiness the client can request instructions and a single reference by the returned identity and revision

#### Scenario: Dynamic selection
- **WHEN** a dynamic stdio user selects an authorized capable Engine
- **THEN** the list-change notification makes permitted dot-named tools discoverable without deviceId
- **AND** closing or switching the selection discards the old device's skill context

#### Scenario: Static selection
- **WHEN** static stdio invokes a skill tool without a deviceId
- **THEN** it fails validation without using a previous selection
- **AND** a valid deviceId uses the corresponding configured Gateway and credential

### Requirement: Metadata-safe tool catalog
Initialization and tool descriptions SHALL explain list-before-read and device binding. They MUST NOT embed individual skill names, descriptions, paths or bodies. The Gateway MUST filter the HTTP tool surface by principal and recheck every call. Generic tools MUST remain usable without generating one MCP tool per skill or relying on hosts to process catalog notifications.

#### Scenario: No assignments
- **WHEN** a scoped client has no assigned skills on visible Engines
- **THEN** HTTP tools/list offers no skill tools and guessing a tool call cannot reveal skill data

#### Scenario: Host caches tool definitions
- **WHEN** a host already has the generic tools and an assignment is removed
- **THEN** cached calls cannot return the removed entry even if the host ignores tool-list changes
