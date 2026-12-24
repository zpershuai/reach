# skill-distribution Specification

## Purpose

Lets administrators distribute versioned skills to selected Engines over outbound connections and observe what each device has actually activated.

## Requirements

### Requirement: Immutable managed releases
An administrator SHALL be able to create, import, edit and publish validated text packages. Published revisions MUST be immutable and separately selectable per Engine. Publishing MUST leave existing targets and assignments untouched. The Gateway MUST prevent deletion of releases still desired or reported active.

#### Scenario: Independent upgrades
- **WHEN** two devices use revision A and the administrator publishes B and selects it only for engine-a
- **THEN** engine-b stays on A and deleting A is rejected while in use
- **AND** selecting A again for engine-a requests a rollback

#### Scenario: Rejected import
- **WHEN** a package has duplicate paths, invalid front matter, unsupported files or exceeds documented limits
- **THEN** publication fails without changing existing releases or device targets

### Requirement: Device-authenticated reconciliation
The Gateway SHALL persist desired installations, removals and last reports across restart. Only the authenticated Engine may report its inventory or fetch its own desired packages. Synchronization MUST use outbound connections independent of agent sessions and heartbeats, respect local opt-in and reject other credential classes and cross-device requests.

#### Scenario: Device is offline
- **WHEN** an administrator requests installation while a device is offline and the Gateway restarts
- **THEN** the request remains pending until the device reconnects and confirms the requested revision
- **AND** synchronization neither opens an agent session nor displaces an existing owner

#### Scenario: Unauthorized download
- **WHEN** engine-b requests a package assigned only to engine-a or a client token calls the sync endpoint
- **THEN** the Gateway discloses no package data or other device inventory

#### Scenario: Local-only device
- **WHEN** the Engine enables only its local root
- **THEN** it can report local summaries and declines all managed installations without creating a managed directory

### Requirement: Atomic activation and removal
An Engine SHALL verify package contents and revision before atomic activation. Failed updates MUST retain the previous valid installation and report a bounded error. Repeated synchronization MUST be idempotent. Stale reports MUST NOT complete a later change. Removal MUST immediately block new managed reads at the Gateway and eventually remove only the selected managed installation.

#### Scenario: Interrupted update
- **WHEN** a download of B fails verification while A is active
- **THEN** A stays active, B remains unconfirmed and retry can install B without exposing partial content

#### Scenario: Withdrawal with management disabled
- **WHEN** a local-only Engine acknowledges a removal-only plan for the current generation
- **THEN** the Gateway releases the target slot and the Engine does not attempt any download
- **AND** a possible managed copy is scheduled for cleanup when management resumes unless a new selection supersedes removal

#### Scenario: Superseded request
- **WHEN** an uninstall supersedes an install and the delayed install acknowledgement arrives
- **THEN** the Gateway keeps the skill unavailable and the next successful reconciliation confirms removal

#### Scenario: Device registration replaced
- **WHEN** an Engine is removed and a new registration reuses its id
- **THEN** the new registration inherits no skill targets, inventory or client skill assignments from the former device
