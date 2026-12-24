# Spec Delta

## MODIFIED Requirements

### Requirement: Console navigation
The console SHALL provide the following views: Overview, Topology, Clients, Devices, Activity, Skills and Settings, plus a Users view for admins only. Skills SHALL open the operational skill catalogue, including an empty state with setup guidance when no source has been configured.

#### Scenario: Skills is reserved
- **WHEN** an administrator upgrades from a release where Skills is reserved and no source has been enabled
- **THEN** opening Skills shows the empty catalogue and setup guidance without scanning directories, installing packages or creating assignments

#### Scenario: Skills is available
- **WHEN** an administrator opens Skills
- **THEN** the catalogue distinguishes local and managed sources and shows device and assignment status without a reserved badge

#### Scenario: Users hidden from viewers
- **WHEN** a `user` signs in
- **THEN** the navigation has no Users tab and opening `/console/users` shows the Overview instead

### Requirement: Particle encoding
Particle colour SHALL encode the method class (read, write, exec, control, and skill). A successful response MUST return as a hollow mark, an error as a diamond, and a policy denial MUST stop at the policy stage with a denial mark.

#### Scenario: Denied write
- **WHEN** an `rpc.denied` event with stage `policy` arrives for client `Hermes Agent`
- **THEN** a write-class particle travels from that client to the policy stage, shows the denial mark, and the policy stage is highlighted as denied

#### Scenario: Burst of traffic
- **WHEN** more than 20 RPC events per second arrive for one link
- **THEN** particles are aggregated into a counted marker instead of being dropped from the activity table

#### Scenario: Reduced motion
- **WHEN** the browser reports `prefers-reduced-motion: reduce`
- **THEN** particles and ambient animations are replaced by brief highlights of the affected link and stage

#### Scenario: Skill read
- **WHEN** a skill RPC completes successfully
- **THEN** the topology uses the skill colour and returns a hollow response mark

## ADDED Requirements

### Requirement: Skill management across views
Skills SHALL support managed package creation, import, editing, version inspection, publication and deletion of unused releases. Devices SHALL show source, desired and last active revisions, last report time and synchronization outcome with managed install, update, rollback and remove controls. Clients SHALL expose per-identity assignments and distinguish configured access from last confirmed availability. All views MUST support English and Simplified Chinese.

#### Scenario: Diagnose unavailable access
- **WHEN** a client is assigned A but the Engine now reports B
- **THEN** Clients identifies the revision mismatch and lets an admin explicitly assign B
- **AND** Skills identifies the device and affected client without implying B was already authorized

#### Scenario: Offline and local entries
- **WHEN** the last report is stale or an install is pending
- **THEN** Devices distinguishes last known state from a confirmed current installation
- **AND** local entries never offer remote replacement or deletion

### Requirement: Protected skill administration
Gateway management mutations SHALL require an admin session, valid Origin, CSRF protection and recent reauthentication. Viewer sessions MUST have read-only summary access with no package contents or mutation controls. Destructive actions MUST request confirmation. The console MUST render untrusted package text as inert content.

#### Scenario: Viewer calls management APIs
- **WHEN** a viewer bypasses navigation and directly requests a release body or changes an assignment
- **THEN** the Gateway rejects the request without disclosing content or changing state

#### Scenario: Stale edit
- **WHEN** another administrator changes the same target or assignment before an older form is submitted
- **THEN** the older change is rejected with a conflict and the UI offers a refresh
