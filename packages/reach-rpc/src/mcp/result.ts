import { actions, diagnosticCode, type Attempt } from "./rpc-diagnostics.js";

export function toolText(value: unknown): Record<string, unknown> {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

export function toolError(message: string): Record<string, unknown> {
  return { content: [{ type: "text", text: message }], isError: true };
}

const EXPLANATIONS: Record<string, string> = {
  FILE_NOT_FOUND: "The path does not exist in this workspace.",
  REVISION_CONFLICT: "The file changed. Read it again and use the new revision as ifMatch.",
  SESSION_EXPIRED: "The original Engine session timed out. Stop waiting and do not replay the request.",
  SESSION_CLOSED: "The Engine session closed. Connect again before continuing.",
  DEADLINE_EXCEEDED: "The operation exceeded its time budget.",
  PERMISSION_DENIED: "The workspace or path is not authorized for this operation.",
  INVALID_PARAMS:
    "Check the tool arguments and workspace-relative path. process_status requires exactly one of processId or launchId.",
  PROCESS_EXECUTION_DISABLED: "The Engine operator must enable execution for this workspace.",
  PROCESS_NOT_FOUND:
    "No task belongs to this session with that identity. After an uncertain launch, retry only with the same launchId and identical parameters.",
  LAUNCH_ID_CONFLICT:
    "This launchId already belongs to different parameters. Use its original parameters or a new launchId for a new task.",
  RUNTIME_UNAVAILABLE:
    "The fixed Engine Node runtime could not start. Inspect status by launchId; this failed identity remains reserved until the session ends.",
  PROCESS_LIMIT_EXCEEDED: "The Engine task or retained-record limit was reached.",
  PROCESS_UNSUPPORTED: "This Engine does not support managed Node processes.",
  PROCESS_CLEANUP_FAILED: "Process cleanup is incomplete; session ownership is retained.",
};

function classify(a: Attempt, code: string) {
  if (code === "PERMISSION_DENIED" || code === "SKILL_NOT_FOUND" || code === "CREDENTIAL_NOT_FOUND")
    return a.record(code, "policy", a.attempted ? "unknown" : "rejected");
  if (code === "ENGINE_BUSY" || code === "SESSION_REPLACED") return a.record(code, "session", "rejected");
  if (code === "INVALID_PARAMS") return a.record(code, "validation", "rejected");
  return a.record(code, a.localStage, a.attempted ? "unknown" : a.localStage === "session" ? "not_sent" : "rejected");
}

// Only locally authored explanations cross this boundary. Never append a
// peer's exception, even if its first word is a recognized code.
export function projectToolResult(a: Attempt, result: Record<string, unknown>, params: unknown) {
  if (!result.isError) return result;
  const raw = String((result.content as { text: string }[])[0]?.text ?? "");
  const prefix = raw.match(/^([A-Z][A-Z_0-9]+)(?=[:; ]|$)/)?.[1];
  const code = diagnosticCode(prefix) ?? (a.localStage === "session" ? "SESSION_UNAVAILABLE" : "INVALID_PARAMS");
  const d = a.evidence && a.evidence.execution !== "succeeded" ? a.evidence : classify(a, code);
  const credential = a.method.startsWith("credential.");
  let message = [
    "INVALID_PARAMS",
    "PERMISSION_DENIED",
    "CREDENTIAL_UNAVAILABLE",
    "CREDENTIAL_NOT_FOUND",
    "CREDENTIAL_LIMIT",
    "SESSION_EXPIRED",
  ].includes(code)
    ? code
    : "CREDENTIAL_UNAVAILABLE";
  if (!credential) {
    const explanation = raw.startsWith("INVALID_PARAMS: Unknown device:")
      ? "Unknown device."
      : raw === "update in progress"
        ? "Gateway update in progress."
        : a.method.startsWith("skill.") && d.code === "REVISION_CONFLICT"
          ? "List skills again on this device."
          : (EXPLANATIONS[d.code] ??
            (d.execution === "unknown"
              ? "The operation may have completed."
              : "The operation could not be completed."));
    const guidance =
      d.nextAction === "process_status" && a.method === "process.run" ? launchAdvice(params) : actions[d.nextAction];
    message = `${d.code}: ${explanation} Stage ${d.stage}, execution ${d.execution}. ${guidance} Reference ${d.diagnosticId}`;
  }
  a.log("response");
  return { ...toolError(message), _meta: { "reach/diagnostic": d } };
}

function launchAdvice(params: unknown) {
  const launch = (params as { arguments?: { launchId?: unknown } })?.arguments?.launchId;
  const label =
    typeof launch === "string" && /^[a-zA-Z0-9_.:-]{1,128}$/.test(launch)
      ? "launchId=" + launch
      : "the original launchId";
  return `Query process.status with ${label} on the same session. If PROCESS_NOT_FOUND, retry only with the same launchId and identical parameters. Never replay automatically.`;
}
