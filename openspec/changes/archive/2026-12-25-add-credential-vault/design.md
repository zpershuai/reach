# Design

## Context

See [the proposal](proposal.md) for motivation. Today `ClientAuthorization` derives principal, policy revision and Engine ownership. `SessionRpcForwarder` deduplicates transport request IDs. `mcp/invoker.ts` can acquire file and process grants automatically. The Rust dispatcher authorizes those grants on a trusted session. None of these establish a human decision or prevent reuse under a new RPC ID. As [SECURITY.md](../../../SECURITY.md) explains, workspace scripts share the Engine account's privileges.

## Goals / Non-Goals

**Goals**

- Give an approved Consumer exactly one opportunity to use the selected credential. Keep the application password out of Reach's ordinary client, Gateway and Engine data paths.
- Permit independent Consumer updates and incremental deployment with older peers.
- Make denial, uncertain completion and retention failure distinguishable without exposing upstream details.

**Non-Goals**

- No protection against a compromised console serving malicious JavaScript, hostile host administrator, compromised registered Consumer or malicious approved target. These are trusted components.
- No generic secret manager API, unattended reuse, arbitrary browser automation, desktop unlock or changes to the standalone Connector's tool catalog.

## Decisions

### 1. Separate request permission, approval and execution

Add opt-in assignments to the console store alongside client policies. A recently re-authenticated admin pairs a stable principal and visible Engine with a specific Consumer revision, operation, canonical target, verified recipient key fingerprint and designated approver account ID. Pin the fingerprint from independent local enrollment. Use immutable account IDs and invalidate assignments on removal, demotion or key change. Require explicit assignments even for the authenticated Controller and legacy-global clients. Exclude anonymous loopback. The shared Controller represents a single principal.

Use a Gateway coordinator shared by HTTP MCP and bundled stdio through authenticated, narrowly typed Gateway endpoints. HTTP tool names and arguments are below. Follow the existing dotted naming convention in stdio.

| Tool | Input | Returned information |
| --- | --- | --- |
| `credential_request` | deviceId, consumerId, operation, target | authorizationId, state, expiresAt, approvalUrl |
| `credential_status` | deviceId, authorizationId | state, expiry, opaque handle while granted or safe receipt |
| `credential_cancel` | deviceId, authorizationId | cancelled, already claimed, terminal or unknown |
| `credential_invoke` | deviceId, authorizationId, handle | accepted state or safe receipt |

Check policies before waking a device. Use existing busy and connecting responses until a compatible session is ready. Bind the authorization to its owning principal and Engine session. OAuth transport refresh can continue under unchanged ownership and policy. Never adopt an authorization on another Engine session. Recheck ownership, policy, approver eligibility and registration before deposit and invocation. Deny raw credential RPCs in generic REST and in-process forwarding after canonicalization, including for global principals. This avoids extending automatic grants into human consent.

### 2. Use an authenticated private web flow

Return a locator under the configured HTTPS console origin, with a random lookup value in the URL fragment. Clear the fragment after capture. Require authentication even if a host opens the link in a private view. A GET has no effect. Reuse the current console admin, recent authentication, Origin and CSRF checks on decisions. Resolve the request server-side and compare its immutable revision on submit. Reject duplicate decisions. Show verified scope, destination and expiry in English and Chinese. Clearly separate console re-authentication from application secret entry.

Default to one-time use. Offer save only when available, or reuse for an exact private match. Keep secrets in transient form state, exclude third-party scripts, analytics, browser application storage and shared console stores, disable framing and caching, and clear fields on exit. Never ask for a password in chat. The approval link allows hosts without private input APIs to use the same approval path.

### 3. Bind delivery to a protected recipient

