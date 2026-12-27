import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
const codes = new Set([
  "CREDENTIAL_LIMIT",
  "CREDENTIAL_NOT_FOUND",
  "CREDENTIAL_UNAVAILABLE",
  "CURSOR_LIMIT_EXCEEDED",
  "DEADLINE_EXCEEDED",
  "DIRECTORY_TOO_DEEP",
  "DIRECTORY_TOO_LARGE",
  "DUPLICATE_REQUEST_ID",
  "ENGINE_BUSY",
  "ENGINE_CONNECTING",
  "FILE_EXISTS",
  "FILE_NOT_FOUND",
  "FILE_TOO_LARGE",
  "GITIGNORE_TOO_LARGE",
  "INTERNAL_ERROR",
  "INVALID_CURSOR",
  "INVALID_PARAMS",
  "INVALID_REPLY",
  "INVALID_UTF8",
  "LAUNCH_ID_CONFLICT",
  "METHOD_NOT_FOUND",
  "OLD_STRING_NOT_FOUND",
  "OLD_STRING_NOT_UNIQUE",
  "OPERATION_FAILED",
  "OPERATION_UNKNOWN",
  "PERMISSION_DENIED",
  "PROCESS_CLEANUP_FAILED",
  "PROCESS_EXECUTION_DISABLED",
  "PROCESS_LIMIT_EXCEEDED",
  "PROCESS_NOT_FOUND",
  "PROCESS_UNSUPPORTED",
  "REAUTH_REQUIRED",
  "REQUEST_TOO_LARGE",
  "RESPONSE_TOO_LARGE",
  "REVISION_CONFLICT",
  "RUNTIME_UNAVAILABLE",
  "SESSION_CLOSED",
  "SESSION_CLOSE_TIMEOUT",
  "SESSION_EXPIRED",
  "SESSION_NOT_READY",
  "SESSION_PING_FAILED",
  "SESSION_PONG_TIMEOUT",
  "SESSION_REPLACED",
  "SESSION_UNAVAILABLE",
  "SKILLS_UNAVAILABLE",
  "SKILL_NOT_FOUND",
  "TOOL_NOT_FOUND",
  "TOO_MANY_REQUESTS",
  "TRANSPORT_LOST",
  "UNAUTHORIZED",
  "UPSTREAM_ERROR",
  "VAULT_ACK_TIMEOUT",
  "VAULT_AUTHORITY_LOST",
  "VAULT_CONFIRMED",
  "VAULT_DEVICE_REJECTED",
  "VAULT_INVALID_RECEIPT",
  "VAULT_NOT_SENT",
  "VAULT_REVIEW_UNAVAILABLE",
  "VAULT_TRANSPORT_LOST",
  "VAULT_UNCONFIRMED",
  "WORKSPACES_UNAVAILABLE",
  "WORKSPACE_ACCESS_DENIED",
]);

export function diagnosticCode(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return typeof value === "string" && codes.has(value) ? value : "UPSTREAM_ERROR";
}

export const stages = [
  "auth",
  "validation",
  "policy",
  "queue",
  "session",
  "dispatch",
  "reply",
  "engine",
  "credential",
  "response",
] as const;
export const executions = ["not_sent", "rejected", "pending", "succeeded", "failed", "unknown"] as const;
export type Stage = (typeof stages)[number];
export type Execution = (typeof executions)[number];
export type Observation = "ok" | "error" | "denied";
export const actions = {
  inspect: "Inspect the diagnostic reference before continuing.",
  check_session: "Check session ownership and readiness.",
  reauthenticate: "Authenticate again.",
  correct_request: "Check arguments and permissions.",
  retry_read: "Retry this read after checking readiness.",
  reread: "Re-read and check the revision before writing again.",
  process_status: "Check process.status on the same session before further action.",
  credential_status: "Check credential status on the original session. Do not repeat the operation.",
};
export type Recovery = keyof typeof actions;
export const newRef = () => randomBytes(16).toString("hex");
export const validRef = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{32}$/.test(v);
export function reference(nonce: unknown, scope: "hop" | "client" = "hop") {
  if (validRef(nonce)) return createHash("sha256").update(`reach-${scope}-v1/${nonce}`).digest("hex").slice(0, 32);
}

