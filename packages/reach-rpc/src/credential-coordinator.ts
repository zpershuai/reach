import { createHash, randomBytes, type KeyObject } from "node:crypto";
import { z } from "zod";
import { Attempt, currentAttempt, newRef, type Execution } from "./mcp/rpc-diagnostics.js";
import { VaultAudit } from "./console-api/vault-audit.js";
import { approvalsPage } from "./mcp/approval-card.js";
import { navigation } from "./mcp/elicitation.js";
import { noteRejection, type Rejection } from "./mcp/elicitation-diagnostics.js";
import type { Assignment, CredentialPolicy } from "./console-api/credential-policy.js";
import type { CallerContext, GatewayEvents } from "./console-api/events.js";
import {
  CredentialFailure,
  credentialCommand,
  credentialResult,
  requestFields,
  actionSchemas,
  type Action,
  token,
  envelope,
  type CredentialMethod,
  type Scope,
  type Receipt,
} from "./credential-contract.js";
import { binding, signCommand } from "./credential-signing.js";

export const DESKTOP_WAIT_MS = 30 * 60 * 1000;
export type PublicResult = Record<string, unknown>;
export interface CredentialRoute {
  grant?: import("./console-api/oauth.js").GrantBinding;
  principalId: string;
  engineId: string;
  sessionId: string;
  policyRevision: number;
  lease: number;
  renewLease?(deadline: number): number;
  caller: CallerContext;
  current(): boolean;
  forward(method: CredentialMethod, params: unknown, deadline?: number): Promise<unknown>;
}
export interface CredentialAccess {
  allowed(params: unknown, caller: CallerContext): boolean;
  call(action: Action, params: unknown, caller: CallerContext): Promise<PublicResult>;
}
type Phase = "preparing" | "requested" | "depositing" | "denied" | "invoking" | "cancelling" | Receipt["state"];
interface Entry {
  grantBound: boolean;
  inInbox: boolean;
  awaitingNavigation: boolean;
  operationRef: string;
  assignment: Assignment;
  route: CredentialRoute;
  scope: Scope;
  phase: Phase;
  locator: string;
  recipient: string;
  canSave?: boolean;
  record?: string;
  review?: { revision: string; scope: Scope };
  handle?: string;
  invoked: boolean;
  receipt?: Receipt;
  removedAt: number;
}
const random = () => randomBytes(32).toString("hex");
const unavailable = () => ({ error: "CREDENTIAL_UNAVAILABLE" });
const missing = () => ({ error: "CREDENTIAL_NOT_FOUND" });
const terminal = new Set<Phase>(["consumed", "denied", "expired", "cancelled"]);
const isDesktop = (s: Pick<Scope, "consumerId" | "operation">) => s.consumerId === "desktop" && s.operation === "unlock";
const useScope = (e: Entry) => e.scope.useUntil || e.scope.expiresAt;

function observedExecution(action: Action, result: PublicResult, attempt: Attempt): Execution {
  if (result.error) {
    if (attempt.privateReason === "VAULT_NOT_SENT") return "not_sent";
    return attempt.attempted ? "unknown" : "rejected";
  }
  switch (result.state) {
    case "consumed":
      if (result.outcome === "success") return "succeeded";
      return result.outcome === "failure" ? "failed" : "unknown";
    case "cancelled":
      return action === "cancel" ? "succeeded" : "rejected";
    case "expired":
    case "denied":
      return "rejected";
    case "requested":
    case "depositing":
    case "granted":
    case "invoking":
    case "claimed":
    case "cancelling":
      return "pending";
    default:
      return "unknown";
  }
}

