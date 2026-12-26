# Spec Delta

## MODIFIED Requirements

### Requirement: Metadata-only audit content
Audit records SHALL contain only time, request and Engine IDs, ingress label and type, authenticated principal ID, event type, method and class, workspace and path for `fs.*`, workspace, script, process and launch IDs for `process.*`, outcome, code, stage, latency, response bytes and the optional diagnostic fields defined below.

Records MUST NOT contain file contents, `content`, `oldString` or `newString`, search patterns, process arguments, process output, tokens or grant ids.

#### Scenario: Write is audited without its body
- **WHEN** a client successfully writes `notes/a.md`
- **THEN** the stored record contains method `fs.write`, workspace and path, and no part of the written content

#### Scenario: Process launch audit
- **WHEN** a client calls `process.run` with arguments
- **THEN** the record contains the script, launch id and resulting process id, and does not contain the arguments

#### Scenario: Diagnostic data crosses audit sinks
- **WHEN** a caller encounters a timeout after forwarding
- **THEN** the same safe reference and execution evidence appear in live events, stored activity and exports without credential identifiers, raw nonces or exception text
- **AND** optional diagnostic fields are limited to diagnostic and parent IDs, private operation and hop references, diagnostic stage, observation, execution and recovery action

## ADDED Requirements

### Requirement: One terminal record per RPC attempt
Each admitted logical RPC SHALL produce exactly one terminal event under normal reporting, including early validation and deadline exits. Operation evidence MUST accompany the existing summary outcome. Failed or unknown observed operations MUST appear in non-OK filters even when the observation succeeded. Existing auth aggregation and asynchronous audit failure handling MUST remain intact.

#### Scenario: Forwarding fails before send
- **WHEN** a validated RPC exhausts its budget before handoff
- **THEN** one terminal record identifies the deadline, stage and lack of delivery without a start event

#### Scenario: Multiple credential steps
- **WHEN** an approval includes a deposit, confirmation and revocation
- **THEN** each approval step remains separately traceable without inflating tool counts, and late callbacks cannot duplicate terminal records

### Requirement: Authenticated activity correlation
Signed-in console users SHALL be able to look up exact diagnostic, parent and private operation references and inspect safe stages, observations, execution and next actions. Activity pages, CSV and JSONL MUST apply identical reference filters, access controls, ordering and retention. Older activity MUST remain readable without inferred evidence.

#### Scenario: Find evidence starting with one failure
- **WHEN** an operator supplies the diagnostic reference from a failed tool and follows a related batch or credential reference
- **THEN** matching records are discoverable without unrelated RPCs and the same filters work across pages and exports
- **AND** possession of a reference alone grants no access

#### Scenario: Upgrade and degraded storage
- **WHEN** old rows lack diagnostic fields or newer audit writes fail
- **THEN** old rows show missing evidence as unavailable and storage failure preserves RPC behavior and the existing health warning
- **AND** bounded service diagnostics still provide local correlation when the console is disabled or unavailable