export interface Diagnostic {
  diagnosticId: string;
  code: string;
  stage: Stage;
  execution: Execution;
  nextAction: Recovery;
}

// Only a confirmed refusal can rule out effects. The same wire codes can
// arrive through a legacy Gateway with no diagnostic headers.
export function engineErrorExecution(method: string, code: unknown): Execution {
  if (typeof code !== "string" || !codes.has(code)) return "unknown";
  if (
    [
      "PERMISSION_DENIED",
      "INVALID_PARAMS",
      "DUPLICATE_REQUEST_ID",
      "TOO_MANY_REQUESTS",
      "METHOD_NOT_FOUND",
      "TOOL_NOT_FOUND",
      "WORKSPACE_ACCESS_DENIED",
    ].includes(code)
  )
    return "rejected";
  if (method === "fs.write" || method === "fs.edit") {
    return [
      "FILE_EXISTS",
      "OLD_STRING_NOT_FOUND",
      "OLD_STRING_NOT_UNIQUE",
      "FILE_NOT_FOUND",
      "FILE_TOO_LARGE",
      "INVALID_UTF8",
      "REVISION_CONFLICT",
    ].includes(code)
      ? "rejected"
      : "unknown";
  }
  if (method === "process.run" || method === "process.stop") {
    if (method === "process.run" && code === "RUNTIME_UNAVAILABLE") return "failed";
    return [
      "LAUNCH_ID_CONFLICT",
      "PROCESS_EXECUTION_DISABLED",
      "PROCESS_LIMIT_EXCEEDED",
      "PROCESS_UNSUPPORTED",
      "PROCESS_NOT_FOUND",
    ].includes(code)
      ? "rejected"
      : "unknown";
  }
  return ["DEADLINE_EXCEEDED", "SESSION_CLOSED", "RESPONSE_TOO_LARGE", "TRANSPORT_LOST", "UPSTREAM_ERROR"].includes(
    code,
  )
    ? "unknown"
    : "failed";
}

export function recovery(method: string, stage: Stage, execution: Execution, code: string): Recovery {
  if (stage === "session") return "check_session";
  if (execution === "unknown" || execution === "pending") {
    if (method === "fs.write" || method === "fs.edit") return "reread";
    if (method.startsWith("session.")) return "check_session";
    if (["SESSION_CLOSED", "SESSION_REPLACED", "CREDENTIAL_NOT_FOUND"].includes(code)) return "inspect";
    if (method === "process.run" || method === "process.stop") return "process_status";
    if (["credential.invoke", "credential.status", "credential.cancel"].includes(method)) return "credential_status";
  }
  if (stage === "auth") return "reauthenticate";
  if (code === "DUPLICATE_REQUEST_ID") return "inspect";
  if (stage === "validation" || stage === "policy" || execution === "rejected") return "correct_request";
  if (
    /^(fs\.(read|list|glob|stat|grep)|skill\.(list|get|read_file)|process\.(list|status|logs))$/.test(method) &&
    ["TRANSPORT_LOST", "DEADLINE_EXCEEDED"].includes(code)
  )
    return "retry_read";
  return "inspect";
}

export class RpcFailure extends Error {
  constructor(
    readonly code: string,
    readonly stage: Stage,
    readonly execution: Execution,
    message = code,
  ) {
    super(message);
  }
}

const contexts = new AsyncLocalStorage<Attempt>();
export const currentAttempt = () => contexts.getStore();
export type Sink = (line: string) => void;

function stderrSink(line: string) {
  // Do not queue unbounded diagnostics if a stdio host stops reading stderr.
  if (process.stderr.writableLength < 64 * 1024) console.error(line);
}

