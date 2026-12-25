# Spec Delta

## ADDED Requirements

### Requirement: Explicit credential request permission
The Gateway SHALL require an authenticated principal, a visible Engine and an explicit assignment for that principal, device, Consumer revision, operation and target before accepting a credential request. Only a recently re-authenticated console admin can grant this permission. No workspace right, global role, Skill assignment, OAuth consent or automatic grant SHALL confer it or approve a use.

#### Scenario: Default after upgrade
- **WHEN** a new or existing client, including a global Owner, lacks an assignment
- **THEN** it has no credential tools for that scope and its existing non-credential permissions remain unchanged

#### Scenario: Assignment without consent
- **WHEN** an assigned client requests a login and supplies a valid execution grant
- **THEN** the request still requires human approval and the grant cannot invoke the Consumer

### Requirement: Credential ownership and invalidation
All client entry points SHALL enforce the authenticated request owner, bound Engine session and current policy at admission and before forwarding. A leaked handle, matching label or client-provided identity MUST NOT grant access. Rotation, revocation, loss of scope and session retirement MUST block new use and invalidate outstanding authorizations without granting another client ownership.

#### Scenario: Foreign request
- **WHEN** a client attempts status, cancellation or invocation with another client's ID or handle
- **THEN** the response matches an unknown request and leaves the owner's authorization unchanged

#### Scenario: Queued invocation loses authority
- **WHEN** a client loses permission after approval but before a queued invocation is forwarded
- **THEN** no invocation is sent, the authorization is invalidated and a cached tool cannot recover access

#### Scenario: Unauthenticated local trial
- **WHEN** a loopback caller without authentication attempts a credential operation
- **THEN** the Gateway denies it even if ordinary local operations are enabled
