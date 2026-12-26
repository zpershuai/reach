# Tasks

## 1. Engine session liveness

- [x] 1.1 Add per-connection probe timing and Pong matching to the Rust WebSocket transport. Use controlled time and a loopback peer to verify the 15-second cadence, 10-second response budget, send failure and mismatched or duplicate Pong handling.
- [x] 1.2 Integrate disconnect handling in both runtime loops and remove probe-driven idle resets. Run `cargo test --locked -p reach-rpc --lib` with idle, busy worker, hard deadline, cleanup, backoff and non-resumption cases.
- [x] 1.3 Document independent liveness and application activity in `docs/reference/protocol.md`. Check the timing description against tests for simultaneous probes and ordinary peer Ping handling.

## 2. Gateway transport and cleanup

- [x] 2.1 Add one probe schedule per ready socket and a coalesced immediate probe on credential timeout. In Gateway tests verify readiness refresh, matching and stale Pong, ordinary traffic, idle limits and lease expiry.
- [x] 2.2 Bound closing and centralize socket-owned cleanup in Gateway session state and forwarding. Test a silent peer, a Pong-only peer ignoring close, explicit retirement, shutdown and late callbacks against a replacement session and another Engine. Assert no orphan timers or waiters and require a new Agent open.
- [x] 2.3 Retain dispatch and timeout provenance internally. Add tests distinguishing pre-send refusal, local timeout, remote deadline error, invalid reply and disconnect. Verify existing ordinary RPC teardown, concurrency bounds and duplicate rejection across reconnect.
- [x] 2.4 Document detection and close limits in the protocol and both troubleshooting guides. Check the procedure distinguishes disconnect from confirmed remote cleanup and describes mixed-version behavior.

## 3. Credential decision and review

- [x] 3.1 Pass a bounded status deadline through the authorized credential route and issue a single signed, payload-free query after an eligible deposit timeout. Extend `credential-flow.test.ts` to assert one deposit, a fresh wire ID, no early handle, no invocation and at most two additional seconds within the original use and lease windows.
- [x] 3.2 Validate the receipt and original authority before committing a grant. Test a lost acknowledgment with successful confirmation, invalid or missing confirmation, explicit rejection, late responses, concurrent polls, cancellation, policy rotation, expiry and reconnect. Assert no revival after unknown and no competing automatic revoke during confirmation.
- [x] 3.3 Verify both HTTP and bundled stdio MCP preserve their strict result shapes. Test one handle for the original owner, exactly one successful claim under concurrent invocation, replay refusal and no grant from a Pong or another session.
- [x] 3.4 Update the approval page and English and Chinese messages. Run `npm test --prefix packages/gateway-console` and server auth tests covering reauthentication at lookup and decision, cleared input, fresh review, indistinguishable unavailable reviews and lost submission responses without resubmission.
- [x] 3.5 Update the credential protocol and both MCP guides. Check that examples keep the same session, require explicit approval and explain the difference between an internal status check and retrying an uncertain operation.

## 4. Diagnostic evidence

- [x] 4.1 Carry a Gateway-generated diagnostic ID through approval, deposit, status check and revocation. Add allowlisted codes and timings to existing events. Verify persisted activity distinguishes an unsent request, rejection, local timeout, recovery and transport loss without duplicate final decisions or inflated RPC counts.
- [x] 4.2 Extend redaction and audit failure tests across logs, live events, stored rows, CSV and JSONL. Run `npm test --prefix packages/reach-rpc` and verify no synthetic secret, raw exception, target, capability or credential identifier appears and audit failure cannot alter an outcome.
- [x] 4.3 Add a sanitized diagnostic example to both troubleshooting guides. Verify the example identifies the last confirmed stage and does not infer remote failure from a missing reply.

## 5. End-to-end acceptance

- [x] 5.1 Extend the isolated Linux fixture and its usage notes with deterministic reply delay, lost deposit reply, one-way and two-way traffic loss, missing close and restored connectivity. Run `bash scripts/test-credential-linux.sh` with synthetic inputs. Assert confirmed recovery on a responsive path, bounded disconnect on a stalled path, clean reopening and no replay or leaked values.
- [x] 5.2 Exercise previous and updated peer combinations on isolated infrastructure. Verify standard control-frame compatibility, application idle limits with updated peers, and successful ordinary file RPCs before and after a fresh open.
- [ ] 5.3 On an authorized live-like setup, schedule ten independent one-minute slots without overlapping sessions. Wait through pending, wanted and connecting within the readiness deadline. For each slot verify a control read, fresh request, normal human approval, confirmed grant, one invocation, consumed success with no retention and clean close. Require ten complete passes for acceptance. Record missed slots, pre-submission blocks, incomplete attempts and phase timings separately in ignored storage or outside the repository.
