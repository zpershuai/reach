# mcp-oauth Specification

## Purpose

Lets remote MCP clients that only support OAuth, such as ChatGPT connectors, use the Gateway's `/mcp` endpoint with owner-approved, revocable tokens.

## Requirements

### Requirement: Gateway is the MCP authorization server
When the console is enabled, the Gateway SHALL publish protected resource metadata (RFC 9728) for `<public origin>/mcp` and authorization server metadata (RFC 8414) with the public origin as issuer. Unauthenticated `/mcp` requests MUST receive 401 with a `WWW-Authenticate` Bearer challenge naming the resource metadata URL. Without the console, OAuth routes MUST be absent and `/mcp` behaves as before.

#### Scenario: Discovery from an MCP 401
- **WHEN** a client calls `/mcp` without credentials on a console-enabled Gateway
- **THEN** it receives 401 with `resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp"`, and that document lists the Gateway origin as authorization server

### Requirement: Dynamic client registration
The Gateway SHALL accept anonymous registration (RFC 7591) of clients using the authorization code grant, with redirect URIs that are HTTPS or loopback HTTP and carry no fragment. Public clients (`none`) and secret-based clients (`client_secret_post`, `client_secret_basic`) MUST be supported; secrets are stored only as hashes.

#### Scenario: Unsafe redirect
- **WHEN** a registration lists `http://example.com/cb`
- **THEN** the Gateway returns 400 `invalid_redirect_uri` and stores nothing

### Requirement: Anonymous traffic preserves pending approvals
Registration MUST be rate limited per client address. Unapproved registrations SHALL expire after 1 hour idle. When 256 registrations are pending, the Gateway MUST refuse new registrations rather than evict live ones. Pending approvals MUST NOT consume server capacity, so anonymous requests cannot invalidate an approval in progress.

#### Scenario: Registration capacity is reached
- **WHEN** 256 unapproved registrations remain live and another client attempts to register
- **THEN** the new registration is refused and the existing registrations remain available for approval

#### Scenario: Authorization traffic during owner approval
- **WHEN** anonymous clients request more authorization pages while the owner has an approval page open
- **THEN** those requests do not invalidate the owner's pending approval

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


### Requirement: Short-lived tokens with rotation and revocation
Authorization codes SHALL be single-use and expire after 5 minutes; a failed exchange consumes the code. Access tokens SHALL expire after 1 hour and refresh tokens after 30 days, both stored only as hashes. Refreshing MUST rotate the refresh token and invalidate the previous access token; replaying a rotated refresh token MUST revoke the whole grant. The console SHALL list approved clients and revoke a client together with all its tokens after recent re-authentication.

#### Scenario: Refresh token replay
- **WHEN** a client presents a refresh token that was already rotated
- **THEN** the Gateway returns `invalid_grant` and every token in that grant stops authenticating `/mcp`

#### Scenario: Owner revokes ChatGPT
- **WHEN** the owner revokes an authorized app in the console
- **THEN** its next `/mcp` request returns 401 and it must be approved again

### Requirement: MCP sessions are bound to their principal
An HTTP MCP session SHALL bind the authenticated Owner, delegated credential or OAuth client principal that initialized it. Requests from another principal using its `Mcp-Session-Id` MUST receive 404 without affecting it. OAuth refresh MUST keep the same principal without expanding its current policy. Existing sessions and shared ownership pools MUST recheck credential validity and policy on each request.

#### Scenario: Another client presents a session id
- **WHEN** OAuth client B sends a POST or DELETE with client A's `Mcp-Session-Id`
- **THEN** B receives 404 and A's session continues

#### Scenario: Token refresh retains policy
- **WHEN** a scoped OAuth client refreshes its token and reuses its existing MCP session
- **THEN** it retains its identity and current restricted policy without receiving Owner authority

#### Scenario: Permission is reduced while a pool is idle
- **WHEN** the owner reduces a client's policy during the shared Engine ownership pool's idle grace
- **THEN** affected ownership drains and a later MCP session cannot reuse the removed authority


### Requirement: OAuth revocation cleans up owned work
Revoking an OAuth client SHALL invalidate its access and refresh tokens, pending codes, policy-bound grants and owned MCP/Engine sessions. Cleanup MUST be bounded and isolated from other principals, and cleanup failure MUST retain ownership for retry without admitting further client work. Refresh-token replay revocation MUST use the same cleanup path.

#### Scenario: App is revoked with a running task
- **WHEN** the owner revokes an app whose task is running
- **THEN** further requests return 401, the task and owned sessions drain, and another app's sessions remain unaffected

#### Scenario: A refresh token is replayed
- **WHEN** a previously rotated refresh token is replayed
- **THEN** all authority in that token family is revoked and its owned work is cleaned up rather than remaining reachable through a cached MCP session

### Requirement: Verified user for URL elicitation
The Gateway SHALL bind new authorization codes and their token families to the console account verified at consent. Refresh MUST preserve that binding. Only a live grant for an enabled administrator on a single-user client can establish the user for desktop elicitation. The binding MUST stay private and MUST NOT expand policy or substitute for a credential assignment or fresh approval.

#### Scenario: Refresh within the initiating grant
- **WHEN** an access token is refreshed for the same active grant
- **THEN** authorized interactions retain the same verified user and principal with the current policy
- **AND** no account identifier is added to public token responses or tool outputs

#### Scenario: Access expires before refresh
- **WHEN** the access token expires while the same account and grant family retain a valid unused refresh token
- **THEN** pending approval keeps its original deadline and the expired token cannot authenticate requests
- **AND** used or expired refresh tokens alone cannot keep an approval alive

#### Scenario: Pre-upgrade grant
- **WHEN** a grant predates verified user binding
- **THEN** existing authorized operations and refresh continue under current policy but the grant remains ineligible for desktop elicitation
- **AND** the Gateway never infers an account from the sole enabled admin, current browser session, app name or client-supplied fields

#### Scenario: Different grant for the same application
- **WHEN** a different grant for the same client attempts to answer an elicitation or obtain the resulting handle
- **THEN** the Gateway refuses without disclosing the original request, even when client ownership of the Engine is shared

#### Scenario: Authority lost
- **WHEN** the initiating grant is revoked, refresh replay invalidates it, or the bound account loses admin eligibility
- **THEN** affected pending interactions and unclaimed grants lose authority and no later response or browser decision can restore them
