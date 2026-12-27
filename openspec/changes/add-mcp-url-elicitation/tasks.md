# Tasks

## 1. Qualify the client interaction

- [x] 1.1 Add an isolated November HTTP probe with a fixed harmless HTTPS destination and a synthetic tool. Verify the exchange with a test client and assert that production tools/list excludes the probe and no credential or Engine is required.
- [ ] 1.2 Document the probe in the English and Chinese MCP guides. Exercise Codex and ChatGPT separately, recording negotiation, URL presentation, consent before opening, browser isolation, accept timing, decline, dismissal and timeout privately. Mark unavailable paths unverified and enable no real approval on an unqualified path.

## 2. Support request-associated HTTP exchanges

- [x] 2.1 Add November negotiation and per-session URL capability parsing in the Gateway HTTP protocol. Extend MCP tests for explicit URL, both modes, missing, empty, malformed and form-only capabilities, older sessions, version mismatch and March batches.
- [x] 2.2 Add a request-scoped POST SSE writer with independent server request and elicitation IDs. Verify prompt flushing, one final response with the caller's ID, no cache or replay, ordinary JSON behavior and independent GET notifications in HTTP integration tests.
- [x] 2.3 Accept authenticated JSON-RPC response POSTs outside serialized tool dispatch. Test empty 202, a full queue with limit one, the bounded extra read, invalid envelopes, oversized bodies, Origin, version, session and principal isolation, duplicate replies and concurrent equal caller IDs.
- [x] 2.4 Bound pending exchanges by the original deadline and writer capacity. Test retirement, shutdown, revocation, disconnect, stalled reader and late response races with no leaked waiters, stale output or double write. Update both MCP guides and check the transport matrix against the tests.

## 3. Bind an eligible grant to its verified user

- [x] 3.1 Add a nullable account reference to the console OAuth token store and propagate the consent actor through code exchange and refresh. Test upgrades, existing unbound grants, preserved application policy, refresh rotation and unchanged public responses.
- [x] 3.2 Carry verified subject and grant family privately through authorization checks. Test different grants of one app, disabled or demoted users, revocation, refresh replay and forged caller attributes. Verify no cross-grant access or disclosure while ordinary shared Engine ownership still works.
- [x] 3.3 Document single-user eligibility and fresh consent in both deployment guides. Verify the migration procedure with a fixture showing that reapproval clears previous assignments and that administrators must review policy before reenrollment.

## 4. Integrate desktop approval delivery

- [x] 4.1 Add validated per-principal legacy, prefer and required policies at the common Gateway boundary. Test legacy defaults, invalid config, strict denial before preparation across HTTP, direct control and bundled stdio, and unaffected non-desktop requests.
- [x] 4.2 Integrate URL elicitation after successful desktop preparation. Check trusted origin, route, locator, subject and assignment. Extend client authorization tests to prove one prompt, no prompt on cold, busy or denied paths and no link fallback after error or identity mismatch.
- [x] 4.3 Add the pending navigation guard and one-time-only review. Test early page arrival, valid consent, fresh browser authentication, wrong actor, stale review, save or reuse rejection, denial, closed page and acknowledged deposit. Verify only the original owner's granted status yields a handle.
- [x] 4.4 Bind decline, dismissal, invalid reply, expiry and interrupted delivery to bounded cancellation. Race cancellation against acceptance and approval in coordinator tests. Verify immediate use blocking, honest uncertain outcomes, no repeat delivery and no replacement request.
- [x] 4.5 Update tool descriptions and strict receipt validation. Assert the elicited result has exactly four allowed fields, legacy results retain their URL, and synthetic locator and reply sentinels never appear in model content, metadata, diagnostics, logs, events or exports.
- [x] 4.6 Update both configuration and MCP guides with the policy matrix, client prerequisites, deadline behavior and rollback. Test the documented settings against a disposable configuration and verify strict rollback disables the assignment before legacy delivery can resume.

## 5. Validate the desktop host contract

- [x] 5.1 Publish a generic integration contract and synthetic host fixture for the separately maintained desktop helper. Verify both receipt shapes, rejection of mixed or expired results, private legacy presentation and no chat link or duplicate job on elicitation.
- [x] 5.2 Exercise the synthetic host with live-watch loss, target change, manual unlock, cancellation, uncertain use and a successful one-time receipt. Assert at most one invocation and independent verification of the original desktop before reporting success.
- [x] 5.3 Run `npm --prefix packages/reach-rpc test` and the relevant console approval tests. Confirm prior link delivery, delayed approval, cancellation, lost acknowledgments, GET notifications and session cleanup remain covered.
- [ ] 5.4 Verify a compatible external host on a qualified client in an isolated authorized test environment before enabling that path. Confirm one consent prompt, browser-only input, decline, timeout, one successful use with no retention and independent desktop confirmation. Keep real reports private and distinguish synthetic results from observed client support.

## 6. Superseded pilot negotiation

- [x] 6.1 Scope the latest handshake revision to required OAuth principals. Test older offers, subsequent headers, missing capability, and unchanged legacy and prefer sessions. Document the connection impact and verify with an isolated client.

## 7. Automatic cross-client approval

- [x] 7.1 Retire per-client modes and keep ordinary protocol negotiation.
- [x] 7.2 Add a standard MCP Apps card and an approver-only console inbox. Keep private links out of all desktop receipts.
- [x] 7.3 Cover capability precedence, missing or malformed declarations, click-only navigation, console review and grant isolation with synthetic clients.
- [ ] 7.4 Confirm rendering and prompts on real clients independently. Record only private observations.
