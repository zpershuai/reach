# Design

## Context

See [proposal.md](proposal.md) for motivation. The local Engine records a successful deposit only after validating a granted Vault receipt. Its session events flush together at the end of the runtime step, so journal write times cannot establish acknowledgment latency. An isolated delayed reply permits revocation and clean close. Suppressing both the reply and later traffic also reproduces lease expiry. These observations leave the original point of loss unresolved.

In `packages/reach-rpc/src`, `gateway.ts` caps credential calls at five seconds. The forwarder removes the pending waiter on timeout and ignores a later reply. The credential route collapses failures, then `credential-coordinator.ts` returns unknown and attempts revocation. Before invocation, public status reads the local entry. The device already supports a signed, payload-free status check against a prepared authorization.

## Goals / Non-Goals

**Goals**

Preserve the authority and deadline of a single human decision across a missing acknowledgment. Bound the time a broken socket can hold either peer. Give operators evidence of which steps completed.

**Non-Goals**

No automatic approval, new credential access, cross-session recovery, invocation retry, wider retention, generalized tracing platform or change to the ordinary session RPC timeout policy. Establishing the historical network cause requires separate evidence.

## Decisions

### 1. Probe both ends independently

Use WebSocket Ping and Pong on the authenticated session. HTTP heartbeat runs outside the active session and cannot detect a silent live socket. A Gateway-only probe leaves the Engine waiting for its lease if the disconnect never reaches it. Use a monotonic clock, one outstanding probe per socket, a 15-second cadence from send and a 10-second response budget. These proposed defaults bound ordinary silent failure detection to 25 seconds plus scheduling delay. Provide short test overrides. Ignore unsolicited, duplicate and mismatched responses. Never include authorization information in probe payloads.

In `gateway.ts` start once on initial readiness. A credential reply timeout requests an immediate probe, coalescing with any outstanding probe without extending its deadline. Keep the connecting timeout independent. Start a non-renewable close timer when draining begins, including Agent close, policy shutdown and Engine closure. On probe failure or close timeout, mark the socket unavailable, stop forwarding, clear wanted state, settle pending calls once, preserve timed-out IDs, invalidate session authority and terminate the failed transport. Reuse the disconnected classification with an allowlisted diagnostic reason. Preserve earlier definitive closure reasons. Guard all cleanup, including shared timers and pending maps currently cleared outside the socket identity check. Cancel timers on normal close, retirement and shutdown.

In Rust, handle probe scheduling and matching Pong frames inside the concrete WebSocket transport polled by both the active loop and the worker control loop. Surface failure through the existing disconnect path. Remove Ping-driven application activity updates in both loops. Preserve tool activity and the existing bounded cancellation, process cleanup and backoff path. A successful local send is evidence only of local progress.

### 2. Check device status before settling a timed-out decision

Preserve typed internal outcomes across `gateway-forwarder.ts`, `gateway.ts` and the credential route. Distinguish a local timeout after dispatch from an Engine error with the same deadline code, synchronous rejection, transport loss and invalid results. Track whether a send was attempted without asserting delivery. Preserve duplicate suppression and hard timeout teardown for ordinary RPCs.

| Evidence during the original decision | Action |
| --- | --- |
| Valid matching deposit receipt in time | Recheck authority and commit one grant. |
| Local timer fired after dispatch, route still valid | Keep depositing and send one signed status query with a new RPC ID, original scope and empty payload. |
| Confirmed matching granted status before cutoff | Recheck the entry and commit through the same grant path. |
| Rejection, invalid receipt, expired authority or unresolved check | Withhold the handle, preserve any newer state and attempt bounded revocation where allowed. |

Bound the check by the minimum of two seconds from the initial timeout, remaining session lease, approval use window and applicable RPC deadline for the new call. Pass the cutoff down to the forwarder so its waiter is removed on time. No check runs when this budget is exhausted. The original waiter stays retired. Never race reconciliation against an automatic revoke. Explicit cancellation immediately wins over a pending decision.

Keep this check inside the original decision. Public polling cannot initiate checks or generate handles. Match the original entry and revision, authorization ID, signed scope and challenge, owner, assignment, policy revision and live session before sending and after awaiting. Accept only the strict granted receipt for that ID. The Vault validates the signed request against its prepared record and challenge. The receipt itself contains no scope proof, so never adopt a grant from another session or reconstructed entry. A lost decision HTTP response does not authorize resubmission. Once the coordinator returns unknown it cannot promote that entry. Extending every deadline would leave silent connections undetected. Replaying a deposit would risk a second mutation.

### 3. Separate approval feedback from delivery diagnostics

Keep Origin, CSRF, designated admin and recent-auth checks at both server authorization points. Map the existing uniform rejection to unavailable review in the localized console. Present reauthentication separately, clear input and fetch a new review after success. Reserve uncertain submission feedback for ambiguous decisions. Preserve strict MCP and approval reply schemas.

Generate a fresh diagnostic request ID at the Gateway for each approval attempt, including pre-dispatch failures. Carry it through decision, check and cleanup events independently of WebSocket RPC IDs. Use existing asynchronous `admin.action` records with fixed action names, verified caller where known, stage, elapsed time, outcome and allowlisted reason codes. Keep one final decision record. Preserve existing RPC counters. Distinguish a local deadline, rejected command, invalid receipt, unavailable route, probe failure and confirmed recovery. Clear diagnostic references when work finishes. Use sanitized events for liveness failures on the owning session. Avoid logging raw wire data, exceptions or credential identifiers. New tracing infrastructure would expand the audit surface beyond this fault.

## Risks / Trade-offs

- **Slow or suspended peer** → Measure timers with monotonic time and test slow workers, simultaneous probes and scheduling pauses. Liveness failure cannot prove the remote operation failed.
- **Additional approval latency** → Only an eligible timeout spends up to two more seconds. Enforce the original use deadline at commit. Keep unknown when evidence is incomplete.
- **Older peers** → Standard WebSocket peers already answer Ping. Older Engines can count Ping as idle activity. Upgrade Engines first and retain hard lease limits throughout rollout.
- **Persistent partition** → Cleanup at one peer cannot guarantee immediate remote revocation. Local expiry, session isolation and fresh consent remain mandatory.

## Migration Plan

Run deterministic fault tests, then isolated mixed-version and end-to-end checks with synthetic data. Stage the Engine first, then the Gateway and console after existing sessions drain. Verify fresh session acquisition, absence of false disconnects and the acceptance checklist in tasks.md. Roll back Gateway and console first, then the Engine after draining. No database migration or session restoration is required. Keep operational evidence in ignored storage or outside the repository.
