import { currentAttempt } from "./rpc-diagnostics.js";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { GatewayHttpError, SessionReplacedError, type GatewayClient, type ReadySession, type SessionStatus } from "./gateway.js";
import type { CallerContext } from "../console-api/events.js";
import type { GrantAuthority, MutationMethod } from "../grants.js";

export interface EngineResult {
  statusCode: number;
  payload: Record<string, unknown>;
}

export interface EngineStatus extends Omit<SessionStatus, "engineVersion"> {
  lastSeenAt?: string;
  engineVersion: string | null;
  endpoint?: string;
  ownerLabel?: string;
}

export interface EngineApi {
  credentials?: import("../credential-coordinator.js").CredentialAccess;
  forwardCredential?(sessionId:string,method:import("../credential-contract.js").CredentialMethod,params:unknown,deadline?:number):Promise<unknown>;
  /** Check cached HTTP skill tools before opening a session on a sleeping device. */
  authorizeSkill?(method: string, params: Record<string, unknown>, caller: CallerContext): boolean;
  status(): EngineStatus;
  open(sessionId: string, caller?: CallerContext): EngineResult;
  renew(sessionId: string, deadline?: number): EngineResult;
  expired?(sessionId: string): boolean;
  close(sessionId: string): EngineResult;
  grant(sessionId: string, workspace: string, path: string, method: MutationMethod | readonly MutationMethod[], authority?: GrantAuthority): EngineResult;
  processGrant?(sessionId: string, scope: Record<string, unknown>, authority?: GrantAuthority): EngineResult;
  rpc(body: Record<string, unknown>, caller?: CallerContext, authority?: GrantAuthority, receivedAt?: number): Promise<EngineResult>;
  revokePrincipal?(principalId: string): void;
}

function unwrap(path: string, result: EngineResult): Record<string, unknown> {
  if (result.statusCode >= 400) {
    const error = result.payload.error;
    const message = typeof error === "string" ? error : JSON.stringify(error);
    throw new GatewayHttpError(path, result.statusCode, message);
  }
  return result.payload;
}

/** Identity-bound calls directly into the same Engine state machine as HTTP. */
export class InProcessGatewayClient implements GatewayClient {
  private sessionId: string | undefined;
  private beginning: Promise<SessionStatus> | undefined;
  public deadlineAt = 0;

  public constructor(private readonly api: EngineApi, private readonly caller?: CallerContext) {}

  public usesApi(api: EngineApi): boolean { return this.api === api; }

  /** Concurrent callers sharing this client join one open attempt instead of racing to open two intents. */
  public begin(): Promise<SessionStatus> {
    this.beginning ??= this.openOrJoin().finally(() => { this.beginning = undefined; });
    return this.beginning;
  }

  private async openOrJoin(): Promise<SessionStatus> {
    const status = await this.status();
    if (this.sessionId && status.status !== "none") {
      this.checkBinding(status);
      return status;
    }
    const intent = randomUUID();
    unwrap("/session/open", this.api.open(intent, this.caller));
    this.sessionId = intent;
    return this.status();
  }

  public async status(): Promise<SessionStatus> {
    const status = this.api.status();
    // Null versions are retained in public discovery but not ReadySession.
    return { ...status, engineVersion: status.engineVersion ?? undefined };
  }

  public async openAndWait(): Promise<ReadySession> {
    const status = await this.begin();
    if (status.status !== "ready") throw new Error("ENGINE_CONNECTING: Device is waking up; poll device_status.");
    return status;
  }

  public async renew(): Promise<ReadySession> {
    return unwrap("/session/renew", this.api.renew(this.boundId()));
  }

  public async rpc(method: string, params: Record<string, unknown>, permission?: { grantId: string; kind?: "execute" | "control" }): Promise<Record<string, unknown>> {
    const attempt = currentAttempt();
    const deadlineAt = attempt?.deadlineAt ?? this.deadlineAt;
    if (attempt?.expired || Date.now() >= deadlineAt) {
      attempt?.record("DEADLINE_EXCEEDED","dispatch","not_sent");
      return {type:"error",error:{code:"DEADLINE_EXCEEDED"}};
    }
    return unwrap("/session/rpc", await this.api.rpc({
      sessionId: this.boundId(), requestId: randomUUID(), method, params,
      deadlineAt: new Date(deadlineAt).toISOString(),
      ...(permission ? { permission } : {}),
    }, this.caller));
  }

  public async grant(workspace: string, path: string, method: "fs.write" | "fs.edit"): Promise<{ grantId: string }> {
    const result = unwrap("/grants", this.api.grant(this.boundId(), workspace, path, method));
    return { grantId: result.grantId as string };
  }

  public async processGrant(scope: Record<string, unknown>): Promise<{ grantId: string; kind?: "execute" | "control" }> {
    if (!this.api.processGrant) throw new Error("PROCESS_UNSUPPORTED");
    const result = unwrap("/grants", this.api.processGrant(this.boundId(), scope));
    return { grantId: result.grantId as string, kind: scope.kind as "execute" | "control" };
  }

  public async close(): Promise<void> {
    if (!this.sessionId) return;
    const deadlineAt = currentAttempt()?.deadlineAt ?? this.deadlineAt;
    let status = await this.status();
    if (status.status !== "none") {
      this.checkBinding(status);
      unwrap("/session/close", this.api.close(this.sessionId));
    }
    while ((status = await this.status()).status !== "none") {
      this.checkBinding(status);
      if (Date.now() >= deadlineAt) {
        currentAttempt()?.record("DEADLINE_EXCEEDED","session","unknown");
        throw new Error("DEADLINE_EXCEEDED: Engine is still closing.");
      }
      await delay(Math.min(10, Math.max(1, deadlineAt - Date.now())));
    }
    this.sessionId = undefined;
  }

  public expired(): boolean {
    return !!this.sessionId && this.api.expired?.(this.sessionId) === true;
  }

  public owns(sessionId: string | undefined): boolean {
    return this.sessionId !== undefined && this.sessionId === sessionId;
  }

  private boundId(): string {
    if (!this.sessionId) throw new Error("SESSION_CLOSED: Connect to the device first.");
    return this.sessionId;
  }

  private checkBinding(status: SessionStatus): void {
    if (status.sessionId !== this.sessionId) throw new SessionReplacedError();
  }
}
