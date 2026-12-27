# Proposal

## Why

Reach currently puts a private approval URL into the text of `credential_request` and asks the assistant to relay it. Desktop users should be able to open the trusted approval page directly from a supporting MCP client while keeping the link out of model-visible results and retaining explicit approval for each unlock.

## What Changes

- Prove URL presentation, navigation consent and response handling in Codex and ChatGPT with a harmless test page before enabling any desktop integration. Record unsupported clients separately.
- Add MCP 2025-11-25 URL elicitation over Streamable HTTP. Accept the client's navigation decision within the original request budget and let the existing status flow track the longer browser interaction.
- Pilot this with single-user OAuth clients for assigned `desktop/unlock` requests. Verify the initiating account against the designated, recently authenticated console admin. Keep password entry, encryption and approval on the trusted HTTPS page.
- Offer compatibility and strict delivery policies. Preserve existing installations by default. In strict mode, unsupported paths cannot return the desktop link. Never send a form, repeat an interrupted request or switch back to text after attempting elicitation.
- Define the desktop host contract for URL-free receipts, cancellation, one-time use and independent desktop verification. Keep external adapter rollout separate from repository changes.

## Capabilities

### New Capabilities

- `mcp-url-elicitation` covers capability selection, request correlation, user decisions, confidentiality and bounded cleanup for URL navigation.

### Modified Capabilities

- `mcp-streamable-http` adds November negotiation, request-associated POST streams and authenticated client replies while preserving ordinary JSON calls and GET notifications.
- `mcp-oauth` retains an internal verified user binding across an authorization grant and its refreshes for eligible interactions.
- `credential-authorization` permits a URL-free tool receipt, enforces desktop delivery policy and keeps authorization and use separate from navigation.

## Impact

The Gateway MCP protocol, HTTP handler, OAuth store, credential coordinator, tool descriptions, tests and bilingual deployment guidance change. Hosts that opt in must handle the new receipt shape. The separately maintained desktop helper currently requires a URL and needs a compatible release before activation. Existing Engine, Vault and Consumer wire formats, non-desktop operations and standalone connector tools stay unchanged. No production probe tool or 2026 protocol migration is included.
