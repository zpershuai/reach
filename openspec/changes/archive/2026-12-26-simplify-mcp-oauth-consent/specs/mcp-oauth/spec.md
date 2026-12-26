# Spec Delta

## MODIFIED Requirements

### Requirement: Owner approval with second factor
Authorization MUST use code flow, S256 PKCE, exact redirect URI matching and Gateway-origin submissions. Require an enabled admin's password and, if enrolled, a fresh TOTP or recovery code. Resolve a sole enabled admin automatically and require a username for multiple enabled admins. Deny viewers and disabled accounts. Share sign-in limits and audit. Record the approving username as an admin action. Redirect denials with `access_denied`.

#### Scenario: Native browser form
- **WHEN** an admin submits the approval page in a browser
- **THEN** the page's referrer policy lets the browser send the Gateway origin, and the decision is accepted

#### Scenario: Missing PKCE
- **WHEN** an authorization request omits `code_challenge` or uses `plain`
- **THEN** the Gateway redirects to the client with `invalid_request`

#### Scenario: Wrong second factor
- **WHEN** an admin with TOTP enabled submits a correct password with a wrong code
- **THEN** no code is issued and the failure counts toward sign-in rate limiting

#### Scenario: Admin without TOTP approves
- **WHEN** the sole enabled admin has no TOTP and approves with their correct password alone
- **THEN** the password is the only visible input required, a code is issued and the audit identifies that admin

#### Scenario: Read-only user tries to approve
- **WHEN** an account with role `user` submits correct credentials on the approval page
- **THEN** no code is issued, the page shows the same generic credentials error, and the attempt is audited as a failed approval

#### Scenario: Scope is not explicitly selected
- **WHEN** an authenticated admin approves the displayed scope without selecting any resources
- **THEN** the Gateway issues an authorization code for read, write and execute on `default` across current and future registered Engines

#### Scenario: A read-only app is approved
- **WHEN** an administrator approves an app intended for read-only use
- **THEN** the approval grants the disclosed read, write and execute scope without a read-only option on the form
- **AND** after the administrator replaces it in Clients with read access to `engine-a/docs`, the app can read that workspace but cannot mutate files, run scripts or access another Engine

#### Scenario: Disabled admins and viewers do not count
- **WHEN** one enabled admin, one disabled admin and two viewers exist
- **THEN** the approval page omits the username field and can authenticate only the enabled admin

#### Scenario: Several admins can approve
- **WHEN** two enabled admins exist and a password is submitted without a username
- **THEN** no code is issued and the page requires the username
- **AND** submitting valid credentials for one enabled admin including any required factor succeeds and identifies that admin in the audit

#### Scenario: Sole administrator changes
- **WHEN** a password-only form is submitted after the sole enabled admin changes or a second admin becomes enabled
- **THEN** the Gateway requires a fresh form and issues no code for the stale submission

#### Scenario: Enrolled admin needs a fresh factor
- **WHEN** the sole admin has TOTP enabled and supplies the correct password alone
- **THEN** no code is issued and the page asks for a factor without requiring a username
- **AND** the password with a fresh TOTP or unused recovery code permits approval and that factor cannot be reused

## ADDED Requirements

### Requirement: Fixed scope for MCP approval
The approval page SHALL identify the app and callback host, disclose read, write and execute on `default` on all current and future registered Engines, and explain execution with the Engine account's privileges. It MUST offer Approve and Deny without device, workspace or permission inputs. Only explicit authenticated approval SHALL install this scope, replacing any previous policy for this app.

#### Scenario: No devices registered
- **WHEN** an enabled admin approves without resource fields while the registry is empty
- **THEN** the Gateway issues a code for the disclosed scope without requiring registration or a workspace report

#### Scenario: App is approved again
- **WHEN** an admin reapproves an app previously limited to reading `engine-a/docs`
- **THEN** the page warns that approval replaces prior access and the new policy covers only `default` across devices
- **AND** prior skill and credential assignments are cleared

#### Scenario: Denial preserves previous policy
- **WHEN** the administrator declines the request without filling any fields
- **THEN** the redirect carries `access_denied`, no code is issued and any prior policy remains unchanged

#### Scenario: Obsolete resource submission
- **WHEN** an approval uses the prior picker form or submits `permission.*` fields
- **THEN** the Gateway rejects the approval without issuing a code or modifying the app's permissions
