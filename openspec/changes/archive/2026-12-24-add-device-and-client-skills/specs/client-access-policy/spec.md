# Spec Delta

## ADDED Requirements

### Requirement: Explicit skill assignments
The Gateway SHALL persist assignments by stable delegated or OAuth principal, Engine, source, name and revision. Scoped access MUST require a visible Engine, an explicit assignment and a matching active skill. New and upgraded scoped identities start with none. Existing global identities retain global access to enabled active skills. Assignments MUST NOT change workspace rights, grants or session ownership.

#### Scenario: Two clients use one device
- **WHEN** two scoped clients have the same label and workspace rights but only the first has local report revision A on engine-a
- **THEN** only the first can discover or read that copy
- **AND** neither gains access to a managed namesake, another device or a new revision B

#### Scenario: One client uses two devices
- **WHEN** a client has local report on engine-a and managed review on engine-b
- **THEN** each device lists only its assigned active entry and an unavailable device never causes substitution from another

#### Scenario: Read-only instructions
- **WHEN** an assigned skill tells a read-only client to edit a file or start a process
- **THEN** the original write and execute denials still apply

#### Scenario: Global access
- **WHEN** the Controller, trusted loopback owner or existing legacy-global OAuth identity requests skills
- **THEN** it can read enabled active copies subject to local limits and cannot use its data-plane credential to administer releases

### Requirement: Uniform enforcement and invalidation
REST RPC, HTTP MCP and stdio SHALL apply current policy before forwarding reads and before returning skill data, including one canonicalized `tool.call`. Lists MUST exclude hidden metadata and counts. Hidden and nonexistent skills on a visible device MUST be indistinguishable. Revocation, loss of Engine visibility or managed removal MUST block subsequent access even through cached tools.

#### Scenario: Only stale assignments remain
- **WHEN** none of a scoped client’s assigned revisions match the latest active inventory
- **THEN** HTTP discovery omits skill tools and cached calls on visible devices return `SKILL_NOT_FOUND` with a policy denial event and no session wakeup
- **AND** the console retains the outdated bindings for review

#### Scenario: Forged call
- **WHEN** an unassigned client guesses a skill key and supplies another principal's label or id through a direct or wrapped read
- **THEN** no read is forwarded and the public response matches an unknown skill
- **AND** a nested wrapper still fails with `INVALID_PARAMS`

#### Scenario: Policy changes during a read
- **WHEN** an administrator withdraws access while the Engine is reading a reference
- **THEN** the Gateway withholds the pending body and rejects later reads without requiring a tool refresh

#### Scenario: Persistence and identity lifecycle
- **WHEN** the Gateway restarts or a delegated credential is rotated without changing its principal
- **THEN** assignments remain bound to that principal and the old credential cannot access them
- **AND** revoking the principal or replacing OAuth consent clears its assignments
