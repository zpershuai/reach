# Spec Delta

## MODIFIED Requirements

### Requirement: Activity query
Signed-in sessions SHALL be able to query audit records newest first through a cursor-paginated API. The query MUST accept filters for time range, Engine id, client label, method class (read, write, exec, control, skill) and outcome. It MUST also accept an optional flag that excludes `auth.failed` records; when the flag is absent, `auth.failed` records MUST be included as before.

#### Scenario: Filter by device and failures
- **WHEN** the console requests records for Engine `nas-01` with outcome not `ok`
- **THEN** only that Engine's error and denied records are returned, newest first, with a cursor when more exist

#### Scenario: Exclude authentication failures
- **WHEN** the console requests a page of 50 records with the exclude-authentication-failures flag and the newest 80 stored records are `auth.failed`
- **THEN** the page contains the newest 50 records that are not `auth.failed`, with a cursor when more exist

#### Scenario: Flag absent
- **WHEN** the console requests records without the exclude-authentication-failures flag
- **THEN** `auth.failed` records are returned alongside other records

#### Scenario: Filter skill activity
- **WHEN** an operator selects the skill class
- **THEN** matching skill RPC outcomes appear in the activity list and filtered CSV and JSONL exports with the same pagination filter semantics as other classes

## ADDED Requirements

### Requirement: Skill activity confidentiality
The Gateway SHALL classify canonical skill calls as `skill`, record policy denials and successful or failed calls through existing RPC events, and record privileged catalogue, device target and assignment changes as `admin.action`. Events, exports and diagnostics MUST omit manifests, descriptions, reference paths and contents, package bytes, absolute roots and credentials.

#### Scenario: Denied read and successful report
- **WHEN** one client is denied a wrapped skill read and another successfully retrieves a reference
- **THEN** the denial records the policy stage with no forwarded call and the successful call records the canonical method and outcome
- **AND** neither event exposes requested paths or skill contents

#### Scenario: Managed update
- **WHEN** an administrator publishes a release and changes a device target
- **THEN** attributed management actions are recorded without the uploaded data
