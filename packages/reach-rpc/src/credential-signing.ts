import { createHash, sign, type KeyObject } from "node:crypto";

export interface Binding {
  engineId: string;
  sessionId: string;
  principalId: string;
  policyRevision: number;
  approverId: number;
  authorizationId: string;
  consumerId: string;
  revision: string;
  keyId: string;
  operation: string;
  target: string;
  expiresAt: number;
  challenge: string;
  mode: string;
  useUntil: number;
  retainUntil: number;
}

export function binding(v: Binding): string {
  return JSON.stringify([
    "reach-vault-v1",
    v.engineId,
    v.sessionId,
    v.principalId,
    v.policyRevision,
    v.approverId,
    v.authorizationId,
    v.consumerId,
    v.revision,
    v.keyId,
    v.operation,
    v.target,
    v.expiresAt,
    v.challenge,
    v.mode,
    v.useUntil,
    v.retainUntil,
  ]);
}

export function signCommand(key: KeyObject, method: string, scope: Binding, payload = "") {
  if (key.asymmetricKeyType !== "ed25519") throw new Error("INVALID_SIGNING_KEY");
  const digest = createHash("sha256").update(payload).digest("hex");
  const message = JSON.stringify([method, binding(scope), digest]);
  return { scope, payload, signature: sign(null, Buffer.from(message), key).toString("hex") };
}
