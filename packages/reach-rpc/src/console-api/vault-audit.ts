import { Attempt } from "../mcp/rpc-diagnostics.js";
import { randomUUID } from "node:crypto";
import type { GatewayEvents, CallerContext } from "./events.js";
import { CredentialFailure } from "../credential-contract.js";

type Step = "review" | "rejected" | "deposit" | "confirm" | "revoke" | "granted" | "denied" | "unknown";

/** One private console attempt. Never derive correlation from a capability or wire ID. */
export class VaultAudit {
  readonly attempt: Attempt;
  private readonly requestId = randomUUID();
  private readonly start = performance.now();
  private finished = false;
  caller?: CallerContext;
  engineId?: string;

  constructor(private events: GatewayEvents) {
    this.attempt = new Attempt(events.logger);
  }

  record(step: Step, code?: string, start = this.start, hopRef?: string) {
    // Best-effort revocation may complete after the decision has been recorded.
    if (this.finished && step !== "revoke") return;
    if (step !== "deposit" && step !== "confirm" && step !== "revoke") this.finished = true;
    const denied = step === "rejected";
    const failed = code !== undefined && code !== "VAULT_CONFIRMED";
    this.events.emit("admin.action", {
      ...this.attempt.fields(), hopRef, action: "vault." + step, caller: this.caller, engineId: this.engineId,
      requestId: this.requestId, methodClass: "control", code,
      stage: code === "REAUTH_REQUIRED" ? "auth" : denied ? "policy" : "route",
      outcome: denied ? "denied" : failed ? "error" : "ok",
      latencyMs: Math.max(0, performance.now() - start),
    });
  }

  async measure<T>(step: "deposit" | "confirm" | "revoke", run: () => Promise<T>): Promise<T> {
    const start = performance.now();
    const stepAttempt = this.attempt.snapshot();
    stepAttempt.hopRef = undefined;
    try {
      const result = await stepAttempt.run(run);
      this.record(step, step === "confirm" ? "VAULT_CONFIRMED" : undefined, start, stepAttempt.hopRef);
      return result;
    } catch (error) {
      this.record(step, error instanceof CredentialFailure ? error.code : "VAULT_UNCONFIRMED", start, stepAttempt.hopRef);
      throw error;
    }
  }
}
