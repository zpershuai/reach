# credential-consumers Specification

## Purpose

Allow independently installed local adapters to perform approved authentication operations without exposing a general secret interface to scripts or Skills.

## Requirements

### Requirement: Independent Consumer enrollment
A privileged local operator SHALL explicitly register each Consumer's verified identity, recipient key, revision, operations and allowed targets separately from authorizing any use. Registration, replacement and removal MUST be unavailable to ordinary client tools. A compatible adapter SHALL be installable without changing the Engine binary.

#### Scenario: Synthetic Consumer installed
- **WHEN** an operator enrolls a test adapter using the supported local interface
- **THEN** the same Engine build supports its declared operation and refuses undeclared operations and targets

#### Scenario: Replacement
- **WHEN** the registered identity, key, revision or target policy changes
- **THEN** earlier handles and saved bindings cannot be used by the replacement, and renewed enrollment and approval are required

### Requirement: Isolated local delivery
The device SHALL verify the recipient at claim time and keep keys, storage and the recipient channel inaccessible to ordinary workspace scripts. Unsupported isolation MUST disable delivery. Secrets MUST stay out of command arguments, environment variables, process logs, workspaces, plaintext databases and tool responses. A Consumer SHALL return only a bounded outcome and receipt.

#### Scenario: Script copies the Consumer name
- **WHEN** a workspace process presents the registered name and a valid handle without the registered identity
- **THEN** it cannot claim a record, read the store or impersonate the Consumer

#### Scenario: Synthetic end-to-end use
- **WHEN** a registered synthetic Consumer receives one approved test credential
- **THEN** it verifies the expected input privately, reports one success and exposes no input or unrestricted reference to Reach

### Requirement: Target-bound browser login
A separately installed browser Consumer SHALL support one documented login flow through a supported browser API. It MUST verify the approved HTTPS origin, document, frame and form destination immediately before filling. It MUST reject ambiguous or changed targets and MUST NOT return cookies, page contents or browser control to the requester.

#### Scenario: Supported login
- **WHEN** the registered browser adapter receives an approved use for its supported test page
- **THEN** it performs one login on that page and reports success only after confirming the expected outcome

#### Scenario: Browser navigates
- **WHEN** the tab changes document, a different origin receives focus, a frame is substituted or the form destination changes before use
- **THEN** the adapter releases no input to the changed page and reports a safe failure without retrying
