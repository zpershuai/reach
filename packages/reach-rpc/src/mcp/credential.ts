import { z } from "zod";
import { type Action, receipt, token } from "../credential-contract.js";
import { Attempt, currentAttempt } from "./rpc-diagnostics.js";
import { toolError, toolText } from "./result.js";

// Recheck the Gateway boundary before serializing any external reply.
const error = z
  .object({
    error: z.enum([
      "INVALID_PARAMS",
      "PERMISSION_DENIED",
      "CREDENTIAL_UNAVAILABLE",
      "CREDENTIAL_NOT_FOUND",
      "CREDENTIAL_LIMIT",
    ]),
  })
  .strict();
const base = z.object({ authorizationId: token, expiresAt: z.number().int().positive().safe() }).strict();
const request = base.extend({
  state: z.literal("requested"),
  approvalUrl: z
    .string()
    .max(2048)
    .regex(/^https:\/\/[a-zA-Z0-9.\[\]:-]+\/console\/#vault\/[0-9a-f]{64}$/),
});
const desktopRequest = z.union([
  base.extend({ state: z.literal("requested"), approvalDelivery: z.literal("elicitation") }),
  base.extend({
    state: z.literal("requested"),
    approvalDelivery: z.literal("console"),
    approvalsUrl: z.string().max(2048).regex(/^https:\/\/[a-zA-Z0-9.\[\]:-]+\/console\/approvals$/),
  }),
]);
const status = z.union([
  base.extend({
    state: z.enum([
      "requested",
      "depositing",
      "denied",
      "invoking",
      "cancelling",
      "claimed",
      "cancelled",
      "expired",
      "unknown",
    ]),
  }),
  base.extend({ state: z.literal("granted"), handle: token }),
  base
    .extend({
      state: z.literal("consumed"),
      outcome: z.enum(["success", "failure", "unknown"]),
      retention: z.enum(["none", "saved", "failed"]),
    })
    .refine(({ expiresAt: _, ...r }) => receipt.safeParse(r).success),
]);

export function credentialReply(action: Action, params: Record<string, unknown>, value: unknown, cardDevice?: string): Record<string, unknown> {
  const failed = error.safeParse(value);
  if (failed.success) return toolError(failed.data.error);
  const desktop = params.consumerId === "desktop" && params.operation === "unlock";
  const parsed = (action === "request" ? (desktop ? desktopRequest : request) : status).safeParse(value);
  if (
    !parsed.success ||
    (action !== "request" && parsed.data.authorizationId !== params.authorizationId) ||
    (action !== "status" && "handle" in parsed.data)
  )
    return toolError("CREDENTIAL_UNAVAILABLE");
  if (cardDevice && "approvalDelivery" in parsed.data && parsed.data.approvalDelivery === "console") {
    return {
      ...toolText({ authorizationId: parsed.data.authorizationId, state: parsed.data.state, expiresAt: parsed.data.expiresAt, approvalDelivery: "app" }),
      structuredContent: { approvalDelivery: "app", deviceId: cardDevice, expiresAt: parsed.data.expiresAt },
    };
  }
  const result = toolText(parsed.data);
  const receipt = parsed.data;
  const uncertain = receipt.state === "unknown" || ("outcome" in receipt && receipt.outcome === "unknown");
  const failedUse = "outcome" in receipt && receipt.outcome === "failure";
  if (uncertain || failedUse) {
    const a = currentAttempt() ?? new Attempt();
    a.method = "credential." + action;
    const d = a.record(uncertain ? "OPERATION_UNKNOWN":"OPERATION_FAILED","credential",uncertain?"unknown":"failed");
    result._meta = { "reach/diagnostic": d };
  }
  return result;
}

export { actions, actionSchemas } from "../credential-contract.js";
