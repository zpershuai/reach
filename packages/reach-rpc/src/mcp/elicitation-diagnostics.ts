import { currentAttempt, type Attempt } from "./rpc-diagnostics.js";

// These details belong only in operator logs, never Attempt.fields(), audit or MCP results.
export type Rejection = "navigation_unavailable" | "grant_missing" | "approver_mismatch" | "grant_inactive"
  | "lease_expired" | "prepare_failed" | "recipient_mismatch" | "approval_origin_invalid"
  | "request_invalidated" | "navigation_incomplete";
const reasons = new WeakMap<Attempt, Rejection>();

export function noteRejection(reason: Rejection) {
  const attempt = currentAttempt();
  if (attempt) reasons.set(attempt, reason);
}

function clientFamily(name: string) {
  switch (name.trim().toLowerCase()) {
    case "claude": case "claude.ai": case "claude-ai": case "claude-web":
    case "claude-desktop": case "claude desktop": case "claude-code": case "claude code": return "claude";
    case "chatgpt": return "chatgpt";
    case "codex": case "codex-mcp-client": return "codex";
    default: return "other";
  }
}

export function logInitialize(attempt: Attempt, name: string, offered: string, negotiated: string,
  urlDeclared: boolean, urlCapable: boolean) {
  try {
    attempt.sink(JSON.stringify({
      event: "mcp.initialize", diagnosticId: attempt.id, client: clientFamily(name),
      offered, negotiated, urlDeclared, urlCapable,
    }));
  } catch { /* A failed log write must not interrupt initialization. */ }
}

export function logDesktopFailure(attempt: Attempt, params: unknown, session: {
  initializeDiagnosticId: string; urlDeclared: boolean; urlCapable: boolean;
}) {
  const call = params as { name?: unknown; arguments?: { consumerId?: unknown; operation?: unknown } } | undefined;
  if (call?.name !== "credential_request" || call.arguments?.consumerId !== "desktop" ||
      call.arguments?.operation !== "unlock") return;
  let reason: string | undefined = reasons.get(attempt);
  if (reason === "navigation_unavailable") {
    if (!session.urlDeclared) reason = "url_capability_missing";
    else if (!session.urlCapable) reason = "url_protocol_unsupported";
  }
  if (!reason) {
    switch (attempt.evidence?.code) {
      case "PERMISSION_DENIED": reason = "policy_denied"; break;
      case "CREDENTIAL_LIMIT": reason = "credential_limit"; break;
      case "CREDENTIAL_UNAVAILABLE": reason = "route_unavailable"; break;
      default: return;
    }
  }
  try {
    attempt.sink(JSON.stringify({
      event: "mcp.desktop.rejected", diagnosticId: attempt.id,
      initializeDiagnosticId: session.initializeDiagnosticId, reason,
    }));
  } catch { /* Keep the original tool result. */ }
}
