# engine-skills Specification

## Purpose

Defines how each Engine discovers and serves device-specific instructions and references while preserving local control over their sources.

## Requirements

### Requirement: Independent sources on each Engine
An Engine SHALL accept separate opt-in local and managed roots. Both default to disabled. It MUST identify a skill by Engine, source (`local` or `managed`) and name, keep the local root read-only to Reach, and reject overlapping roots or overlaps with exposed workspaces at startup and on workspace reload.

#### Scenario: Same name from two sources
- **WHEN** engine-a has local and managed copies of `report` and engine-b has only a local copy
- **THEN** all three identities are distinct and removing the managed copy leaves both local copies unchanged

#### Scenario: Existing installation
- **WHEN** neither source is enabled
- **THEN** the Engine scans no agent directories, polls no skill endpoint and advertises no skill methods

#### Scenario: New workspace would expose skills
- **WHEN** a workspace reload includes a parent of an active skill root
- **THEN** the reload is rejected and the previous workspace configuration remains active

### Requirement: Bounded skill discovery
Each valid skill SHALL contain UTF-8 `SKILL.md` with a nonempty name matching its directory and a nonempty description in front matter. Only that file and bounded UTF-8 files under `references/` SHALL be published. The Engine MUST refresh local inventory without restart, omit missing or invalid skills, and preserve unrelated valid entries.

#### Scenario: Local change during service
- **WHEN** a local operator adds a valid skill, removes a second and breaks a third manifest
- **THEN** the next successful scan exposes the new entry, omits the other two and keeps unrelated skills usable
- **AND** reporting describes metadata only and never uploads local bodies or absolute paths

#### Scenario: Ancillary files
- **WHEN** a local package contains scripts, assets and an undeclared configuration file
- **THEN** none appear in the published file list or can be read or executed via skill tools

### Requirement: Revision-consistent contained reads
The Engine SHALL serve only regular files within the requested active skill and revision. It MUST reject traversal, absolute paths, links, special files and excess size before returning content. A revision MUST cover the manifest and all published references. No read or discovery operation may run code.

#### Scenario: Reference changed after discovery
- **WHEN** only a reference changes and a client requests the preceding revision
- **THEN** the Engine returns `REVISION_CONFLICT` without substituting the newer bytes

#### Scenario: Link substituted during read
- **WHEN** a path component is replaced with a link to a sibling skill or workspace
- **THEN** the request returns no bytes from the replacement and reveals no host path
