# Spec Delta

## ADDED Requirements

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
