# Spec Delta

## ADDED Requirements

### Requirement: Display and replace automatic OAuth workspace access
The Clients view SHALL distinguish access to `default` on all current and future devices from individual permissions, no access and legacy global access. It MUST show read, write and execute and explain that saving individual permissions replaces the automatic rule. A recently re-authenticated admin MUST be able to replace or revoke this access.

#### Scenario: No individual rows
- **WHEN** a client has the automatic rule and no devices have registered yet
- **THEN** Clients shows the scope and all three operations without labelling the app as having no access or global authority

#### Scenario: Replace with a restricted policy
- **WHEN** an admin opens the permission editor for this client
- **THEN** it explains the replacement and offers the existing individual resource controls
- **AND** cancelling keeps the rule while saving an empty list removes all workspace access including on future devices

#### Scenario: Assignments remain separate
- **WHEN** an admin reviews skill access for an automatically covered device
- **THEN** the app is eligible for explicit assignment and no skill appears granted solely because of the workspace rule
