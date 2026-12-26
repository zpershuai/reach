# Spec Delta

## ADDED Requirements

### Requirement: Correlated credential delivery evidence
The Gateway SHALL record the stage, elapsed time, outcome and allowlisted reason for approval checks, deposit attempts, confirmation and revocation using existing audit fields. Related stages SHALL share a Gateway-generated diagnostic request identifier independent of any credential or capability. Transport failure MUST be distinguishable from an unconfirmed business outcome.

#### Scenario: Timeout followed by successful confirmation
- **WHEN** a deposit exceeds its reply deadline and a status check confirms the grant
- **THEN** the audit shows both the original timeout and the successful check under the same diagnostic identifier with separate durations
- **AND** no duplicate invocation or approval is counted

#### Scenario: Rejection or stalled route
- **WHEN** approval requires reauthentication, review is unavailable, forwarding fails, the Engine rejects the operation, the receipt fails validation or the session loses liveness
- **THEN** the operator can distinguish these causes and determine whether forwarding was attempted, without inferring remote execution from a timeout

#### Scenario: Confidentiality across sinks
- **WHEN** a synthetic test injects secret markers into credentials, untrusted errors, URLs and remote replies
- **THEN** logs, live events, persisted audit and exports omit those markers, approval locators, raw authorization identifiers, handles, saved references, target URLs, ciphertext and tokens
- **AND** audit failures do not alter approval or RPC outcomes
