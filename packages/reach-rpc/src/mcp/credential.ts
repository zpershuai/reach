import { z } from "zod";
import { type Action, receipt, token } from "../credential-contract.js";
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

export function credentialReply(action: Action, params: Record<string, unknown>, value: unknown) {
  const failed = error.safeParse(value);
  if (failed.success) return toolError(failed.data.error);
  const parsed = (action === "request" ? request : status).safeParse(value);
  if (
    !parsed.success ||
    (action !== "request" && parsed.data.authorizationId !== params.authorizationId) ||
    (action !== "status" && "handle" in parsed.data)
  )
    return toolError("CREDENTIAL_UNAVAILABLE");
  return toolText(parsed.data);
}

export { actions, actionSchemas } from "../credential-contract.js";