Use maintained [HPKE implementations](https://www.rfc-editor.org/rfc/rfc9180.html) for browser-to-Consumer encryption. Freeze one interoperable versioned profile and cross-language test vectors before implementation of either endpoint. Use a deterministic encoding of the version, device, session, principal, policy revision, approver, authorization ID, Consumer ID, revision, key ID, operation, canonical target, mode, retention deadline, local challenge and use expiry as authenticated context. Never accept a client-supplied public key. Only the enrolled Consumer holds the recipient private key.

The trusted Gateway signs purpose-specific commands using an established signature library and a dedicated signing key protected outside workspaces. Pin its verification key on the device during enrollment. Cover the complete context, verb and payload digest, including the restricted record reference on reuse. Validate signatures and context at the Engine and the isolated local service. Use distinct signed deposit and invoke commands. This prevents an Engine-account script from manufacturing consent using access to local IPC. Encryption alone does not provide replay prevention. Keep the claim gate below independent of RPC deduplication, following [OWASP transaction authorization guidance](https://cheatsheetseries.owasp.org/cheatsheets/Transaction_Authorization_Cheat_Sheet.html).

### 4. Keep device state authoritative

Use a dedicated credential access class in the existing serial Tool registry. Verify structured authority before handlers run, and preserve the existing permission kinds. Advertise the five private methods together only when enabled and supported. Use strict bounded Serde and Zod payloads within current message limits. Keep the Gateway's internal entry point separate from public RPC inputs.

| Method | Device behavior |
| --- | --- |
| `credential.prepare` | Verify scope and registration. Return the connection epoch for a signed empty probe. Require a second signature covering that epoch before reserving a session-bound challenge and returning recipient metadata and private reuse availability. |
| `credential.deposit` | Validate the signed decision against the live challenge and deposit either ciphertext or a scoped saved-record reference. |
| `credential.invoke` | Validate current authority, schedule one bounded Consumer attempt and return promptly. |
| `credential.status` | Return only the correlated state and allowlisted outcome. |
| `credential.revoke` | Invalidate a pending request or unused grant and return the actual claim state. |

The Engine enforces routing, scope, session expiry and revocation. Its vault backend runs as an isolated local service with a single authoritative claim ledger. Keep transient grants in memory. Require a live preparation challenge for every deposit and discard challenges on terminal transition or restart. Bind commands to a fresh service epoch so old commands cannot recreate records. Generate independent random 256-bit authorization IDs and invocation handles. The latter confer no authority alone. Keep bounded owner-scoped state at the Gateway. Reject excess work before reserving a challenge.

Start with a five-minute approval deadline and a maximum 60-second grant, capped by remaining request and session lifetime. Convert absolute deadlines to local monotonic budgets, check at every transition and sweep without traffic. Human waiting occupies no RPC worker. Never extend deadlines on polling.

| Prior state | Event | Result |
| --- | --- | --- |
| Requested | Valid decision and acknowledged deposit | Granted |
| Requested or granted | Denial where pending, cancellation, revocation or expiry before claim | Terminal, release transient data |
| Granted | Verified Consumer claims under the same lock as invalidation | Claimed, remove grant before delivery |
| Claimed | Success, failure or lost receipt | Consumed with safe outcome or unknown, never reissued |

On cancellation, stop new forwards immediately. Send invalidation to the device and reconcile outstanding invocations by status. A prior claim may already have caused an external effect. Never promise rollback or report successful cancellation without evidence. Keep an unknown outcome if contact is lost. Close session-bound grants on disconnect, rotation and policy loss. On restart discard active authorizations, never replay or restore grants. Preserve only short-lived redacted receipts where available. No exactly-once guarantee for external login.

### 5. Separate local identities and persistent storage

Use Linux as the first reference environment. Run the vault service and each Consumer under protected identities separate from the Engine and workspace processes. Require privileged local configuration outside writable workspaces, pinned executable identity and revision, authenticated local sockets with OS peer checks and proof of the enrolled key. Refuse unsupported isolation, writable dependencies or mismatches. Expose only a versioned local claim and receipt interface to adapters. A process name or script path alone is insufficient.

For explicit save, have the Consumer store the credential after claim under its protected account using [Secret Service](https://specifications.freedesktop.org/secret-service/latest/ch03.html). Use opaque lookup attributes, scope-bound metadata and an expiry. Verify backend protection and separation from the Engine's session bus. A locked or unavailable store fails closed. Report save outcome separately from login and withhold login on requested save failure. Keep one active record per approver and exact scope for the first release. Reuse references that record's unique generation only after a new approval. A protected local management action lets the owner revoke a saved item without an active MCP request. Invalidate references before asynchronous deletion and retain deletion markers across restart. Disable reuse on unsupported platforms. A plaintext file fallback would defeat this boundary.

### 6. Test the Consumer boundary before integrating the browser

First ship a synthetic adapter for controlled tests that compares an ephemeral fixture internally and emits a fixed receipt. Then implement a Chrome extension with a separately installed [Native Messaging host](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging) restricted to its extension ID. Use a dedicated protected browser profile, isolated from workspace scripts, with password saving and remote debugging disabled. Keep the host and extension inside the trusted Consumer boundary.

Support one explicitly configured HTTPS login form. Resolve the exact normalized origin, path and action from trusted configuration. Bind to the active top-level document and revalidate at fill time. Reject redirects to unapproved targets, frames, navigation, changed form action and ambiguous fields. Only report success on the configured authenticated result. Never relay browser data or a session to the Agent. Use a controlled test origin such as `https://login.example.test` and synthetic credentials.

### 7. Restrict output before serialization

Use fixed event names within existing RPC and admin events, independent correlation IDs, stage, duration and enumerated outcomes. Map errors at every boundary before formatting. Reject extra fields on receipts. Exclude URLs, handles, credential selectors, form data, envelopes, cookies and raw exceptions from diagnostics, audit, SSE and exports. Never pass credentials through `process.run`, environment, workspace storage or ordinary log streams.

## Risks / Trade-offs

- Compromised trusted UI or recipient → Document trust explicitly, pin recipient changes independently and keep the feature off by default.
- Same-account access on existing installations → Require verified isolation and fail closed even when this leaves a device unsupported.
- Network failure during claim or revocation → Bound live authority by expiry, reconcile status when possible and require a fresh decision for another attempt.
- Browser form changes → Limit the adapter to a tested form and fail safely when its identity changes.

## Migration Plan

1. Add empty assignments and explicit enablement with no inherited consent. Deploy compatible Gateway and Engine versions in either order. Leave existing service identities and workspaces untouched.
2. Provision the isolated service and synthetic Consumer separately. Verify refusal paths, claim races and secret exclusion before enabling retention and the browser adapter.
3. To roll back, disable new requests, invalidate live grants, revoke and confirm deletion of saved items locally, then disable the adapter and feature. Preserve unrelated configuration and audit history. Do not assume downgrading a binary deletes OS-backed items.
