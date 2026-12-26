import { Attempt, currentAttempt, engineErrorExecution, newRef, reference, RpcFailure } from "./mcp/rpc-diagnostics.js";
import { CredentialFailure } from "./credential-contract.js";
import { WebSocket } from "ws";
import { processSchemas } from "./process-contract.js";
import { canonicalizeInvocation } from "./canonical.js";
import { GrantStore, type GrantAuthority } from "./grants.js";
import { ContractError, parseFsEditParams, parseFsWriteParams, parseRequestEnvelope, permissionSchema } from "./index.js";
import type { EngineResult } from "./mcp/in-process.js";
import { EngineSessionState } from "./gateway-state.js";
import { MAX_PENDING_RPCS, MAX_TIMED_OUT_REQUEST_IDS, MAX_SEEN_REQUEST_IDS, MAX_WEBSOCKET_TEXT_BYTES } from "./gateway-policy.js";
import { type CallerContext, type GatewayEvents, type GatewayEventFields } from "./console-api/events.js";
import { auditInvocation } from "./console-api/audit.js";
export interface PendingRpc {
  resolve: (payload: Record<string, unknown>, bytes?: number) => void;
  reject: (error: Error) => void;
  socket: WebSocket;
  timer: ReturnType<typeof setTimeout>;
  credential: boolean;
}

function leafMutation(
  leaf: ReturnType<typeof canonicalizeInvocation>,
): { method: "fs.write" | "fs.edit"; params: { workspace: string; path: string } } | undefined {
  if (leaf.method !== "fs.write" && leaf.method !== "fs.edit") return undefined;
  const parsed = leaf.method === "fs.write" ? parseFsWriteParams(leaf.params) : parseFsEditParams(leaf.params);
  return { method: leaf.method, params: parsed };
}

const isoDate = (epochMs: number): string => new Date(epochMs).toISOString();
/** Fixed canonicalization, authorization, deadline and one-shot forwarding pipeline. */
export class SessionRpcForwarder {
  public readonly pendingRpcs = new Map<string, PendingRpc>();
  /** Request IDs already forwarded in the live session (including timed-out ones). */
  public readonly seenRequestIds = new Set<string>();
  /**
   * Request IDs with a timeout or uncertain session-closing outcome. Unlike
   * `seenRequestIds` — which the
   * socket close handler clears — this survives session teardown, so a
   * timed-out mutation (which the Engine may already have applied on disk)
   * cannot be re-executed by retrying the same requestId in a fresh session.
   * Bounded: oldest entries are evicted once `MAX_TIMED_OUT_REQUEST_IDS` is hit.
   */
  public readonly timedOutRequestIds = new Set<string>();
  constructor(
    private readonly state: EngineSessionState,
    private readonly grants: GrantStore,
    private readonly now: () => number,
    private readonly sessionRpcTimeoutMs: number,
    private readonly events?: GatewayEvents,
    private readonly engineId?: string,
  ) {}
  public noteTimedOutRequest = (requestId: string) => {
    this.timedOutRequestIds.add(requestId);
    if (this.timedOutRequestIds.size > MAX_TIMED_OUT_REQUEST_IDS) {
      const oldest = this.timedOutRequestIds.values().next().value;
      if (oldest !== undefined) this.timedOutRequestIds.delete(oldest);
    }
  };
  public noteSeenRequest = (requestId: string) => {
    this.seenRequestIds.add(requestId);
    if (this.seenRequestIds.size > MAX_SEEN_REQUEST_IDS) {
      const oldest = this.seenRequestIds.values().next().value;
      if (oldest !== undefined) this.seenRequestIds.delete(oldest);
    }
  };
  public clearPendingRpcs = (reason: string) => {
    for (const [requestId, pending] of this.pendingRpcs) {
      clearTimeout(pending.timer);
      this.noteTimedOutRequest(requestId);
      pending.reject(pending.credential ? new CredentialFailure("VAULT_TRANSPORT_LOST") : new RpcFailure("TRANSPORT_LOST","reply","unknown",reason));
      this.pendingRpcs.delete(requestId);
    }
  };

