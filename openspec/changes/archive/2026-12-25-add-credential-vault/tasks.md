# Tasks

## 1. Contracts and trust boundaries

- [x] 1.1 Document protected roles, enrollment, command signing, key rotation and revocation boundaries in SECURITY.md and the protocol reference. Check that every key has a named owner and no existing grant can authorize use.
- [x] 1.2 Select maintained HPKE and signing libraries, pin versions and define the exact encoding and bounds. Verify browser-to-Consumer decryption and Gateway-to-device verification against shared synthetic vectors, including modified scope and key IDs.
- [x] 1.3 Add strict Rust and TypeScript DTOs and fixtures for all five internal methods, modes, state transitions and receipts. Run both parsers on valid examples and null, extra-field, oversized and mismatched variants.
- [x] 1.4 Gate method negotiation behind explicit enablement. Verify partial method sets, disabled devices and mixed-version peers preserve existing sessions and fail credential requests safely.

## 2. Local service and Engine

- [x] 2.1 Define the versioned local interface and privileged enrollment configuration. Document a synthetic Linux setup and verify distinct OS identities, executable pins, peer authentication and refusal of writable or substituted registrations.
- [x] 2.2 Implement the isolated vault service, challenge lifecycle, bounded state and atomic claim. Test simultaneous claims, duplicate deposits, expired challenges, changed target, new session, restart and cancellation races with a controlled clock.
- [x] 2.3 Wire credential access into the Rust dispatcher, invocation context and registry with verified signed commands. Extend authorizer tests to reject file and process grants, invalid signatures and unbound sessions before side effects.
- [x] 2.4 Implement bounded asynchronous invocation, status and cleanup on expiry, policy invalidation and session drain. Verify a stalled Consumer cannot block control traffic, and a lost receipt or crash cannot restore a grant.
- [x] 2.5 Package the synthetic Consumer separately and exercise local deposit, claim and receipt. Verify the same Engine binary accepts the approved adapter and denies a workspace process with the same name and handle.

## 3. Gateway ownership and MCP

- [x] 3.1 Add default-off configuration and an additive store migration for explicit assignments and approver IDs. Extend console store and client-access tests for restart, upgrade, legacy-global, Controller and anonymous identities.
- [x] 3.2 Add admin assignment endpoints and localized console controls. Test recent authentication, current role, Origin, CSRF, key fingerprint, device visibility and invalidation on demotion or replacement.
- [x] 3.3 Implement the bounded Gateway coordinator, signed private forwarding and policy rechecks. Extend client-authorization and gateway tests for direct and wrapped bypass attempts, foreign IDs, queued revocation, rotation and session ownership.
- [x] 3.4 Expose four strict tools through HTTP MCP and bundled stdio, with filtered discovery and invalidation. Verify equivalent flow, cold connection, busy device, absent HTTPS console, rejected secret arguments and no automatic replay in both transports.
- [x] 3.5 Emit safe RPC and admin events and validate receipts before formatting. Inject synthetic sensitive values into malformed responses and errors and assert exclusion from MCP, service logs, SSE, audit storage and exports.
- [x] 3.6 Document the four tools, private URL handoff and recovery in the paired MCP guides. Verify sample calls disclose only the expected fields and distinguish unknown outcome from confirmed cancellation.

## 4. Private approval and one-time delivery

- [x] 4.1 Add authenticated approval lookup and decision endpoints with a single-use revision check. Test link preview, wrong approver, stale authentication, forged scope, duplicate decision, denial, cancellation and expiry.
- [x] 4.2 Build the English and Chinese approval view with verified scope, one-time default, separate re-authentication and transient encrypted input. Test no secret in network payloads, shared state, URLs or storage and verify fields clear on exit.
- [x] 4.3 Connect approval to deposit and handle issuance. Run the complete synthetic MCP flow and verify no usable handle before acknowledgment, one claim across concurrent invocations and bounded recovery after a dropped reply.
- [x] 4.4 Document the private approval procedure and trust assumptions. Rehearse a denial and a successful one-time operation on a disposable installation without any retained record.

## 5. Explicit retention

- [x] 5.1 Add the Linux Secret Service adapter, protected record generations and matching private lookup. Test locked, unavailable and failed storage, isolation from the Engine account and absence of plaintext fallback using an isolated test keyring.
- [x] 5.2 Add opt-in save and per-use reuse to the approval flow. Verify restart preserves a saved credential without preserving grants, another approver or target gets no match and save failure prevents login.
- [x] 5.3 Implement protected local revocation, expiry and persistent cleanup retries. Document removal and verify revoked generations stay unusable through failed deletion, restart and replacement.

## 6. Browser Consumer

- [x] 6.1 After the synthetic flow passes, package a Chrome extension and Native Messaging host independently. Verify the exact extension allowlist, isolated profile, protected keys and enrollment without an Engine rebuild.
- [x] 6.2 Implement one configured HTTPS form login and safe receipt. Test one-time and saved login against a controlled fixture, then test changed origin, navigation, focus, frame, action, ambiguous form and unsuccessful authentication.
- [x] 6.3 Document browser setup, supported form constraints and uninstall. Rehearse with synthetic input and verify no password, cookie or page content is returned or persisted by Reach outside the protected store.

## 7. Integrated acceptance

- [x] 7.1 Exercise both MCP transports across Gateway and Engine with the synthetic and browser Consumers. Verify all four acceptance criteria from issue #17, including replay refusal, audit redaction and credential deletion.
- [x] 7.2 Rehearse opt-in upgrade and rollback on disposable fixtures. Confirm disabled installations preserve their existing capabilities and no downgraded component can use an earlier grant.
- [x] 7.3 Run `npm run verify` and the isolated Linux browser and keyring integration suite. Confirm strict OpenSpec validation, contract checks, console, Gateway, Engine and standalone Connector regressions pass.
