# Reach end-to-end error reporting and observability gap

Related: #19 (live Credential Vault acceptance report).

## Observed problem

During live testing, a synthetic credential approval returned `unknown`, ordinary file RPC previously returned `DEADLINE_EXCEEDED`, and session closure remained pending for several minutes. Later, ordinary file reads and Vault requests succeeded, while the approval flow could not complete.

The available MCP results, UI messages and audit records did not immediately establish whether the failure was authentication, session establishment, RPC transport, Gateway-to-Engine delivery, the local Vault/consumer, or an acknowledgment failure. We had to perform separate comparison tests, repeatedly observe session states, and correlate events manually. Even then, the actual cause of the earlier deposit outcome remained unresolved.

This reveals a system-wide observability gap, not proof of a particular implementation defect. Ordinary RPCs do report some errors, but the overall failure path is not consistently diagnosable from the caller's observed error and the corresponding logs. Some credential-related exceptions are also exposed as a generic unavailable result.

## Expected behavior

When an operation fails or times out, the MCP caller should immediately receive a meaningful, actionable failure message, and the relevant logs across the participating components should make the failure traceable to its stage and outcome.

A timeout must be distinguishable from an operation that has not yet started, a rejected operation, and one whose execution result is uncertain. A successful status-query transport must not imply success of the underlying operation. Sensitive data must never be exposed in diagnostics, and uncertain mutations must not be blindly retried.

The goal is to diagnose failures from the first failed request and its correlated evidence, without requiring unrelated file-read comparison tests just to determine which part of the system failed. Review the existing error and logging system end to end, rather than fixing only the specific Vault case that revealed this gap.

No implementation change is proposed in this report.
