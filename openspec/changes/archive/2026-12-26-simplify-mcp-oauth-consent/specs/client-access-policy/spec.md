# Spec Delta

## MODIFIED Requirements

### Requirement: Explicit resource and operation authorization
Clients MUST have no access until granted. Individual policies SHALL enumerate Engine IDs and workspace names with independent read, write and execute rights. Missing entries, future Engines and unlisted workspaces MUST be denied by these policies. Write MUST NOT imply execute or vice versa. The all-Engine OAuth rule is a separate scoped grant limited to the exact workspace `default`. Unknown operations MUST be denied.

#### Scenario: Read-only client attempts mutation
- **WHEN** a client authorized only to read `engine-a/docs` requests a write, edit, execution grant or process launch
- **THEN** the request fails with `PERMISSION_DENIED` before forwarding or side effects

#### Scenario: A new workspace appears
- **WHEN** `engine-a` advertises a workspace absent from the client's explicit policy
- **THEN** the client cannot discover or operate on that workspace

#### Scenario: An empty individual policy
- **WHEN** a delegated or OAuth client with an empty individual policy encounters an Engine offering `default`
- **THEN** the client gains no access to that Engine

### Requirement: Explicit legacy Owner compatibility
The configured Controller token SHALL retain its documented global Owner role. OAuth clients predating resource policies SHALL migrate to explicit global legacy policies marked for owner review, without silently changing existing authority. New OAuth registrations MUST have no access before approval. Upgrades MUST preserve existing policies. Public-readiness approval MUST require owner review of all legacy policies. Shared Owner credentials MUST NOT be described as isolated client identities.

#### Scenario: An existing installation upgrades
- **WHEN** a database with OAuth approvals predating resource policies is migrated
- **THEN** each client's prior authority is represented by a visible legacy policy, the Owner token continues to work, and new clients receive no inherited global policy

#### Scenario: Legacy review is incomplete
- **WHEN** a public candidate includes an unreviewed global legacy approval
- **THEN** its readiness gate remains incomplete until the owner explicitly approves or restricts that authority

#### Scenario: An existing scoped approval survives upgrade
- **WHEN** the Gateway upgrades and an existing read-only app refreshes its token
- **THEN** it retains its individual permissions without automatic access to other devices or new operations

## ADDED Requirements

### Requirement: All-Engine default workspace access
A client with the all-Engine OAuth rule SHALL discover all currently registered Engines and receive read, write and execute rights only for the exact name `default`. Registration changes MUST take effect on subsequent requests without reapproval or token replacement. Engine restrictions, grants, ownership, skill assignments and credential approvals MUST remain enforced. This scope MUST NOT confer Owner or legacy-global authority.

#### Scenario: Current and future devices
- **WHEN** an app is approved with one online and one offline Engine and another Engine registers later
- **THEN** the same token lists all three and can read, write and run an allowed script in each available `default` with the required grants
- **AND** removing a device stops further discovery and use of it

#### Scenario: Other workspaces are hidden
- **WHEN** an Engine reports `default`, `Default` and `docs`
- **THEN** only `default` is listed and requests for the others including grants and wrapped calls fail with `PERMISSION_DENIED` before forwarding

#### Scenario: No matching workspace
- **WHEN** an Engine reports only `docs`
- **THEN** the device remains discoverable but no workspace is listed and no request falls back to `docs`
- **AND** if the Engine later adds `default`, the app can use it without a new approval

#### Scenario: Local execution denied
- **WHEN** the Engine offers `default` for files but disables execution there
- **THEN** execution is absent from the reported process workspace list and no script starts

#### Scenario: No unrelated authority
- **WHEN** an app has only the all-Engine rule
- **THEN** it cannot read unassigned skills, request unassigned credentials or control another principal's processes

#### Scenario: Manual restriction supersedes the rule
- **WHEN** an admin replaces the rule with read access to `engine-a/docs`
- **THEN** prior grants are invalidated, affected sessions drain and only the new permission remains after refresh and restart
- **AND** later registrations do not extend that individual policy
