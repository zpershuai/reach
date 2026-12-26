# Design

## Context

See [the proposal](proposal.md) for the motivation. Three boundaries currently lose evidence.

- In `gateway-forwarder.ts`, expiry before `rpc.started` and expiry while awaiting a reply can both produce `DEADLINE_EXCEEDED`. The session timeout instead closes the socket and returns HTTP 503. The generic catch maps several unrelated refusals to `SESSION_CLOSED`.
- `mcp/invoker.ts` reduces most replies to a code. HTTP adds explanations by matching text, stdio uses HTTP status and message comparisons to decide cleanup, and several catch blocks surface exception text. The HTTP budget wraps queued work and can expire while that work continues.
- `credential-coordinator.ts` loses prepare and use failures in broad catches. Its summary marks a consumed receipt with unknown outcome as OK. `VaultAudit` already groups approval steps. Rust `RuntimeEvent::diagnostic` deliberately omits peer-controlled IDs. Exposing the wire request ID directly would defeat that protection.

## Goals / Non-Goals

**Goals**

Give a caller one safe recovery decision from the first failure. Let an operator follow the same attempt across components and identify the last confirmed boundary even with console storage disabled. Keep unknown effects explicit when only one side has evidence.

**Non-goals**

No inference of the historical incident's cause, durable exactly-once guarantee, remote log collection, change to credential authority, new retry loop or change to the existing deposit confirmation rules. External connectors and opaque third-party Consumers keep their existing interfaces. Diagnosis stops at the last boundary Reach observes.

## Decisions

### 1. Track evidence per attempt

Create a typed attempt context at ingress. Pass it explicitly through MCP dispatch, authorized Engine APIs, grant acquisition, the forwarder and pending waiter. A socket, shared OAuth client or mutable selected device cannot identify an individual call. Keep a separate snapshot for each subrequest. Use monotonic elapsed times and the existing absolute deadlines. Never reset a timer for diagnostics.

Produce a closed diagnostic record with `diagnosticId`, `code`, `stage`, `execution` and `nextAction`. A code describes the observed error. Execution describes the requested operation for this attempt. Stage names describe the observation point. Use `auth`, `validation`, `policy`, `queue`, `session`, `dispatch`, `reply`, `engine`, `credential` and `response`. Keep existing audit pipeline stages such as `route` intact in their own field. More detailed Engine and Vault steps stay private.

| Evidence | Stage | Execution | Recovery |
| --- | --- | --- | --- |
| Body or queue deadline, expired before send | queue or dispatch | not_sent | Check readiness or budget |
| Authentication, invalid arguments, grant denied, duplicate or capacity refusal | auth, validation, policy or dispatch | rejected | Fix the cause. A duplicate says nothing about the first attempt |
| Session unavailable before handoff | session | not_sent | Check ownership and readiness |
| Socket send attempted, response timeout, invalid reply or disconnect | reply | unknown | Reconcile by method |
| Valid Engine refusal before execution | engine | rejected | Fix the rejected input or authority |
| Confirmed operation failure or success | engine or credential | failed or succeeded | Follow the operation result |
| Valid status reporting work still underway | credential or engine | pending | Observe the same operation |

Set an attempted flag immediately before handing data to the transport. Validation, serialization and size failures before that point are provably local. A send exception after entering the transport, a Pong, or a generic Engine deadline cannot prove that a mutation did not execute. Only validated semantics that guarantee rejection or a definitive result may narrow uncertainty. Preserve a known failure code even when effects are unknown. A policy check after dispatch must never downgrade an attempted mutation to unsent. Replace string comparisons with typed dispositions at their source. Keep exact legacy mappings only at old HTTP boundaries.

### 2. Separate caller references from wire identity

Use a fresh random 128-bit lowercase hex `diagnosticId` per Gateway attempt. An HTTP batch gets a parent reference and distinct child references. Allocate an independent private `operationRef` on creation of an authorization. Associate it with subsequent events only after ownership or review checks. Keep the existing approval audit request ID per decision. Never derive these values from tokens, authorization IDs, launch IDs or wire IDs.

