# Proposal

## Why

[Issue #17](https://github.com/zpershuai/reach/issues/17) asks how a Skill can initiate a login without seeing the password. Reach currently grants file and process access automatically within client policy, and neither mechanism captures a person's consent to one specific login.

## What Changes

- Add opt-in MCP tools to request, check, cancel and invoke one scoped operation. The client gets a private approval link, an opaque reference and a redacted outcome. Only a trusted, authenticated UI accepts the credential.
- Bind approval to the requesting identity, device, registered Consumer, operation and exact target. Permit a single atomic claim before expiry, including when multiple invocations race.
- Default to one-time delivery. Let the approver explicitly save a credential in a protected device store, revoke it and approve each later use separately.
- Authorize local Consumer registration independently of requests. Test an isolated synthetic Consumer first, then deliver a browser login integration through a supported browser interface. Keep application logic independently installable.
- Preserve existing installations with the feature disabled. Exclude arbitrary secret retrieval, automatic approval, general-purpose script injection and desktop unlock.

## Capabilities

### New Capabilities

- `credential-authorization` covers MCP requests, private approval, invocation, cancellation and redacted receipts.
- `credential-vault` covers device-side deposit, single-use claims, retention and invalidation.
- `credential-consumers` covers trusted registration, local identity checks and browser login.

### Modified Capabilities

- `client-access-policy` adds explicit permission to request specific credential operations, with ownership checks and revocation across ingress paths.
- `reach-rpc-contract` adds negotiated, Gateway-internal credential methods and shared validation for Rust and TypeScript.

## Impact

The Gateway and bundled MCP transports in `packages/reach-rpc`, the web console in `packages/gateway-console` and Engine in `crates/reach-rpc` gain optional functionality. Add shared fixtures, protected policy metadata, reviewed envelope libraries, an OS storage adapter and separately packaged local Consumers. Existing filesystem, process, OAuth and skill grants retain their semantics. Document trust assumptions, supported environments, setup, verification and rollback with synthetic examples.
