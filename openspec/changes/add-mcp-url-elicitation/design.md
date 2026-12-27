# Design

## Context

The current Gateway negotiates March and June 2025. In `mcp/http.ts`, POST accepts messages with a method, serializes a session's work and collects replies for JSON. GET carries tool-list changes. The response budget defaults to 25 seconds. The credentials coordinator creates a distinct random locator after checking the assigned target and registered recipient. Both MCP servers pass the reply through `mcp/credential.ts`, whose strict request schema requires a URL. The desktop helper distributed separately also rejects a missing URL.

OAuth verification currently resolves an application identity. Engine ownership can span MCP sessions for that application. A credential assignment separately identifies a console approver. Neither fact identifies the human behind a particular grant.

## Goals / Non-Goals

**Goals**

Keep navigation transient and local to the initiating MCP exchange. Keep the original authorization observable across the browser step under existing ownership rules plus a verified grant binding. Preserve limits on work, credentials and retries.

**Non-Goals**

No automatic browser control, password form, new login mechanism, persistent pending interaction, general desktop automation, native stdio elicitation or change to cryptography. The first release excludes shared accounts and delegated third-party approval from URL delivery. The Gateway cannot prescribe a card layout.

## Decisions

### 1. Verify the client before rollout

Use an isolated test server with a synthetic tool and an inert HTTPS page. It must exercise the same initialization, POST SSE request, reply POST and final result as the intended deployment. Test Codex and ChatGPT independently through their intended connection paths. Capture negotiated version, capability booleans, decision, timing and whether the client presents a reviewable destination before navigation. Verify no prefetch, model-visible URL or page inspection. Test a user who opens the page but delays completion. A client that waits for browser completion before returning navigation consent is unsuitable for this flow.

Implement the [2025-11-25 request model](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation) first. It fits Reach's existing session ownership and separates opening the page from waiting for approval. The [2026-07-28 model](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation) requires a different multi-round-trip contract and safe resumption of the original request. Do not advertise it. Avoid an error that prompts the host to retry the original creation call. A capability flag alone cannot qualify a client.

### 2. Choose delivery before creating an authorization

Use operator-controlled Gateway configuration keyed by stable authenticated principal, with explicit enrollment for dedicated single-user OAuth clients. Validate the configuration on startup and reject malformed entries. Enforce the decision at the shared credential boundary, including direct `/session/credential` requests. Only the in-process HTTP MCP path can supply a trusted elicitation channel. Reject user-supplied channel, URL, identity or policy fields.

| Desktop policy | Eligible November HTTP with URL support | Unsupported transport or capability |
| --- | --- | --- |
| legacy (default) | Existing private link | Existing private link |
| prefer | Elicitation | Existing private link |
| required | Elicitation | Safe failure before preparation |

The required principal supports only the latest handshake revision, 2025-11-25, for its entire HTTP MCP session. An older offer receives that revision and the client must switch or disconnect. A June offer with a URL capability alone cannot enable prompts on a June session. Other principals still negotiate their requested supported version.

For URL delivery, fail closed on missing or inconsistent identity even in prefer mode. Require an assigned target and valid single-user binding before preparation. Use the existing safe credential failure vocabulary and give capability guidance in tool descriptions. Changing tools/list descriptions alone cannot enforce the policy. A host that must exclude links from model context needs required mode. Prefer permits a client to omit the capability.

### 3. Verify the account throughout the interaction

Carry the authenticated admin ID from OAuth consent through the in-memory code and a nullable internal user reference on issued token rows in the console store. Copy the reference on refresh. Bind a live interaction and resulting authorization to the grant family, account, verified principal, assignment revision, Engine session and exact target. Match the family and account on subsequent access, even if the OAuth application shares an Engine pool. Bind the navigation response additionally to its initial MCP session. Keep subject and family out of public outputs and signed Engine payloads.

Compare the subject with the designated approver before preparation and with the fresh console actor on review and decision. Recheck grant validity, account eligibility, assignment and lease before releasing any handle or invoking. Reject missing bindings and revoke outstanding authority on invalidation. A shared application identity or a self-reported user would allow unrelated people to complete one another's requests. Restrict enrollment to dedicated clients where the operator can establish single-user use.

### 4. Deliver the server request on the originating POST

Follow the [Streamable HTTP transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports). Store the negotiated capability on the transport session. Give each tool call a request-scoped writer and deadline. Keep ordinary responses as JSON. Once a validated prompt is ready, switch its POST to a non-cacheable event stream, flush the prompt immediately and write the final JSON-RPC response on that stream. Do not reuse the shared reply array or broadcast via GET. GET may be absent or independently reconnecting.

