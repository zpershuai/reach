# Tasks

## 1. Diagnostic contract and compatibility

- [x] 1.1 Define bounded TypeScript diagnostics, typed failure causes, public and private projections and method-specific recovery in the Reach RPC package. Add table tests for every execution state, pre-send versus post-send deadlines, unknown codes, forged fields and unsafe retry suggestions.
- [x] 1.2 Add optional envelope nonce handling and hop derivation in Rust and TypeScript. Use shared fixtures with fixed expected references to verify valid, missing, malformed and oversized hints, preserved deadlines, unchanged strict parameters and ignored caller metadata.
- [x] 1.3 Document the envelope, header names, MCP example and evidence matrix in `docs/reference/protocol.md`. Compare the example with the contract fixture and verify that compatibility and confidentiality rules cover absent hints and legacy peers.

## 2. Gateway request lifecycle

- [x] 2.1 Introduce per-attempt context and a bounded service diagnostic sink in Gateway ingress, authorized Engine APIs and session controls. Test auth coalescing, ownership refusal, unavailable session, stalled close, disabled console and a throwing logger in diagnostic and Gateway tests.
- [x] 2.2 Carry typed dispositions through `client-authorization.ts`, grant checks and `gateway-forwarder.ts`. Move admission and byte checks before start. Assert exactly one terminal event and zero sends for validation, denied grants, expiry, duplicates, capacity and oversize failures.
- [x] 2.3 Bind each pending waiter to its socket, hop and deadline. Test synchronous and asynchronous send errors, a malformed frame, caller timeout, hard timeout with sibling requests, disconnect, Engine error, late reply and socket replacement. Assert preserved tombstones, frame limits and one settlement per waiter.
- [x] 2.4 Emit validated controller headers and client-reference mappings without changing payloads. Verify with HTTP tests for success, refusal, ambiguous failure and a lost response. Update the protocol guide with a redacted lookup example and check it against captured fixture output.

## 3. Engine evidence

- [x] 3.1 Propagate hop references through Rust runtime queueing, authorization, dispatch, worker completion and response serialization. Test queued expiry, refusal, local success followed by oversize response or failed send, and absence of raw peer identifiers.
- [x] 3.2 Preserve safe local Vault and Consumer dispositions at the Engine adapter boundary. Add synthetic tests distinguishing unavailable local transport, invalid receipts and unconfirmed use without exposing private payloads or changing the credential contract.
- [x] 3.3 Report bounded diagnostics during active work. Run `cargo test --locked -p reach-rpc --lib` with stalled workers, blocked output, lifecycle overflow, cancellation and cleanup tests. Verify deadlines and the 1,024-event lifecycle bound remain intact.
- [x] 3.4 Update both Engine troubleshooting guides with a Gateway-to-Engine lookup and missing-evidence case. Verify every documented step and code against the Rust fixture logs.

## 4. Credential observation and delivery

- [x] 4.1 Retain typed prepare, deposit, confirmation, invoke, status and revoke causes in the coordinator. Extend `credential-flow.test.ts` with pending, consumed success, failure and unknown, failed status and malformed receipt cases. Assert separate observation, execution and legacy summary values.
- [x] 4.2 Link checked approval steps and later owner calls through a private operation reference in the coordinator and Vault audit. Test inaccessible reviews, reauthentication, revoked authority, session replacement and lost acknowledgments. Verify no identifier leak, one eligible confirmation at most and no replay.
- [x] 4.3 Preserve strict MCP credential payloads with separate diagnostics. Exercise both transports in credential contract tests and document safe status interpretation in both MCP guides, including the case where no authorization ID was received.

## 5. MCP presentation and timeout ownership

- [x] 5.1 Integrate the shared projection into the invoker, in-process client, stdio server, remote server and protocol error handling. Test ordinary reads, skills, file mutations, process launch and stop, grants, session controls and credential failures for consistent codes, references, recovery and unchanged successful results.
- [x] 5.2 Update the stdio Gateway client to retain validated controller metadata and link local failures through the client reference. Test missing and malformed headers, legacy cleanup decisions, connection loss after submission and protocol-only stdout.
- [x] 5.3 Track HTTP admission, body reads, queueing, dispatch and response expiry under request and batch references. Add controlled-time tests for early auth errors, expired queued work, partially executed batches, repeated IDs, shared OAuth ownership and late completions. Assert no second reply, leaked context or dispatch after expiry.
- [x] 5.4 Document text and metadata examples and safe recovery in both MCP guides. Verify examples against adapter test results for an uncertain write, same-session launch lookup, unconfirmed session close and a valid uncertain status.

## 6. Activity storage and operator workflow

- [x] 6.1 Extend event allowlists, audit projection and the transactional console migration with nullable diagnostic fields and indexes. Test upgrade from a populated prior schema, old rows, fresh installation, duplicate suppression, audit backpressure and failed persistence with unchanged RPC results.
- [x] 6.2 Add exact diagnostic, parent and operation reference filters to authenticated activity queries and exports. Test authorization, cursor pagination, non-OK filters, retention and identical evidence across SSE, stored rows, CSV and JSONL.
- [x] 6.3 Expose reference lookup and separate observation and execution values in `Activity.tsx` and console types with English and Chinese messages. Run `npm test --prefix packages/gateway-console` for a private trace, a missing field and a consumed unknown outcome.
- [x] 6.4 Update both operations and troubleshooting guides with single-failure lookup, disabled storage and rollback procedures. Verify lookup from one caller reference and rehearse rollback using a disposable database and its matching backup.

## 7. End-to-end acceptance

- [x] 7.1 Run `npm test --prefix packages/reach-rpc` and the isolated relay fixture with synthetic data. For each MCP transport compare a pre-send timeout, a committed write with a dropped reply, an Engine deadline and a lost credential acknowledgment. Starting only from the caller reference, verify the last confirmed stage, recovery, actual send count and absence of blind retries.
- [x] 7.2 Exercise old and updated Gateway, stdio and Engine combinations on isolated infrastructure. Verify unchanged 64 KiB HTTP and 1 MiB WebSocket limits, conservative fallback without remote evidence, deadline and duplicate behavior and unaffected unrelated sessions.
- [x] 7.3 Inject synthetic secrets and untrusted errors across MCP, Gateway, Engine and credential paths. Check public errors, headers, diagnostic metadata, service logs, live events, storage and exports for leakage and forged records. Repeat with unavailable audit storage. Keep any verification reports in ignored storage or outside the repository.
