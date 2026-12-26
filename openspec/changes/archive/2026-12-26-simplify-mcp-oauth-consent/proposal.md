# Proposal

## Why

Connecting an MCP agent currently requires selecting each Engine, workspace and operation, even when the same three permissions are wanted on every device. Offline devices can require manual entry, and adding a device later requires another policy edit.

## What Changes

- **BREAKING** Replace the OAuth approval page's resource picker with one explicit approval covering read, write and execute on the exact workspace `default` on every current and future registered Engine. Show the app, callback host, scope and execution risk before approval. Remove the old permission fields from the form contract.
- Ask only for the password when exactly one enabled administrator exists without TOTP. Require a username when several admins are enabled. Keep the enrolled account's fresh TOTP or recovery code requirement.
- Apply the new scope on approval or explicit reapproval, even with no devices online. Preserve existing policies on upgrade and token refresh. Let admins replace the scope with individual permissions or revoke access in Clients.
- Keep Engine restrictions, per-operation grants and session ownership intact. Grant no other workspaces, skills, credentials or administrative access through this rule.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `mcp-oauth` defines the simplified approval and administrator identification flow.
- `client-access-policy` permits a scoped OAuth rule covering current and future Engines while preserving explicit policies.
- `gateway-console` displays the effective rule and explains how manual edits replace it.
- `console-localization` covers the new approval summary, conditional fields and errors in English and Simplified Chinese.

## Impact

Changes affect the TypeScript Gateway OAuth routes, account lookup, persisted client policy, permission checks, Clients and Skills views, tests and bilingual deployment guides. The console API needs to distinguish this scope from an empty list of permissions. Existing OAuth clients can use the same authorization code and refresh flows. No Engine configuration, RPC protocol, stdio setup or running installation changes are required.
