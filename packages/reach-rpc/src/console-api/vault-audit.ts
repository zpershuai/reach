import { randomUUID } from "node:crypto";
import type { GatewayEvents, CallerContext } from "./events.js";
import { CredentialFailure } from "../credential-contract.js";

type Step = "review" | "rejected" | "deposit" | "confirm" | "revoke" | "granted" | "denied" | "unknown";

/** One private console attempt. Never derive correlation from a capability or wire ID. */
export class VaultAudit {
  private readonly requestId = randomUUID();
  private readonly start = performance.now();
  private finished = false;
  caller?: CallerContext;
  engineId?: string;

  constructor(private events: GatewayEvents) {}

  record(step: Step, code?: string, start = this.start) {
    // Best-effort revocation may complete after the decision has been recorded.
    if (this.finished && step !== "revoke") return;
    if (step !== "deposit" && step !== "confirm" && step !== "revoke") this.finished = true;
    const denied = step === "rejected";
    const failed = code !== undefined && code !== "VAULT_CONFIRMED";
    this.events.emit("admin.action", {
      action: "vault." + step, caller: this.caller, engineId: this.engineId,
      requestId: this.requestId, methodClass: "control", code,
      stage: code === "REAUTH_REQUIRED" ? "auth" : denied ? "policy" : "route",
      outcome: denied ? "denied" : failed ? "error" : "ok",
      latencyMs: Math.max(0, performance.now() - start),
    });
  }

  async measure<T>(step: "deposit" | "confirm" | "revoke", run: () => Promise<T>): Promise<T> {
    const start = performance.now();
    try {
      const result = await run();
      this.record(step, step === "confirm" ? "VAULT_CONFIRMED" : undefined, start);
      return result;
    } catch (error) {
      this.record(step, error instanceof CredentialFailure ? error.code : "VAULT_UNCONFIRMED", start);
      throw error;
    }
  }
}
