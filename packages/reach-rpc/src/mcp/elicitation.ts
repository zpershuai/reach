import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { GrantBinding } from "../console-api/oauth.js";
import { z } from "zod";

export type Navigate = (url: string, expiresAt: number, valid: () => boolean) => Promise<boolean>;
// Only installed while dispatching the originating HTTP tools/call.
export const navigation = new AsyncLocalStorage<Navigate>();
const decision = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z.object({}).strict().optional(),
  _meta: z.record(z.unknown()).optional(),
}).strict();
const response = z.union([
  z.object({ jsonrpc: z.literal("2.0"), id: z.string(), result: z.unknown().refine(v => v !== undefined) }).strict(),
  z.object({ jsonrpc: z.literal("2.0"), id: z.string(), error: z.object({ code: z.number().int(), message: z.string() }) }).strict(),
]);

function writeEvent(res: ServerResponse, message: unknown) {
  const frame = "data: " + JSON.stringify(message) + "\n\n";
  if (res.destroyed || res.writableEnded) return false;
  if (res.writableLength + Buffer.byteLength(frame) > 1024 * 1024) {
    res.destroy();
    return false;
  }
  return res.write(frame);
}

/** One in-flight navigation on the POST that owns the tool call. No replay buffer. */
export class UrlExchange {
  private readonly id = randomUUID();
  private complete?: (accepted: boolean) => void;
  private deadline = 0;
  private valid = () => false;
  constructor(private readonly res: ServerResponse, readonly callId: unknown, private readonly owner?: GrantBinding) {}

  private live() {
    try { return !this.res.destroyed && !this.res.writableEnded && Date.now() < this.deadline && this.valid(); }
    catch { return false; }
  }

  ask(url: string, deadline: number, valid: () => boolean): Promise<boolean> {
    this.deadline = deadline;
    this.valid = valid;
    if (!this.live() || this.res.headersSent) return Promise.resolve(false);
    return new Promise(resolve => {
      const cancel = () => this.cancel();
      const timer = setTimeout(cancel, Math.max(1, deadline - Date.now()));
      const check = setInterval(() => { if (!this.live()) cancel(); }, 500);
      this.complete = accepted => {
        this.complete = undefined;
        clearTimeout(timer);
        clearInterval(check);
        this.res.off("close", cancel);
        resolve(accepted);
      };
      this.res.once("close", cancel);
      try {
        this.res.writeHead(200, {
          "content-type": "text/event-stream", "cache-control": "no-store, no-transform", "x-accel-buffering": "no",
        });
        if (!writeEvent(this.res, {
          jsonrpc: "2.0", id: this.id, method: "elicitation/create",
          params: { mode: "url", elicitationId: randomUUID(), url, message: "Open Reach to review one desktop unlock. Enter your password only on the trusted approval page." },
        })) cancel();
      } catch { cancel(); }
    });
  }

  private ownedBy(grant?: GrantBinding): boolean {
    return this.owner?.family === grant?.family && this.owner?.subject === grant?.subject;
  }

  cancelCall(requestId: unknown, grant?: GrantBinding) {
    if (requestId === this.callId && this.ownedBy(grant)) this.cancel();
  }

  reply(body: unknown, grant?: GrantBinding): boolean {
    if (!this.ownedBy(grant)) return false;
    const parsed = response.safeParse(body);
    if (!this.complete || !parsed.success || parsed.data.id !== this.id || !this.live()) return false;
    const result = "result" in parsed.data && decision.safeParse(parsed.data.result);
    this.complete(!!result && result.success && result.data.action === "accept");
    return true;
  }

  cancel() { this.complete?.(false); }

  finish(message?: unknown) {
    this.cancel();
    if (this.res.destroyed || this.res.writableEnded) return;
    try {
      if (!writeEvent(this.res, message ?? {
        jsonrpc: "2.0", id: this.callId, error: { code: -32603, message: "Navigation interrupted" },
      })) this.res.destroy();
      else this.res.end();
    } catch { this.res.destroy(); }
  }
}