export class CredentialCoordinator {
  private entries = new Map<string, Entry>();
  private starts = new Map<string, number[]>();
  private timer: NodeJS.Timeout;
  constructor(
    readonly policy: CredentialPolicy,
    private key: KeyObject,
    private origin: string,
    private now = Date.now,
    private events?: GatewayEvents,
    private readonly desktopTestEngine?: string,
  ) {
    this.timer = setInterval(() => this.sweep(), 1000);
    this.timer.unref();
  }
  close() {
    clearInterval(this.timer);
    this.entries.clear();
    this.starts.clear();
  }
  allowed(principalId: string, engineId: string, params: unknown) {
    const parsed = requestFields.safeParse(params);
    return parsed.success && !!this.policy.find({ principalId, engineId, ...parsed.data });
  }
  visible(principalId: string, engineId?: string) {
    return this.policy
      .list()
      .some(
        (a) => a.principalId === principalId && (!engineId || a.engineId === engineId) && !!this.policy.find(a),
      );
  }
  private desktopTest(scope: Pick<Scope, "engineId" | "consumerId" | "operation">) {
    return scope.engineId === this.desktopTestEngine && isDesktop(scope);
  }
  // A late MCP status call still has to prove the same principal and Engine session.
  pendingDesktop(principalId: string, sessionId?: string) {
    for (const e of this.entries.values()) {
      if (e.scope.principalId === principalId && isDesktop(e.scope) &&
          (!sessionId || sessionId === e.route.caller.mcpSessionId) &&
          !terminal.has(e.phase) && this.now() < useScope(e)) return true;
    }
    return false;
  }
  private current(e: Entry) {
    return (
      this.entries.get(e.scope.authorizationId) === e &&
      e.route.current() &&
      (!e.grantBound || e.route.grant?.active() === true) &&
      this.policy.find(e.assignment)?.id === e.assignment.id
    );
  }
  private sweep() {
    this.invalidate();
    for (const [id, times] of this.starts)
      if (times[times.length - 1] <= this.now() - 60000) this.starts.delete(id);
    for (const [id, e] of this.entries) {
      if (this.now() >= e.removedAt) {
        this.entries.delete(id);
        continue;
      }
      // Only the original, still-authorized session may wait beyond its first lease.
      if ((e.phase === "requested" || (e.phase === "granted" && this.desktopTest(e.scope))) &&
          isDesktop(e.scope) && e.route.renewLease && e.route.lease < useScope(e) &&
          this.now() < useScope(e) && e.route.lease <= this.now() + 60_000) {
        const lease = e.route.renewLease(useScope(e));
        if (!(lease > this.now())) {
          this.entries.delete(id);
          this.revoke(e);
          continue;
        }
        e.route.lease = lease;
      }
      const receiptMs = this.desktopTest(e.scope) ? DESKTOP_WAIT_MS : 30000;
      if (!terminal.has(e.phase) && this.now() >= useScope(e) + (e.phase === "claimed" ? receiptMs : 0)) {
        e.handle = undefined;
        e.phase = e.invoked ? "unknown" : "expired";
      }
    }
  }
  invalidate() {
    for (const [id, e] of this.entries)
      if (!this.current(e)) {
        this.entries.delete(id);
        if (!terminal.has(e.phase) && e.route.current()) void this.send(e, "credential.revoke").catch(() => {});
      }
  }
  private revoke(e: Entry, audit?: VaultAudit) {
    if (!e.route.current()) {
      audit?.record("revoke", "VAULT_NOT_SENT");
      return;
    }
    const send = () => this.send(e, "credential.revoke");
    void (audit ? audit.measure("revoke", send) : send()).catch(() => {});
  }
  private async send(e: Entry, method: CredentialMethod, payload = "", deadline?: number) {
    const scope = e.scope.mode === "pending" ? { ...e.scope, challenge: "" } : e.scope;
    if (method !== "credential.revoke" && !this.current(e)) throw new CredentialFailure("VAULT_AUTHORITY_LOST");
    const command = credentialCommand(method).parse(signCommand(this.key, method, scope, payload));
    const parent = currentAttempt();
    // Cleanup must still run even when the caller cannot receive a reply.
    if (method !== "credential.revoke" && (parent?.expired ||
        (parent?.deadlineAt !== undefined && this.now() >= parent.deadlineAt))) {
      throw new CredentialFailure("VAULT_NOT_SENT");
    }
    const hop = new Attempt(parent?.sink, parent?.id);
    hop.operationRef = e.operationRef;
    hop.step = method.split(".")[1] as Attempt["step"];
    try {
      if (method !== "credential.revoke" && parent?.deadlineAt !== undefined) {
        deadline = Math.min(deadline ?? Infinity, parent.deadlineAt);
      }
      const result = await hop.run(() => e.route.forward(method, command, deadline));
      let receipt;
      try { receipt = credentialResult(method, e.scope.authorizationId, result); }
      catch { throw new CredentialFailure("VAULT_INVALID_RECEIPT"); }
      hop.log("credential");
      return receipt;
    } catch (cause) {
      hop.log("credential", cause instanceof CredentialFailure ? cause.code : "VAULT_UNCONFIRMED");
      throw cause;
    } finally {
      if (parent && parent.operationRef === e.operationRef) {
        parent.hopRef = hop.hopRef;
        parent.attempted ||= hop.attempted;
      }
    }
  }
  private pending(locator: string, actor: number) {
    this.sweep();
    return [...this.entries.values()].find(
      (e) => e.locator === locator && e.scope.approverId === actor && e.phase === "requested",
    );
  }
  // Only the freshly authenticated approver may retrieve browser review locators.
  inbox(actor: number) {
    this.sweep();
    return [...this.entries.values()]
      .filter(e => e.inInbox && e.phase === "requested" && e.scope.approverId === actor && this.current(e))
      .map(({ locator, scope }) => ({
        locator, engineId: scope.engineId, principalId: scope.principalId, target: scope.target, expiresAt: scope.expiresAt,
      }));
  }
  review(input: unknown, actor: number, audit?: VaultAudit) {
    const { locator, mode } = z
      .object({ locator: token, mode: z.enum(["once", "save", "reuse"]).default("once") })
      .strict()
      .parse(input);
    const e = this.pending(locator, actor);
    if (!e || (mode === "save" && !e.canSave) || (mode === "reuse" && !e.record)) return;
    // A browser can arrive before the client's navigation response. Never mint
    // a review revision or expose the target until the user has accepted.
    if (e.awaitingNavigation) return { state: "awaiting_navigation" as const };
    const scope: Scope = {
      ...e.scope,
      mode,
      retainUntil: mode === "save" ? this.now() + 3600000 : 0,
      useUntil: mode === "once" && this.desktopTest(e.scope)
        ? e.scope.expiresAt
        : Math.min(this.now() + 55000, e.scope.expiresAt),
    };
    const revision = random();
    e.review = { revision, scope };
    if (audit) audit.attempt.operationRef = e.operationRef;
    return {
      revision,
      scope,
      canSave: e.canSave,
      canReuse: !!e.record,
      recipient: e.recipient,
      context: binding(scope),
    };
  }
  private canGrant(e: Entry, scope: Scope, deadline: number) {
    return e.phase === "depositing" && e.scope === scope && this.current(e) &&
      e.route.sessionId === scope.sessionId && e.route.principalId === scope.principalId &&
      e.route.engineId === scope.engineId && e.route.policyRevision === scope.policyRevision &&
      this.now() < Math.min(deadline, scope.useUntil, e.route.lease);
  }

