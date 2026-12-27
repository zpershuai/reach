import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";

type LivenessFailure = "SESSION_PONG_TIMEOUT" | "SESSION_PING_FAILED" | "SESSION_CLOSE_TIMEOUT";

export interface LivenessOptions {
  intervalMs?: number;
  pongMs?: number;
  closeMs?: number;
}

/** One monitor per upgraded socket. No probe renews application deadlines. */
export class SessionLiveness {
  private timer?: NodeJS.Timeout;
  private pending?: { token: string; sent: number; progress: number };
  private phase: "connecting" | "ready" | "closing" | "stopped" = "connecting";
  private readonly interval: number;
  private readonly budget: number;
  private readonly closeBudget: number;

  constructor(private socket: WebSocket, options: LivenessOptions = {},
              private fail: (code: LivenessFailure) => void) {
    this.interval = options.intervalMs ?? 15_000;
    this.budget = options.pongMs ?? 10_000;
    this.closeBudget = options.closeMs ?? 10_000;
    socket.on("pong", this.pong);
  }

  ready() {
    if (this.phase !== "connecting") return;
    this.phase = "ready";
    this.timer = setTimeout(this.probe, this.interval);
  }

  probe = () => {
    if (this.phase !== "ready" || this.pending) return;
    clearTimeout(this.timer);
    const sent = performance.now();
    const ping = { token: randomUUID(), sent, progress: sent };
    this.pending = ping;
    this.timer = setTimeout(() => {
      if (this.pending === ping) this.trigger("SESSION_PONG_TIMEOUT");
    }, this.budget);
    try {
      this.socket.ping(ping.token, false, (err) => {
        if (err && this.pending === ping) this.trigger("SESSION_PING_FAILED");
      });
    } catch {
      this.trigger("SESSION_PING_FAILED");
    }
  };

  // An Engine Pong may be queued behind an in-flight response on this socket.
  // Progress buys time for the same probe, but never satisfies it.
  replyProgress(): void {
    if (!this.pending) return;
    const now = performance.now();
    if (now - this.pending.progress >= this.budget) return;
    this.pending.progress = now;
    this.timer?.refresh();
  }

  private pong = (payload: Buffer) => {
    if (!this.pending || !payload.equals(Buffer.from(this.pending.token))) return;
    const now = performance.now();
    const elapsed = now - this.pending.sent;
    if (now - this.pending.progress >= this.budget) return this.trigger("SESSION_PONG_TIMEOUT");
    clearTimeout(this.timer);
    this.pending = undefined;
    this.timer = setTimeout(this.probe, Math.max(1, this.interval - elapsed));
  };

  closing() {
    if (this.phase === "closing" || this.phase === "stopped") return;
    this.stop();
    this.phase = "closing";
    this.timer = setTimeout(() => this.trigger("SESSION_CLOSE_TIMEOUT"), this.closeBudget);
  }

  private trigger(code: LivenessFailure) {
    if (this.phase === "stopped") return;
    this.stop();
    this.fail(code);
  }

  stop() {
    this.phase = "stopped";
    clearTimeout(this.timer);
    this.pending = undefined;
    this.socket.off("pong", this.pong);
  }
}