// One context per call, never per device or OAuth owner. Socket callbacks retain
// their waiter explicitly since they run outside the initiating HTTP context.
export class Attempt {
  id = newRef();
  method = "";
  // Set only after resolving an advertised tool and a visible Engine.
  auditMethod?: string;
  engineId?: string;
  hopRef?: string;
  operationRef?: string;
  clientRef?: string;
  observation?: Observation;
  credentialExecution?: Execution;
  privateReason?: string;
  step?: "prepare" | "deposit" | "status" | "invoke" | "revoke";
  evidence?: Diagnostic;
  attempted = false;
  localStage: Stage = "validation";
  clientFailure = false;
  // A pooled OAuth client may concurrently serve several HTTP requests.
  deadlineAt?: number;
  expired = false;
  terminal = false;
  // Authorization may withhold a reply after the Engine finished.
  deferTerminal = false;
  publish?: () => void;
  constructor(
    readonly sink: Sink = stderrSink,
    readonly parentId?: string,
    readonly started = performance.now(),
  ) {}
  // The HTTP reply can expire independently of an in-flight operation.
  snapshot(): Attempt {
    const copy = new Attempt(this.sink, this.parentId, this.started);
    copy.id = this.id;
    copy.method = this.method;
    copy.operationRef = this.operationRef;
    copy.hopRef = this.hopRef;
    copy.attempted = this.attempted;
    copy.evidence = this.evidence;
    return copy;
  }
  run<T>(fn: () => T): T {
    return contexts.run(this, fn);
  }
  record(code: unknown, stage: Stage, execution: Execution): Diagnostic {
    const known = diagnosticCode(code);
    // The Vault vocabulary is reserved for private service and audit records.
    const safe = known && !known.startsWith("VAULT_") ? known : "UPSTREAM_ERROR";
    return (this.evidence = {
      diagnosticId: this.id,
      code: safe,
      stage,
      execution,
      nextAction: recovery(this.method, stage, execution, safe),
    });
  }
  failure(f: RpcFailure) {
    return this.record(f.code, f.stage, f.execution);
  }
  fields() {
    return {
      diagnosticId: this.id,
      parentId: this.parentId,
      hopRef: this.hopRef,
      operationRef: this.operationRef,
      diagnosticStage: this.evidence?.stage ?? (this.credentialExecution ? ("credential" as const) : undefined),
      execution: this.evidence?.execution ?? this.credentialExecution,
      observation: this.observation,
      nextAction: this.evidence?.execution === "succeeded" ? undefined : this.evidence?.nextAction,
    };
  }
  control(status: string) {
    if (["none", "wanted", "pending", "connecting", "ready", "closing"].includes(status)) {
      this.log("control", undefined, status);
    }
  }
  log(
    event: "ingress" | "dispatch" | "terminal" | "response" | "control" | "credential",
    reason?: string,
    sessionState?: string,
  ) {
    if (event === "terminal") this.terminal = true;
    try {
      this.sink(
        JSON.stringify({
          event,
          sessionState,
          ...this.fields(),
          step: this.step,
          clientRef: this.clientRef,
          code: diagnosticCode(reason ?? (this.evidence?.execution === "succeeded" ? undefined : this.evidence?.code)),
          latencyMs: Math.round(performance.now() - this.started),
        }),
      );
    } catch {
      /* Diagnostics are best effort. */
    }
  }
}

export function httpFailure(a: Attempt, status: number, code?: unknown) {
  if (a.evidence && a.evidence.execution !== "succeeded") return a.evidence;
  if (a.attempted) return a.record(status === 408 ? "DEADLINE_EXCEEDED" : "TRANSPORT_LOST", "response", "unknown");
  if (status === 401) return a.record("UNAUTHORIZED", "auth", "rejected");
  if (status === 403 || status === 404) return a.record("PERMISSION_DENIED", "policy", "rejected");
  if (status === 408) return a.record("DEADLINE_EXCEEDED", "queue", "not_sent");
  if (status === 429) return a.record("TOO_MANY_REQUESTS", "queue", "rejected");
  if (status === 409) return a.record("ENGINE_BUSY", "session", "rejected");
  if (status === 413) return a.record("REQUEST_TOO_LARGE", "validation", "rejected");
  if (status >= 500) return a.record("SESSION_UNAVAILABLE", "session", "not_sent");
  const valid = typeof code === "string" && codes.has(code);
  return a.record(status === 400 && !valid ? "INVALID_PARAMS" : (code ?? "INVALID_PARAMS"), "validation", "rejected");
}