  public forwardToEngine = (envelope: Record<string, unknown>, closeOnTimeout: boolean, onResponseBytes?: (bytes: number) => void, attempt = currentAttempt() ?? new Attempt(), onStart?: () => void): Promise<Record<string, unknown>> => {
    const session = this.state.liveSession;
    if (!session || session.socket.readyState !== WebSocket.OPEN || session.closed) {
      return Promise.reject(new RpcFailure("SESSION_NOT_READY", "session", "not_sent", "no ready session"));
    }
    const requestId = envelope.requestId;
    if (typeof requestId !== "string" || !requestId) {
      return Promise.reject(new RpcFailure("INVALID_PARAMS", "validation", "rejected", "missing requestId"));
    }
    if (this.pendingRpcs.has(requestId) || this.seenRequestIds.has(requestId) || this.timedOutRequestIds.has(requestId)) {
      return Promise.reject(new RpcFailure("DUPLICATE_REQUEST_ID", "dispatch", "rejected", "duplicate requestId"));
    }
    if (this.pendingRpcs.size >= MAX_PENDING_RPCS) {
      return Promise.reject(new RpcFailure("TOO_MANY_REQUESTS", "dispatch", "rejected", "too many pending rpcs"));
    }

    const credential = typeof envelope.method === "string" && envelope.method.startsWith("credential.");
    const deadline = typeof envelope.deadlineAt === "string" ? Date.parse(envelope.deadlineAt) : NaN;
    if (credential && !(deadline > this.now())) return Promise.reject(new CredentialFailure("VAULT_NOT_SENT"));
    const payload = { ...envelope, sessionId: session.sessionId, type: "request", protocol: "reach-rpc", version: "1.0" };
    const diagnosticNonce = newRef();
    let text: string;
    try {
      text = JSON.stringify({ ...payload, diagnosticNonce });
      attempt.hopRef = reference(diagnosticNonce);
      if (Buffer.byteLength(text) > MAX_WEBSOCKET_TEXT_BYTES) {
        attempt.hopRef = undefined;
        text = JSON.stringify(payload);
        if (Buffer.byteLength(text) > MAX_WEBSOCKET_TEXT_BYTES)
          return Promise.reject(new RpcFailure("REQUEST_TOO_LARGE","dispatch","rejected","message too large"));
      }
    } catch {
      return Promise.reject(new RpcFailure("INVALID_PARAMS","validation","rejected","invalid rpc payload"));
    }
    if (attempt.expired || !(deadline > this.now())) {
      if (credential) return Promise.reject(new CredentialFailure("VAULT_NOT_SENT"));
      attempt.record("DEADLINE_EXCEEDED","dispatch","not_sent");
      return Promise.resolve({ type:"error",requestId,error:{code:"DEADLINE_EXCEEDED"} });
    }
    this.noteSeenRequest(requestId);
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingRpcs.get(requestId)?.timer !== timer) return;
        // Timers can fire just before the wall clock ticks. A spent shared
        // HTTP budget must also stop subsequent calls in the same batch.
        if (attempt.deadlineAt === deadline) attempt.expired = true;
        attempt.record("DEADLINE_EXCEEDED","reply","unknown");
        this.pendingRpcs.delete(requestId);
        // Keep timed-out mutation IDs across teardown to prevent re-application.
        this.noteTimedOutRequest(requestId);
        if (!closeOnTimeout) {
          if (credential) {
            reject(new CredentialFailure("VAULT_ACK_TIMEOUT", deadline));
            session.monitor?.probe();
            return;
          }
          resolve({ type: "error", requestId, error: { code: "DEADLINE_EXCEEDED" } });
          return;
        }
        reject(new RpcFailure("DEADLINE_EXCEEDED", "reply", "unknown", "session rpc timeout"));
        // Stop forwarding; a mutation already past its commit boundary may finish.
        this.state.closeLiveSession(1011, "session rpc timeout");
      }, Math.max(1, deadline - this.now()));
      this.pendingRpcs.set(requestId, { socket: session.socket, credential, resolve: (reply, bytes = 0) => { onResponseBytes?.(bytes); resolve(reply); }, reject, timer });
      this.state.resetIdleTimer?.();
      const lost = () => {
        if (this.pendingRpcs.get(requestId)?.timer !== timer) return;
        clearTimeout(timer);
        this.pendingRpcs.delete(requestId);
        this.noteTimedOutRequest(requestId);
        reject(credential ? new CredentialFailure("VAULT_TRANSPORT_LOST")
          : new RpcFailure("TRANSPORT_LOST","reply","unknown","session closed"));
        session.monitor?.probe();
      };
      attempt.attempted = true;
      attempt.log("dispatch");
      onStart?.();
      try { session.socket.send(text, error => { if (error) lost(); }); }
      catch { lost(); }
    });
  };

  public executeRpc = async (body: unknown, receivedAt: number, caller?: CallerContext, authority?: GrantAuthority): Promise<EngineResult> => {
    // HTTP ingress limits received bytes; expanded internal envelopes use the
    // WebSocket bound in this.forwardToEngine so metadata does not shrink that limit.
    const session = this.state.liveSession;
    const input = body && typeof body === "object" ? body as Record<string, unknown> : {};
    const fields: GatewayEventFields = {
      engineId: this.engineId, caller, sessionId: session?.sessionId,
      requestId: typeof input.requestId === "string" ? input.requestId : undefined,
      method: typeof input.method === "string" ? input.method : undefined,
    };
    const attempt = currentAttempt() ?? new Attempt();
    const finish = (type: "rpc.denied" | "rpc.finished", details: GatewayEventFields) => {
      const publish = () => {
        attempt.observation = details.outcome;
        attempt.log("terminal");
        this.events?.emit(type, { ...fields, ...attempt.fields(), latencyMs: this.now() - receivedAt, ...details });
      };
      if (attempt.deferTerminal) attempt.publish = publish;
      else publish();
    };
    const denied = (stage: "route" | "policy", code: string): void => {
      attempt.record(code, stage === "route" ? "session" : "policy", stage === "route" ? "not_sent" : "rejected");
      finish("rpc.denied", { stage, code, outcome: "denied" });
    };
    const invalid = (statusCode: number, requestId?: string) => {
      attempt.record("INVALID_PARAMS","validation","rejected");
      finish("rpc.denied", { code: "INVALID_PARAMS", outcome: "denied" });
      return { statusCode, payload: { type: "error", ...(requestId ? { requestId } : {}), error: { code: "INVALID_PARAMS" } } };
    };
    if (!session) {
      denied("route", "SESSION_CLOSED");
      return { statusCode: 409, payload: { error: "no live session" } };
    }
    if (!session.ready) {
      denied("route", "SESSION_CLOSED");
      return { statusCode: 409, payload: { error: "no ready session" } };
    }
    if (session.closed) {
      denied("route", "SESSION_CLOSED");
      return { statusCode: 409, payload: { error: "session closed" } };
    }

    let envelope: ReturnType<typeof parseRequestEnvelope>;
    try {
      const candidate = typeof body === "object" && body !== null
        ? { type: "request", protocol: "reach-rpc", version: "1.0", sessionId: session.sessionId, ...(body as Record<string, unknown>) }
        : body;
      envelope = parseRequestEnvelope(candidate);
      if (envelope.sessionId !== session.sessionId) throw new ContractError();
    } catch {
      return invalid(400);
    }

    let invocation: ReturnType<typeof canonicalizeInvocation>;
    try {
      invocation = canonicalizeInvocation(envelope.method, envelope.params);
      attempt.method = invocation.method;
      Object.assign(fields, auditInvocation(envelope.method, envelope.params));
    } catch {
      return invalid(200, envelope.requestId);
    }
    if (invocation.method.startsWith("credential.")) {
      denied("policy", "PERMISSION_DENIED");
      return { statusCode: 200, payload: { type: "error", requestId: envelope.requestId, error: { code: "PERMISSION_DENIED" } } };
    }
    let processKind: "execute" | "control" | undefined;
    if (invocation.method.startsWith("process.")) {
      const schema = processSchemas[invocation.method];
      if (!schema?.safeParse(invocation.params).success) return invalid(200, envelope.requestId);
      if (invocation.method === "process.run" || invocation.method === "process.stop") {
        processKind = envelope.permission ? this.grants.matchesProcess(envelope.permission.grantId, session.sessionId, invocation.method, invocation.params, authority) : undefined;
        if (!processKind) {
          denied("policy", "PERMISSION_DENIED");
          return { statusCode: 200, payload: { type: "error", requestId: envelope.requestId, error: { code: "PERMISSION_DENIED" } } };
        }
      }
    }
    try {
      // Reject nested/pathological `tool.call` before any grant lookup so the
      // response code never depends on grant state (kills the
      // PERMISSION_DENIED-vs-INVALID_PARAMS oracle). Single-level `tool.call`
      // remains visible to `leafMutation` for grant validation.
      const mutation = leafMutation(invocation);
      if (mutation) {
        const permission = permissionSchema.safeParse(envelope.permission);
        if (
          !permission.success
          || !this.grants.matches(permission.data.grantId, mutation.method, mutation.params.workspace, mutation.params.path, authority)
        ) {
          denied("policy", "PERMISSION_DENIED");
          return { statusCode: 200, payload: { type: "error", requestId: envelope.requestId, error: { code: "PERMISSION_DENIED" } } };
        }
      }
    } catch {
      return invalid(400, envelope.requestId);
    }

    const deadlineMs = Math.min(receivedAt + this.sessionRpcTimeoutMs, envelope.deadlineAt ? Date.parse(envelope.deadlineAt) : Infinity);
    if (deadlineMs <= this.now() || attempt.expired) {
      attempt.record("DEADLINE_EXCEEDED","dispatch","not_sent");
      finish("rpc.finished", { outcome: "error", code: "DEADLINE_EXCEEDED" });
      return { statusCode: 200, payload: { type: "error", requestId: envelope.requestId, error: { code: "DEADLINE_EXCEEDED" } } };
    }
    let responseBytes = 0;

    try {
      const reply = await this.forwardToEngine({
        deadlineAt: isoDate(deadlineMs),
        type: "request",
        protocol: envelope.protocol,
        version: envelope.version,
        sessionId: envelope.sessionId,
        requestId: envelope.requestId,
        method: envelope.method,
        params: envelope.params,
        ...(envelope.permission ? { permission: processKind ? { grantId: envelope.permission.grantId, kind: processKind } : { grantId: envelope.permission.grantId } } : {}),
      }, deadlineMs === receivedAt + this.sessionRpcTimeoutMs, bytes => { responseBytes = bytes; }, attempt,
      () => this.events?.emit("rpc.started", { ...fields, ...attempt.fields() }));
      const error = reply.error as { code?: string } | undefined;
      if (invocation.method === "process.run" && reply.result && typeof reply.result === "object" && "processId" in reply.result && typeof reply.result.processId === "string") {
        fields.processId = reply.result.processId;
      }
      if (!attempt.evidence) {
        if (error) attempt.record(error.code, "engine", engineErrorExecution(invocation.method, error.code));
        else attempt.record(undefined,"engine","succeeded");
      }
      finish("rpc.finished", { outcome: reply.type === "error" ? "error" : "ok", code: error?.code, responseBytes });
      return { statusCode: 200, payload: reply };
    } catch (error) {
      const f = error instanceof RpcFailure ? error : new RpcFailure("INTERNAL_ERROR","dispatch",attempt.attempted ? "unknown":"not_sent","session rpc failed");
      attempt.failure(f);
      const status = ["SESSION_NOT_READY","DUPLICATE_REQUEST_ID"].includes(f.code) ? 409 : 503;
      finish("rpc.finished", { outcome:"error", code:f.code, responseBytes });
      return { statusCode: status, payload: { error: f.message } };
    }
  };

}
