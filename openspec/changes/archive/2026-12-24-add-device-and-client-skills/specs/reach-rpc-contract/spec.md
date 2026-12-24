# Spec Delta

## ADDED Requirements

### Requirement: Read-only skill methods
Rust and TypeScript SHALL share strict camelCase request and result contracts for `skill.list`, `skill.get` and `skill.read_file` on the existing session envelope. Enabled Engines MUST advertise them in `session.ready.methods`. Missing methods MUST preserve existing filesystem and process compatibility. Calls MUST respect session ownership, deadlines, deduplication and the serialized response limit.

#### Scenario: Progressive discovery
- **WHEN** a caller sends `skill.list` with an empty parameter object
- **THEN** the result contains a bounded `skills` array ordered by source and name, each entry containing only source, name, description and revision

#### Scenario: Load instructions and then one reference
- **WHEN** a caller sends `skill.get` with source, name and revision for an available skill
- **THEN** the result contains those fields, UTF-8 manifest content in `content` and a sorted array of relative `references`
- **AND** `skill.read_file` with the same key and a listed `path` returns those key fields, path and content only for that reference

#### Scenario: Cross-language invalid inputs
- **WHEN** shared fixtures include a missing revision, an unknown source, an unexpected parameter, an explicit null or an invalid reference path
- **THEN** both implementations reject them as `INVALID_PARAMS` and round-trip valid Unicode examples identically

#### Scenario: Legacy peer
- **WHEN** a ready Engine omits the skill methods
- **THEN** no skill RPC is sent, authorized callers receive `SKILLS_UNAVAILABLE` on an attempted skill operation and supported operations continue working

### Requirement: Safe revision errors
An available skill whose version no longer matches an authorized request SHALL return `REVISION_CONFLICT`. A missing skill or reference SHALL return `SKILL_NOT_FOUND`. Responses MUST omit local filesystem details and unrequested content.

#### Scenario: Missing reference
- **WHEN** a syntactically valid reference is absent from the active manifest's published reference list
- **THEN** the request fails with `SKILL_NOT_FOUND` without reading arbitrary files