For each forwarded envelope generate a fresh random 16-byte `diagnosticNonce` encoded as 32 lowercase hex characters. Gateway and Engine compute `hopRef` as the first 32 lowercase hex digits of SHA-256 of ASCII `reach-hop-v1/` followed by that hex text. This permits a join even when a reply is lost, without logging any peer string verbatim. Ignore supplied controller fields, replace with Gateway values, and omit the optional nonce if it alone would exceed the frame limit. Ignore malformed hints. Never use them for authorization, deduplication, signature inputs or reply matching. An Engine reply extension alone would lose the link on the most important failure path.

Write a bounded Gateway diagnostic line linking attempt and hop before handoff, plus the terminal disposition. For multi-hop credential work include the private operation reference and allowlisted step. The same reference on related audit rows lets operators start with a status result, find the approval and follow individual sends in service logs. Example for a lost write reply, with abbreviated references for illustration only.

| Source | Evidence |
| --- | --- |
| MCP | D, DEADLINE_EXCEEDED, reply, unknown, reread |
| Gateway | D → H, dispatch attempted, reply timer expired |
| Engine if available | H, execution succeeded, reply send failed |

Engine evidence explains what happened locally. It never retroactively changes the caller result. Without matching evidence the last known fact is an attempted send.

### 3. Preserve the envelope at every caller boundary

For both MCP adapters add `result._meta["reach/diagnostic"]` on tool failures and uncertain or failed operation receipts. Render ordinary errors from the same record with the existing leading code, plain-language explanation, recovery instruction and reference. Keep `isError` semantics. Preserve strict credential JSON and existing credential error text exactly, with diagnostics beside the content. For valid status reads the JSON state and receipt remain authoritative. Preserve JSON-RPC error codes and use `error.data` for diagnostic metadata where a protocol error is already returned. Do not put diagnostics on stdout outside MCP messages.

Return `X-Reach-Diagnostic-Id` on relevant Gateway HTTP responses, including early rejections. For controller routes carry the small allowlisted code, stage and execution in separate response headers on failure or uncertainty. Keep payloads and statuses compatible. Hosted HTTP passes the same record in process. For stdio, validate the headers and derive recovery locally. Give each outgoing controller request a fresh random nonce in `X-Reach-Client-Nonce`. Use the same digest rule with prefix `reach-client-v1/` to link stdio and Gateway service logs via `clientRef` on missing responses. Keep this untrusted hint separate from Gateway IDs. A missing reply exposes a local diagnostic ID linked to that hint on stderr. Older peers without metadata use a conservative local fallback. No remote evidence is promised for unreachable peers.

Use `X-Reach-Diagnostic-Code`, `X-Reach-Diagnostic-Stage` and `X-Reach-Diagnostic-Execution` for those controller headers. Ignore malformed or conflicting hints and fall back to the safest known disposition. Use the same five-field object in JSON-RPC `error.data` and tool metadata. A synthetic write with a missing reply illustrates the tool result.

```json
{
  "isError": true,
  "content": [{
    "type": "text",
    "text": "DEADLINE_EXCEEDED: No reply arrived after dispatch. The write may have completed. Re-read and check the revision before writing again. Reference 0123456789abcdef0123456789abcdef"
  }],
  "_meta": {
    "reach/diagnostic": {
      "diagnosticId": "0123456789abcdef0123456789abcdef",
      "code": "DEADLINE_EXCEEDED",
      "stage": "reply",
      "execution": "unknown",
      "nextAction": "reread"
    }
  }
}
```

Bind an HTTP reference before auth and body parsing. Reuse it for a single call. Log a bounded transport summary for early exits, preserving authentication event coalescing and indistinguishable private denials. Keep current 401, 403, 404, 408, 409, 429 and 503 behavior where applicable. Use independent child contexts per batch item, even for repeated JSON-RPC IDs. On outer timeout snapshot completed, active and undispatched work. Mark remaining work expired and prevent later dispatch. Report uncertainty for a partially dispatched batch with no safe whole-batch retry. A late completion can record its own disposition under the original child, never send a second response or count the HTTP timeout as another RPC.

Keep ordinary connecting responses and their retryAfterMs unchanged. For open, renew or close failures, distinguish local ownership refusal from a control message already sent. A close deadline reports unconfirmed cleanup with `check_session`. A released local socket alone cannot establish remote cleanup. Record the last safe session transition under the attempt in Gateway diagnostics.

