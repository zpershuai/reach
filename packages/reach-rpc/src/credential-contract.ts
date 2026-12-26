import { z } from "zod";

export const credentialMethods = [
  "credential.prepare",
  "credential.deposit",
  "credential.invoke",
  "credential.status",
  "credential.revoke",
] as const;
export type CredentialMethod = (typeof credentialMethods)[number];
export const token = z.string().regex(/^[a-f0-9]{64}$/);
const integer = z.number().int().safe().nonnegative();
export const identifier = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[!-~]+$/);
export const target = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[!-~]+$/);
export const scopeSchema = z
  .object({
    engineId: identifier,
    sessionId: identifier,
    principalId: identifier,
    policyRevision: integer,
    approverId: integer.positive(),
    authorizationId: token,
    consumerId: identifier,
    revision: token,
    keyId: token,
    operation: identifier,
    target,
    expiresAt: integer.positive(),
    challenge: z.union([z.literal(""), token]),
    mode: z.enum(["pending", "once", "save", "reuse"]),
    useUntil: integer,
    retainUntil: integer,
  })
  .strict()
  .refine((s) =>
    s.mode === "pending"
      ? !s.challenge && !s.useUntil && !s.retainUntil
      : !!s.challenge &&
        s.useUntil > 0 &&
        s.useUntil <= s.expiresAt &&
        (s.mode === "save" ? s.retainUntil > s.useUntil : !s.retainUntil),
  );
export type Scope = z.infer<typeof scopeSchema>;
export const envelope = z
  .string()
  .min(98)
  .max(8288)
  .regex(/^(?:[a-f0-9]{2})+$/);
export function credentialCommand(method: CredentialMethod) {
  return z
    .object({ scope: scopeSchema, payload: z.string(), signature: z.string().regex(/^[a-f0-9]{128}$/) })
    .strict()
    .refine(({ scope, payload }) => {
      if (method === "credential.prepare")
        return scope.mode === "pending" && (!payload || token.safeParse(payload).success);
      if (method === "credential.deposit")
        return scope.mode !== "pending" && (scope.mode === "reuse" ? token : envelope).safeParse(payload).success;
      return !payload && (method !== "credential.invoke" || scope.mode !== "pending");
    });
}

export const receipt = z
  .object({
    authorizationId: token,
    state: z.enum(["requested", "granted", "claimed", "consumed", "expired", "cancelled", "unknown"]),
    outcome: z.enum(["none", "success", "failure", "unknown"]),
    retention: z.enum(["none", "saved", "failed"]),
  })
  .strict()
  .refine((r) =>
    r.state === "consumed"
      ? r.outcome !== "none" && (r.retention !== "failed" || r.outcome === "failure")
      : r.retention === "none" && r.outcome === (r.state === "unknown" ? "unknown" : "none"),
  );
export type Receipt = z.infer<typeof receipt>;
export const prepared = z
  .object({
    authorizationId: token,
    challenge: token,
    recipient: token,
    canSave: z.boolean(),
    record: z.union([token, z.literal("")]),
  })
  .strict()
  .refine((r) => r.canSave || !r.record);
export function credentialResult(method: CredentialMethod, id: string, data: unknown) {
  if (method === "credential.prepare")
    return z
      .union([z.object({ authorizationId: token, epoch: token }).strict(), prepared])
      .refine((r) => r.authorizationId === id)
      .parse(data);
  return receipt
    .refine(
      (r) =>
        r.authorizationId === id &&
        r.state !== "requested" &&
        (method !== "credential.deposit" || r.state === "granted") &&
        (method !== "credential.revoke" || r.state !== "granted"),
    )
    .parse(data);
}

/** Internal methods are an indivisible extension. Unknown versions stay disabled. */
export function negotiateCredentials(methods: string[], enabled: boolean): string[] {
  const complete = enabled && credentialMethods.every((method) => methods.includes(method));
  return methods.filter(
    (method) => !method.startsWith("credential.") || (complete && credentialMethods.some((m) => method === m)),
  );
}

export const actions = ["request", "status", "cancel", "invoke"] as const;
export type Action = (typeof actions)[number];
export const requestFields = z.object({ consumerId: identifier, operation: identifier, target }).strict();
const byId = z.object({ authorizationId: token }).strict();
export const actionSchemas = {
  request: requestFields,
  status: byId,
  cancel: byId,
  invoke: byId.extend({ handle: token }),
};

// Internal evidence only. Never interpret an Engine-supplied string as a local timer.
export class CredentialFailure extends Error {
  constructor(readonly code: "VAULT_NOT_SENT" | "VAULT_ACK_TIMEOUT" | "VAULT_DEVICE_REJECTED" |
    "VAULT_TRANSPORT_LOST" | "VAULT_INVALID_RECEIPT" | "VAULT_AUTHORITY_LOST" | "VAULT_UNCONFIRMED",
    readonly deadline?: number) {
    super(code);
  }
}