  async decide(input: unknown, actor: number, audit?: VaultAudit) {
    const decision = z
      .discriminatedUnion("action", [
        z.object({ locator: token, revision: token, action: z.literal("deny") }).strict(),
        z
          .object({ locator: token, revision: token, action: z.literal("approve"), payload: envelope.optional() })
          .strict(),
      ])
      .parse(input);
    const e = this.pending(decision.locator, actor);
    if (!e || e.awaitingNavigation || e.review?.revision !== decision.revision || this.now() >= e.review.scope.useUntil) return;
    const { scope } = e.review;
    if (
      decision.action === "approve" &&
      (scope.mode === "reuse" ? decision.payload !== undefined : !decision.payload)
    )
      return;
    if (audit) {
      audit.engineId = scope.engineId;
      audit.attempt.operationRef = e.operationRef;
    }
    e.review = undefined;
    if (decision.action === "deny") {
      e.phase = "denied";
      const revoke = () => this.send(e, "credential.revoke");
      await (audit ? audit.measure("revoke", revoke) : revoke()).catch(() => {});
      audit?.record("denied");
      return { state: "denied" };
    }
    e.scope = scope;
    e.phase = "depositing";
    try {
      let cutoff = Math.min(scope.useUntil, e.route.lease);
      try {
        const deposit = () => this.send(e, "credential.deposit", scope.mode === "reuse" ? e.record : decision.payload, cutoff);
        await (audit ? audit.measure("deposit", deposit) : deposit());
      } catch (error) {
        // Only a local waiter timeout permits a read-back, never a second deposit.
        if (!(error instanceof CredentialFailure) || error.code !== "VAULT_ACK_TIMEOUT" || error.deadline === undefined)
          throw error;
        cutoff = Math.min(cutoff, error.deadline + 2000);
        if (!this.canGrant(e, scope, cutoff)) throw new CredentialFailure("VAULT_AUTHORITY_LOST");
        const confirm = async () => {
          const receipt = await this.send(e, "credential.status", "", cutoff);
          if (!("state" in receipt) || receipt.state !== "granted") throw new CredentialFailure("VAULT_UNCONFIRMED");
          if (!this.canGrant(e, scope, cutoff)) throw new CredentialFailure("VAULT_AUTHORITY_LOST");
        };
        await (audit ? audit.measure("confirm", confirm) : confirm());
      }
      if (!this.canGrant(e, scope, cutoff)) throw new CredentialFailure("VAULT_AUTHORITY_LOST");
      e.phase = "granted";
      e.handle = random();
      audit?.record("granted");
      return { state: "granted" };
    } catch (error) {
      audit?.record("unknown", error instanceof CredentialFailure ? error.code : "VAULT_UNCONFIRMED");
      if (e.phase === "depositing") e.phase = "unknown";
      if (!["cancelled", "cancelling"].includes(e.phase)) this.revoke(e, audit);
      return { state: "unknown" };
    }
  }
  private view(e: Entry): PublicResult {
    const { phase, scope } = e;
    return {
      authorizationId: scope.authorizationId,
      state: phase,
      expiresAt: useScope(e),
      ...(phase === "granted" && e.handle ? { handle: e.handle } : {}),
      ...(e.receipt ? { outcome: e.receipt.outcome, retention: e.receipt.retention } : {}),
    };
  }
  private async begin(route: CredentialRoute, params: z.infer<typeof requestFields>): Promise<PublicResult> {
    const { engineId, principalId, policyRevision, sessionId } = route;
    const assignment = this.policy.find({ ...params, principalId, engineId });
    if (!assignment || !route.current()) return { error: "PERMISSION_DENIED" };
    const desktop = isDesktop(params);
    const grantBound = desktop && principalId.startsWith("oauth:");
    const reject = (reason: Rejection) => {
      if (desktop) noteRejection(reason);
      return unavailable();
    };
    // A change in presentation must never change who may complete this request.
    const navigate = grantBound ? navigation.getStore() : undefined;
    if (grantBound) {
      if (!route.grant) return reject("grant_missing");
      if (route.grant.subject !== assignment.approverId) return reject("approver_mismatch");
      if (!route.grant.active()) return reject("grant_inactive");
    }
    const times = (this.starts.get(principalId) ?? []).filter((t) => t > this.now() - 60000);
    const all = [...this.entries.values()];
    const active = all.filter((e) => !terminal.has(e.phase));
    if (
      active.length >= 256 ||
      active.filter((e) => e.route.principalId === principalId).length >= 8 ||
      times.length >= 32 ||
      (!this.starts.has(principalId) && this.starts.size >= 1024)
    )
      return { error: "CREDENTIAL_LIMIT" };
    this.starts.set(principalId, [...times, this.now()]);
    const completed = all.filter((e) => terminal.has(e.phase));
    for (const [entries, limit] of [
      [completed.filter((e) => e.route.principalId === principalId), 32],
      [completed, 256],
    ] as const) {
      for (const old of entries.slice(0, Math.max(0, entries.length - limit + 1)))
        this.entries.delete(old.scope.authorizationId);
    }
    const { revision, keyId, approverId } = assignment;
    const windowMs = desktop ? DESKTOP_WAIT_MS : 300000;
    const deadline = this.now() + windowMs;
    const renew = desktop ? route.renewLease : undefined;
    if (renew) route.lease = renew(deadline);
    if (!(route.lease > this.now())) return reject("lease_expired");
    const expiresAt = renew ? deadline : Math.min(route.lease, deadline);
    const scope: Scope = {
      engineId,
      principalId,
      policyRevision,
      sessionId,
      ...params,
      revision,
      keyId,
      approverId,
      authorizationId: random(),
      expiresAt,
      mode: "pending",
      challenge: "",
      useUntil: 0,
      retainUntil: 0,
    };
    const e: Entry = {
      grantBound,
      inInbox: desktop && !navigate,
      awaitingNavigation: !!navigate,
      operationRef: newRef(),
      assignment,
      route,
      scope,
      phase: "preparing",
      locator: random(),
      recipient: "",
      invoked: false,
      removedAt: expiresAt + windowMs,
    };
    this.entries.set(scope.authorizationId, e);
    const attempt = currentAttempt();
    if (attempt) attempt.operationRef = e.operationRef;
    let failure: Rejection = "prepare_failed";
    try {
      const probe = await this.send(e, "credential.prepare");
      if (!("epoch" in probe) || this.now() >= expiresAt) throw new Error();
      const prep = await this.send(e, "credential.prepare", probe.epoch);
      if (!("recipient" in prep)) throw new Error();
      failure = "request_invalidated";
      if (!this.current(e) || this.now() >= expiresAt) throw new Error();
      failure = "recipient_mismatch";
      if (createHash("sha256").update(Buffer.from(prep.recipient, "hex")).digest("hex") !== keyId) throw new Error();
      e.canSave = !desktop && prep.canSave;
      e.record = desktop ? undefined : prep.record;
      e.recipient = prep.recipient;
      e.scope = { ...scope, challenge: prep.challenge };
      e.phase = "requested";
      if (e.inInbox) {
        failure = "approval_origin_invalid";
        const approvalsUrl = approvalsPage(this.origin);
        if (!approvalsUrl) throw new Error();
        return { authorizationId: scope.authorizationId, state: "requested", expiresAt, approvalDelivery: "console", approvalsUrl };
      }
      const approvalUrl = this.origin + "/console/#vault/" + e.locator;
      if (!navigate) return { ...this.view(e), approvalUrl };
      failure = "approval_origin_invalid";
      const destination = new URL(approvalUrl);
      if (destination.protocol !== "https:" || destination.origin !== this.origin ||
          destination.href !== approvalUrl || destination.pathname !== "/console/" ||
          destination.hash !== "#vault/" + e.locator || !token.safeParse(e.locator).success)
        throw new Error();
      const live = () => e.phase === "requested" && this.now() < expiresAt && this.current(e);
      failure = "request_invalidated";
      if (!live()) throw new Error();
      failure = "navigation_incomplete";
      if (!await navigate(approvalUrl, expiresAt, live)) throw new Error();
      failure = "request_invalidated";
      if (!live()) throw new Error();
      e.awaitingNavigation = false;
      return { authorizationId: scope.authorizationId, state: "requested", expiresAt, approvalDelivery: "elicitation" };
    } catch (cause) {
      if (attempt) attempt.privateReason = cause instanceof CredentialFailure ? cause.code : "VAULT_UNCONFIRMED";
      // A competing cancellation or invalidation already owns cleanup.
      if (this.entries.get(scope.authorizationId) === e && (e.phase === "requested" || e.phase === "preparing" || e.phase === "expired")) {
        this.entries.delete(scope.authorizationId);
        this.revoke(e);
      }
      return reject(failure);
    }
  }
  async call(route: CredentialRoute, action: Action, input: unknown): Promise<PublicResult> {
    const attempt = currentAttempt();
    if (!attempt) return new Attempt(this.events?.logger).run(() => this.call(route, action, input));
    attempt.method = "credential." + action;
    const start = this.now();
    const fields = {
      requestId: random(),
      engineId: route.engineId,
      caller: route.caller,
      method: "credential." + action,
      methodClass: "control" as const,
    };
    this.events?.emit("rpc.started", fields);
    const result: PublicResult = await this.execute(route, action, input).catch(unavailable);
    const denied = "error" in result && result.error === "PERMISSION_DENIED";
    const reason = attempt.privateReason;
    const error = typeof result.error === "string" ? result.error : undefined;
    const execution = observedExecution(action, result, attempt);
    attempt.credentialExecution = execution;
    const code = error ?? (execution === "unknown" ? "OPERATION_UNKNOWN" : execution === "failed" ? "OPERATION_FAILED" : undefined);
    attempt.observation = denied ? "denied" : reason || error ? "error" : "ok";
    if (code) attempt.record(code, denied ? "policy" : "credential", execution);
    attempt.log("terminal", reason ?? code);
    this.events?.emit(denied ? "rpc.denied" : "rpc.finished", {
      ...fields, ...attempt.fields(),
      stage: denied ? "policy" : "route", code: reason ?? code,
      outcome: denied ? "denied" : code ? "error" : "ok",
      latencyMs: Math.max(0, this.now() - start),
    });
    return result;
  }
  private async execute(route: CredentialRoute, action: Action, input: unknown): Promise<PublicResult> {
    this.sweep();
    const parsed = actionSchemas[action].safeParse(input);
    if (!parsed.success) return { error: "INVALID_PARAMS" };
    if ("consumerId" in parsed.data) return this.begin(route, parsed.data);
    const e = this.entries.get(parsed.data.authorizationId);
    if (
      !e ||
      e.route.principalId !== route.principalId ||
      (e.grantBound && (!route.grant || route.grant.family !== e.route.grant?.family ||
        route.grant.subject !== e.scope.approverId || !route.grant.active())) ||
      e.route.engineId !== route.engineId ||
      e.route.sessionId !== route.sessionId ||
      e.route.policyRevision !== route.policyRevision ||
      !route.current()
    )
      return missing();
    const attempt = currentAttempt();
    if (attempt) attempt.operationRef = e.operationRef;
    if (action === "invoke") {
      if (e.phase !== "granted" || !("handle" in parsed.data) || parsed.data.handle !== e.handle)
        return { error: "PERMISSION_DENIED" };
      e.invoked = true;
      e.handle = undefined;
      e.phase = "invoking";
    } else if (action === "cancel") {
      if (terminal.has(e.phase) || e.phase === "claimed" || e.phase === "cancelling") return this.view(e);
      e.handle = undefined;
      e.phase = "cancelling";
    } else if (!e.invoked || terminal.has(e.phase) || e.phase === "cancelling") return this.view(e);
    const before = e.phase;
    try {
      const r = await this.send(
        e,
        action === "invoke"
          ? "credential.invoke"
          : action === "cancel"
            ? "credential.revoke"
            : "credential.status",
      );
      if (!this.current(e)) return missing();
      if (!("state" in r)) throw new Error();
      if (e.phase === before) {
        e.phase = r.state === "granted" ? "invoking" : r.state;
        if (r.state === "consumed") e.receipt = r;
      }
    } catch (cause) {
      if (attempt) attempt.privateReason = cause instanceof CredentialFailure ? cause.code : "VAULT_UNCONFIRMED";
      if (e.phase === before) e.phase = "unknown";
    }
    return this.view(e);
  }
}