### 4. Derive safe recovery from method and evidence

Use a shared table for HTTP and stdio after canonicalizing tool wrappers. Allow only fixed actions such as `check_session`, `reauthenticate`, `correct_request`, `retry_read`, `reread`, `process_status`, `credential_status` and `inspect`. Unknown methods default to inspection. Re-read a possibly modified file and check its revision before any new write. Preserve the existing same-session launchId guidance for launches, including identical parameters only after confirmed absence. Check status before repeating a stop. When the original session or authorization is lost, require inspection and never silently create a replacement for reconciliation. Check an existing credential authorization without resubmitting the request, approval or use. If no identifier was received, direct the operator to the reference. Keep identifiers needed for existing authorized workflows out of new diagnostic fields.

### 5. Record local evidence and preserve operation semantics

In Rust carry the hop through the queued frame, dispatch, worker and send path. Emit bounded local events for receipt, queue expiry, authorization, execution and reply write, with allowlisted method, reason and elapsed time. Record the actual serialization or send failure even after tool success. Preserve local credential adapter rejection, unavailable Vault, invalid receipt and unknown Consumer outcome where observed. Do not infer a Consumer decision from a transport error. Keep existing lifecycle bounds and drain behavior. Use a bounded nonblocking diagnostic path during active sessions so a stuck worker cannot defer all evidence until teardown.

On the Gateway retain typed failures inside credential orchestration before reducing to public codes. Keep the observation result (`ok`, `error`, `denied`) separate from the observed execution. A valid consumed/unknown status has observation `ok`, execution `unknown`, and legacy audit summary `error` with an allowlisted uncertainty code. Confirmed failure also maps to summary error. A pending state remains pending. A failed query provides no new evidence about prior use. Preserve the existing signed, at-most-once status confirmation for eligible deposit timeouts. Never use a diagnostic field to change state or issue a handle.

### 6. Make evidence searchable without expanding payload visibility

Extend `events.ts`, `audit.ts`, `store.ts` and `activity.ts` with nullable diagnostic ID, parent ID, operation reference, hop reference, diagnostic stage, observation, execution and recovery fields. Use existing code, latency and outcome columns. Retain the current metadata-only restrictions and existing request IDs in their authorized audit context. Keep additional per-hop detail in bounded service logs. Use one terminal event per logical RPC, including local validation and pre-send deadline exits. Keep approval steps as admin actions. Centralize finalization across authorization and forwarding to avoid duplicate denials. Retain existing auth aggregation and audit backpressure.

Add exact reference filters with indexes for diagnostic, parent and operation references to authenticated activity queries and exports. Show references, observation, execution and recovery in console activity with English and Chinese labels. Older rows have no evidence and must display as unavailable. Apply allowlists before every sink, including JSON-RPC exceptions and service log fallback when console storage is off. Never pass arbitrary upstream strings to MCP. The alternative of a single free-text message prevents safe filtering and makes redaction fragile.

## Risks / Trade-offs

- [Optional metadata may be stripped] → Keep ordinary error text useful, credential state explicit and private evidence accessible through the authenticated operator path.
- [Missing logs or older peers] → Record the last local boundary. Absence of a line never establishes non-execution.
- [Concurrent deadlines and late callbacks] → Snapshot evidence on the owning waiter, settle once and retain existing timeout tombstones. Test shared sessions and replacement sockets.
- [More records and sensitive joins] → Use fixed-size random references, authorized exact-match filters, existing retention, bounded queues and drop accounting. Diagnostic failure cannot affect work.

## Migration Plan

1. Add shared fixtures and optional metadata readers. Test old and new peers in both directions. No protocol version bump or mandatory negotiation is needed.
2. Before a Gateway upgrade, take a consistent private database backup. Apply the transactional nullable-column and index migration through the existing console store. Verify old rows, queries, exports and disabled-console operation.
3. Upgrade Gateway, stdio and Engine independently. Verify a synthetic pre-send timeout, lost reply, private status and audit outage before wider rollout.
4. Roll back Engine or stdio independently. For Gateway rollback use a version supporting the migrated schema or restore its matching pre-upgrade backup while stopped. Older Gateways reject newer database versions. Preserve the newer database privately and account for changes since backup before restoring.