```text
Host                     Gateway                         Console
 |-- tools/call A --------->|                               |
 |<-- POST SSE request B ---|                               |
 |-- POST response B ------>|                               |
 |<-- empty 202 ------------|                               |
 |<-- SSE result A, end ----|                               |
 |                          |<-- separate human review -----|
 |-- credential_status ---->|                               |
```

Keep one outstanding server request per serialized session. Register a fresh JSON-RPC ID and independent elicitationId before sending. Use the authenticated session and request ID for matching. Consume one result or error exactly once. Check content type, Origin, protocol, principal, grant and the 64 KiB body bound before classification. A single response without a method can settle the waiter outside the normal dispatch queue. While waiting, reserve one bounded body read beyond ordinary capacity when full. Refuse ordinary work on that slot. Never let the reply trigger new tool dispatch. Reject unmatched replies uniformly without reflecting data.

Limit pending time to the earlier of the original response deadline and authorization expiry. Bound SSE buffering to 1 MiB, check authority while waiting and terminate promptly on retirement, revocation or cancellation. Before headers, retain ordinary HTTP error handling. After headers, send at most one safe final error if writable and close. No second HTTP write, prompt replay or extension of the lease.

### 5. Keep approval separate from navigation

Keep the coordinator's internal URL-bearing result behind a trusted boundary. Validate the exact configured HTTPS origin, canonical `/console/#vault/` route and 64 lowercase hexadecimal locator, with no userinfo, extra query or redirect target. Send it only in `elicitation/create.params.url`. Use a fixed message describing a one-time unlock. The console displays the authoritative target. Never log the raw exchange.

Track a pending navigation flag on the original in-memory entry. Until accepted, block decisions, handle release and invocation. If the browser arrives first, allow a fresh review after acceptance without resubmitting any input. Only an on-time valid accept clears the flag. Allow omitted content and an empty JSON object for client compatibility. Reject all actual input, arrays, scalars and null. Return an allowlisted snapshot with authorizationId, requested state, expiresAt and approvalDelivery. The snapshot describes creation. Status remains authoritative for subsequent decisions. Do not create another authorization on reply.

On refusal, dismissal, protocol failure, pending disconnect or expiry, settle the waiter once, block use immediately and run bounded cleanup against that entry even if the response writer is gone. Preserve existing cancellation and unknown-outcome semantics. A disconnection alone cannot prove the remote operation was undone. After acceptance, closing the page leaves the request pending. Preserve fresh authentication, Origin, CSRF, revision checks and the existing encrypted, one-time deposit. Reject save and reuse for this path. Use status polling instead of depending on optional completion notifications.

### 6. Upgrade the desktop host contract independently

Document a discriminated receipt for the external `reach-desktop` integration. Validate origin at the trusted Gateway before sending the URL. The legacy helper continues to validate its own link. The elicited branch validates the delivery marker, request reference, deadline and local binding without asking for a link. Keep the original job in memory. No chat invitation is generated for that branch.

Retain one active job per target, continuous observation, cancellation priority, same-target preflight before one invocation and independent confirmation of a successful, unretained result. Use a synthetic host fixture in this repository. An external helper that still requires a URL must remain on legacy delivery until separately updated and verified.

## Risks / Trade-offs

- Client claims support but cannot complete the interaction → keep that client disabled and record the observed limitation privately.
- Slow navigation or proxy buffering defeats the response budget → verify time to first event through the actual proxy and measure prompt response separately from human approval. Never hold the call for password entry.
- A caller shares an OAuth grant → exclude shared hosts from enrollment. A grant subject alone cannot prove who is at a shared terminal.
- Loss of the final response after acceptance → do not retry creation or use. Reconcile only with a known original reference, otherwise let the request expire.
- Legacy fallback exposes a link to the model → use required mode for the desktop pilot after client qualification.

## Migration Plan

1. Run the harmless probe first. Keep unsupported or unverified paths disabled. Keep actual reports outside version control.
2. Apply an additive nullable binding migration. Preserve old tokens and policies without backfilling identities. Run transport and credential regressions with legacy defaults.
3. Use fresh OAuth consent for the pilot. Existing reapproval replaces policy and clears assignments, so review and restore only intended permissions and assignments before testing. Validate the external host against the synthetic contract.
4. Enable required mode for a qualified pilot principal and verify acceptance, denial, cancellation, timeout and single-use success in isolation.
5. To roll back, stop new pilot requests, revoke or expire pending work and verify cleanup. Disable the pilot assignment before reverting if text delivery is prohibited. Leave the additive column in place. Restore legacy delivery only where explicitly permitted.
