import { AsyncLocalStorage } from "node:async_hooks";
import { approvalCard, supportsApp } from "./approval-card.js";
import { navigation, UrlExchange } from "./elicitation.js";
import { logDesktopFailure, logInitialize } from "./elicitation-diagnostics.js";
import { Attempt, currentAttempt, httpFailure } from "./rpc-diagnostics.js";
import { randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { EngineApi } from "./in-process.js";
import { closeOwnedClients, RemoteMcpServer, type OwnedClients } from "./remote-server.js";
import type { GatewayEvents } from "../console-api/events.js";
import { McpNotifications } from "./notifications.js";
import type { ClientAuthorization } from "../client-authorization.js";
import { GatewayHttpError } from "./gateway.js";
import { ConfigurationError } from "../diagnostics.js";

const VERSIONS = ["2025-03-26", "2025-06-18", "2025-11-25"];

function declaresUrl(capabilities: object): boolean {
  const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  return object(capabilities) &&
    object(capabilities.elicitation) && object(capabilities.elicitation.url);
}
export function supportsUrl(version: string, capabilities: object): boolean {
  return version === "2025-11-25" && declaresUrl(capabilities);
}
const MAX_BODY = 64 * 1024;

export interface McpHttpOptions {
  approvalOrigin?: string;
  pendingDesktop?: (principal: string, sessionId: string) => boolean;
  desktopIdleMs?: number;
  authorization?: ClientAuthorization;
  events?: GatewayEvents;
  allowedOrigins?: readonly string[];
  sessionIdleMs?: number;
  responseTimeoutMs?: number;
  maxSessions?: number;
  maxQueue?: number;
  /** Accepts OAuth access tokens alongside the Controller token. */
  oauth?: { verify(authorization: string | undefined): { id: string } | undefined; challenge(invalidToken: boolean): string };
}

interface HttpSession {
  id: string;
  /** Who created the session: "controller", "oauth:<client id>" or "loopback"; later requests must match. */
  principal: string;
  /** Shared Engine ownership for OAuth clients, which open a new MCP session for each tool call. */
  pool?: OwnerPool;
  retireReason?: "delete" | "idle" | "shutdown" | "console";
  version: string;
  initializeDiagnosticId: string;
  urlDeclared: boolean;
  urlCapable: boolean;
  appCapable: boolean;
  server: RemoteMcpServer;
  pending?: UrlExchange;
  tail: Promise<unknown>;
  queued: number;
  reading: number;
  cleanupTask?: Promise<void>;
  lastUsed: number;
  notifications: McpNotifications;
}

interface OwnerPool {
  principal: string;
  /** Latest ingress label, so console disconnects also end ownership kept through idle grace. */
  label: string;
  clients: OwnedClients;
  sessions: number;
  timer?: ReturnType<typeof setTimeout>;
  closing?: Promise<void>;
}

class HttpError extends Error {
  public constructor(public readonly status: number, message: string, public readonly code = -32600) { super(message); }
}

function json(response: ServerResponse, status: number, body?: unknown): void {
  if (response.destroyed || response.writableEnded) return;
  const a = currentAttempt();
  if (a && status >= 400) {
    const data = httpFailure(a,status);
    if (body && typeof body === "object" && "error" in body && body.error && typeof body.error === "object")
      Object.assign(body.error,{data});
    a.log("response");
  }
  if (body === undefined) { response.writeHead(status); response.end(); return; }
  const text = JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  response.end(text);
}

function rpcError(code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id: null, error: { code, message } };
}

function isRequest(value: unknown): value is Record<string, unknown> & { method: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const request = value as Record<string, unknown>;
  return request.jsonrpc === "2.0" && typeof request.method === "string" && !("error" in request || "result" in request)
    && (request.id === undefined || typeof request.id === "string" || typeof request.id === "number")
    && (request.params === undefined || (typeof request.params === "object" && request.params !== null && !Array.isArray(request.params)));
}

function readBody(request: IncomingMessage, deadline: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => fail(new HttpError(408, "MCP request body timed out")), Math.max(1, deadline - Date.now()));

    function detach(): void {
      clearTimeout(timer);
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("error", onError);
      request.off("aborted", onError);
    }

    function fail(error: HttpError): void {
      detach();
      // Drain without retaining the body, so chunked overflow can receive 413.
      request.resume();
      reject(error);
    }

    function onData(chunk: Buffer): void {
      size += chunk.length;
      if (size > MAX_BODY) { fail(new HttpError(413, "MCP body exceeds 64 KiB")); return; }
      chunks.push(chunk);
    }

    function onEnd(): void {
      detach();
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch { reject(new HttpError(400, "Invalid JSON", -32700)); }
    }

    function onError(): void {
      fail(new HttpError(400, "MCP request body interrupted"));
    }

    if (Number(request.headers["content-length"] ?? 0) > MAX_BODY) { fail(new HttpError(413, "MCP body exceeds 64 KiB")); return; }
    request.on("data", onData);
    request.once("end", onEnd);
    request.once("error", onError);
    request.once("aborted", onError);
  });
}

function bounded<T>(work: Promise<T>, deadline: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new HttpError(408, "MCP response budget exceeded; re-read before repeating a write")), Math.max(1, deadline - Date.now()));
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

export function createMcpHttpHandler(engines: ReadonlyMap<string, EngineApi>, controllerToken?: string, options: McpHttpOptions = {}, isLoopback: () => boolean = () => false): {
  handle(request: IncomingMessage, response: ServerResponse): Promise<void>;
  shutdown(): void;
  disconnect(label: string): Promise<void>;
  retirePrincipal(principal: string): Promise<void>;
  clients(): Array<{ label: string; activeSessions: number }>;
  notifyToolsChanged(): void;
} {
  const output = new AsyncLocalStorage<Record<string, unknown>[]>();
  const idleMs = options.sessionIdleMs ?? 300_000;
  const budgetMs = options.responseTimeoutMs ?? 25_000;
  const maxSessions = options.maxSessions ?? 128;
  const maxQueue = options.maxQueue ?? 16;
  for (const value of [idleMs, budgetMs, maxSessions, maxQueue]) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new ConfigurationError("MCP limits must be positive safe integers");
  }
  const idleExpired = (session: HttpSession) => {
    const elapsed = Date.now() - session.lastUsed;
    return elapsed >= idleMs &&
      (elapsed >= (options.desktopIdleMs ?? idleMs) || !options.pendingDesktop?.(session.principal, session.id));
  };
  const sessions = new Map<string, HttpSession>();
  const retired = new Set<HttpSession>();
  const fixedLimit = Math.max(1, Math.floor(maxSessions / 2));

  // Fixed credentials own independent Engine sessions, so evicting them could stop a running task.
  function checkFixedLimit(principal: string): void {
    let count = 0;
    for (const group of [sessions.values(), retired]) {
      for (const session of group) {
        if (session.principal === principal && ++count >= fixedLimit) {
          throw new HttpError(503, "MCP session limit reached for this client");
        }
      }
    }
  }
  const pools = new Map<string, OwnerPool>();
  let stopped = false;

  function attachPool(principal: string, label: string): OwnerPool {
    let pool = pools.get(principal);
    if (!pool) { pool = { principal, label, clients: new Map(), sessions: 0 }; pools.set(principal, pool); }
    pool.label = label;
    if (pool.timer) { clearTimeout(pool.timer); pool.timer = undefined; }
    pool.sessions++;
    return pool;
  }

  /** Closes a pool's Engine sessions once no MCP session has used it for the idle TTL. */
  function closePool(pool: OwnerPool): Promise<void> {
    pool.timer = undefined;
    pool.closing ??= closeOwnedClients(pool.clients, Date.now() + budgetMs).then(() => {
      if (!pool.sessions && !pool.clients.size && pools.get(pool.principal) === pool) pools.delete(pool.principal);
    }, () => {
      // Failed cleanup stays owned and is retried, as for retired sessions.
      if (!pool.sessions && !pool.timer) pool.timer = setTimeout(() => void closePool(pool), Math.min(idleMs, 5000));
      pool.timer?.unref();
    }).finally(() => { pool.closing = undefined; });
    return pool.closing;
  }

  /** Idle expiry keeps ownership for one more TTL; ChatGPT starts a fresh MCP session for later calls. */
  function releasePool(pool: OwnerPool, graceful: boolean): Promise<void> {
    pool.sessions--;
    if (pool.sessions > 0) return Promise.resolve();
    if (stopped || !graceful) return closePool(pool);
    pool.timer = setTimeout(() => void closePool(pool), idleMs);
    pool.timer.unref();
    return Promise.resolve();
  }

  function enqueue<T>(session: HttpSession, work: () => Promise<T>): Promise<T> {
    session.queued++;
    const result = session.tail.then(work).finally(() => { session.queued--; session.lastUsed = Date.now(); });
    session.tail = result.catch(() => undefined);
    return result;
  }

  async function cleanup(session: HttpSession, deadline: number): Promise<void> {
    session.server.deadlineAt = deadline;
    if (session.pool) {
      const pool = session.pool;
      session.pool = undefined;
      await releasePool(pool, session.retireReason === "idle");
    } else await session.server.shutdown();
    retired.delete(session);
  }

  function scheduleCleanup(session: HttpSession, deadline: number): Promise<void> {
    if (session.cleanupTask) return session.cleanupTask;
    const task = enqueue(session, () => cleanup(session, deadline));
    session.cleanupTask = task;
    void task.finally(() => { session.cleanupTask = undefined; }).catch(() => undefined);
    return task;
  }

  function retire(session: HttpSession, deadline = Date.now() + budgetMs, reason: "delete" | "idle" | "shutdown" | "console" = "idle"): Promise<void> {
    if (sessions.has(session.id)) options.events?.emit("client.disconnected", { caller: session.server.caller, reason });
    sessions.delete(session.id);
    session.pending?.cancel();
    session.notifications.close();
    session.retireReason ??= reason;
    retired.add(session);
    return scheduleCleanup(session, deadline);
  }

  // Only pooled OAuth transports can be recycled without closing Engine sessions.
  // Prefer this client's oldest idle transport. A new principal may also take a
  // spare slot from a pool with multiple sessions, never another client's last one.
  function idleTransport(principal: string): HttpSession | undefined {
    let own: HttpSession | undefined;
    let spare: HttpSession | undefined;
    // pool.sessions includes retired transports awaiting cleanup.
    const live = new Map<string, number>();
    for (const { principal: id } of sessions.values()) live.set(id, (live.get(id) ?? 0) + 1);
    for (const session of sessions.values()) {
      if (!session.pool || session.queued || session.reading || session.pending || session.notifications.attached
        || options.pendingDesktop?.(session.principal, session.id)) continue;
      if (session.principal === principal) {
        if (!own || session.lastUsed < own.lastUsed) own = session;
      } else if (!live.has(principal) && live.get(session.principal)! > 1 && (!spare || session.lastUsed < spare.lastUsed)) spare = session;
    }
    return own ?? spare;
  }

  function requireActive(session: HttpSession): void {
    if (sessions.get(session.id) !== session) throw new HttpError(404, "Unknown or expired MCP session");
  }

  const sweep = setInterval(() => {
    for (const session of sessions.values()) {
      if (!session.queued && !session.reading && idleExpired(session)) {
        void retire(session).catch(() => undefined);
      }
    }
    for (const session of retired) {
      if (!session.queued) void scheduleCleanup(session, Date.now() + budgetMs).catch(() => undefined);
    }
  }, Math.max(1, Math.min(1000, Math.floor(idleMs / 2))));
  sweep.unref();

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const parent = currentAttempt();
    if (!parent) return new Attempt().run(()=>handle(request,response));
    response.setHeader("X-Reach-Diagnostic-Id",parent.id);
    const children: Attempt[] = [];
    let completed = 0;
    const deadline = Date.now() + budgetMs;
    let readingSession: HttpSession | undefined;
    let reserved = false;
    let stream: UrlExchange | undefined;

    function releaseReadPin(): void {
      if (!readingSession) return;
      readingSession.reading--;
      readingSession.lastUsed = Date.now();
      readingSession = undefined;
    }

    try {
      if (stopped) throw new HttpError(503, "Gateway is shutting down");
      const authorization = request.headers.authorization;
      const actual = Buffer.from(authorization ?? "");
      const expected = controllerToken ? Buffer.from(`Bearer ${controllerToken}`) : undefined;
      const controller = expected !== undefined && actual.length === expected.length && timingSafeEqual(actual, expected);
      const oauthClient = controller ? undefined : options.oauth?.verify(authorization);
      const verified = options.authorization?.authenticate(authorization, isLoopback());
      if (options.authorization ? !verified : !controller && !oauthClient && (controllerToken || !isLoopback())) {
        // The challenge lets OAuth clients such as ChatGPT discover the authorization server.
        if (options.oauth) response.setHeader("www-authenticate", options.oauth.challenge(authorization !== undefined));
        throw new HttpError(401, controllerToken ? "unauthorized" : "MCP requires authentication on non-loopback listeners");
      }
      // Refreshed OAuth tokens keep the client id, so a session survives token rotation but not another client.
      const principal = verified?.id ?? (controller ? "controller" : oauthClient ? `oauth:${oauthClient.id}` : "loopback");
      const authorizedEngines = options.authorization ? options.authorization.engines(engines, principal) : engines;
      const origin = request.headers.origin;
      if (origin !== undefined && !options.allowedOrigins?.includes(origin)) throw new HttpError(403, "Origin is not allowed");
      if (!["POST", "GET", "DELETE"].includes(request.method ?? "")) { response.setHeader("allow", "POST, GET, DELETE"); json(response, 405); return; }
      const sessionId = request.headers["mcp-session-id"];
      let session = typeof sessionId === "string" ? sessions.get(sessionId) : undefined;
      // Another principal's session is reported as unknown so its existence is not revealed.
      if (session && session.principal !== principal) session = undefined;
      if (session && !session.queued && !session.reading && idleExpired(session)) {
        void retire(session).catch(() => undefined);
        session = undefined;
      }
      if (sessionId !== undefined && !session) throw new HttpError(404, "Unknown or expired MCP session");
      const version = request.headers["mcp-protocol-version"];
      if (version !== undefined && (typeof version !== "string" || !VERSIONS.includes(version) || (session && version !== session.version))) throw new HttpError(400, "Unsupported MCP-Protocol-Version");
      if (request.method === "GET") {
        if (!session) throw new HttpError(400, "Mcp-Session-Id is required");
        if (!(request.headers.accept ?? "").split(",").some(value => value.trim().split(";")[0] === "text/event-stream")) throw new HttpError(406, "Accept must include text/event-stream");
        const current = session;
        current.lastUsed = Date.now();
        current.notifications.attach(response, () => sessions.get(current.id) === current &&
          (!verified || options.authorization!.valid(verified)) && (!oauthClient || options.oauth?.verify(authorization)?.id === oauthClient.id));
        return;
      }
      if (request.method === "DELETE") {
        if (!session) throw new HttpError(400, "Mcp-Session-Id is required");
        await bounded(retire(session, deadline, "delete"), deadline);
        json(response, 200);
        return;
      }
      if (request.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") throw new HttpError(415, "Content-Type must be application/json");
      const accept = request.headers.accept ?? "";
      const accepted = accept.split(",").map((value) => value.split(";")[0].trim());
      if (!accepted.includes("application/json") || !accepted.includes("text/event-stream")) throw new HttpError(406, "Accept must include application/json and text/event-stream");
      if (session) {
        const load = session.reading + session.queued;
        reserved = load >= maxQueue;
        if (reserved && (!session.pending || load > maxQueue)) throw new HttpError(429, "MCP session queue is full");
        session.reading++;
        readingSession = session;
      }
      const body = await readBody(request, deadline);
      if (stopped) throw new HttpError(503, "Gateway is shutting down");
      if (session) requireActive(session);
      // No await until enqueue increments queued: idle sweeping cannot interleave
      // with this synchronous handoff. releaseReadPin also refreshes lastUsed.
      releaseReadPin();
      const batch = Array.isArray(body);
      // Control traffic must not queue behind the call waiting for this client.
      if (session?.pending && !batch && body && typeof body === "object") {
        if (verified && !options.authorization!.valid(verified)) throw new HttpError(401, "Unauthorized");
        if (!("method" in body)) {
          if (!session.pending.reply(body, verified?.grant)) throw new HttpError(400, "Invalid response");
          return json(response, 202);
        }
        if (body.method === "ping" || body.method === "notifications/cancelled") {
          if (!isRequest(body) || (body.method === "ping") !== (body.id !== undefined))
            throw new HttpError(400, "Invalid control message");
          if (body.method === "ping") return json(response, 200, { jsonrpc: "2.0", id: body.id, result: {} });
          const params = body.params as { requestId?: unknown; reason?: unknown } | undefined;
          if ((typeof params?.requestId !== "number" && typeof params?.requestId !== "string") ||
              (params.reason !== undefined && typeof params.reason !== "string"))
            throw new HttpError(400, "Invalid cancellation");
          session.pending.cancelCall(params.requestId, verified?.grant);
          return json(response, 202);
        }
      }
      if (reserved) throw new HttpError(429, "MCP session queue is full");
      const messages: unknown[] = batch ? body : [body];
      if (!messages.length || messages.length > 64 || !messages.every(isRequest)) { json(response, 400, rpcError(-32600, "Invalid Request")); return; }
      const requests = messages as Array<Record<string, unknown> & { method: string }>;
      if (requests.some((message) => message.method.startsWith("notifications/") !== (message.id === undefined))) {
        json(response, 400, rpcError(-32600, "Requests require an id; notifications must omit it"));
        return;
      }
      if (!session) {
        const init = requests[0];
        if (batch || init.method !== "initialize" || init.id === undefined) throw new HttpError(400, "Initialize first; Mcp-Session-Id is required for later requests");
        const params = init.params as Record<string, unknown> | undefined;
        const client = params?.clientInfo as Record<string, unknown> | undefined;
        if (typeof params?.protocolVersion !== "string" || !params.capabilities || typeof params.capabilities !== "object" || Array.isArray(params.capabilities)
          || !client || typeof client.name !== "string" || typeof client.version !== "string") throw new HttpError(400, "Invalid initialize parameters");
        const fixed = controller || verified?.kind === "delegated";
        if (fixed) checkFixedLimit(principal);
        if (sessions.size + retired.size >= maxSessions) {
          if (verified && !options.authorization!.valid(verified)) throw new HttpError(401, "Unauthorized");
          const idle = idleTransport(principal);
          if (idle) {
            await bounded(retire(idle, deadline), deadline);
            if (fixed) checkFixedLimit(principal);
          }
          if (stopped || sessions.size + retired.size >= maxSessions) throw new HttpError(503, "MCP session limit reached");
        }
        const negotiated = VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS.at(-1)!;
        const card = supportsApp(params.capabilities) ? approvalCard(options.approvalOrigin) : undefined;
        const id = randomUUID();
        const clientLabel = `${client.name} ${client.version}`.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 64).trim() || "MCP client";
        const pool = oauthClient ? attachPool(principal, clientLabel) : undefined;
        session = { id, principal, pool, version: negotiated, initializeDiagnosticId: parent.id,
          appCapable: !!card, urlDeclared: declaresUrl(params.capabilities), urlCapable: supportsUrl(negotiated, params.capabilities),
          server: new RemoteMcpServer(authorizedEngines, (message) => output.getStore()!.push(message), negotiated, clientLabel, id, pool?.clients,
            verified ? method => options.authorization!.canMethod(principal, method) : undefined, verified?.id, card),
          tail: Promise.resolve(), queued: 0, reading: 0, lastUsed: Date.now(), notifications: new McpNotifications() };
        sessions.set(session.id, session);
        logInitialize(parent, client.name, VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : "other",
          negotiated, session.urlDeclared, session.urlCapable, session.appCapable);
        options.events?.emit("client.connected", { caller: session.server.caller });
        response.setHeader("mcp-session-id", session.id);
      } else {
        if (requests.some((message) => message.method === "initialize")) throw new HttpError(400, "MCP session is already initialized");
        if (batch && session.version !== "2025-03-26") throw new HttpError(400, "Batching requires MCP 2025-03-26");
      }
      if (session.reading + session.queued >= maxQueue) throw new HttpError(429, "MCP session queue is full");
      const current = session;
      for (const _ of requests) children.push(batch ? new Attempt(parent.sink,parent.id) : parent);
      const dispatch = async (): Promise<Record<string, unknown>[]> => {
        requireActive(current);
        const messages: Record<string, unknown>[] = [];
        current.server.deadlineAt = Math.floor(deadline - Math.min(100, budgetMs / 10));
        for (const [index,message] of requests.entries()) {
          const child = children[index];
          requireActive(current);
          if (parent.expired || children[index - 1]?.expired || Date.now() >= current.server.deadlineAt) throw new HttpError(408, "MCP response budget exceeded before dispatch");
          if (!current.server.initialized && message.method !== "notifications/initialized" && message.method !== "initialize" && message.method !== "ping") throw new HttpError(400, "Send notifications/initialized before using tools");
          if (verified && verified.kind !== "owner" && message.method === "tools/call") {
            const parameters = message.params as { arguments?: { deviceId?: unknown } } | undefined;
            const deviceId = parameters?.arguments?.deviceId;
            if (typeof deviceId === "string" && !authorizedEngines.has(deviceId)) throw new HttpError(404, "unknown or unauthorized engine");
          }
          await child.run(async () => {
            const receive = () => output.run(messages, () => current.server.receive(message));
            if (!current.appCapable && current.urlCapable && message.method === "tools/call") {
              await navigation.run(async (url, expiry, valid) => {
                if (stream || parent.expired || response.destroyed || response.writableEnded) return false;
                const exchange = new UrlExchange(response, message.id, verified?.grant);
                stream = current.pending = exchange;
                try {
                  return await exchange.ask(url, Math.min(expiry, current.server.deadlineAt),
                    () => sessions.get(current.id) === current && !parent.expired && valid());
                } finally {
                  if (current.pending === exchange) current.pending = undefined;
                }
              }, receive);
            } else await receive();
            if (message.method === "tools/call") logDesktopFailure(child, message.params, current);
            // Validation and grant failures can finish before the forwarder.
            if (message.method === "tools/call" && !child.terminal && child.evidence) {
              const denied = ["rejected", "not_sent"].includes(child.evidence.execution);
              child.observation = denied ? "denied" : "error";
              child.log("terminal");
              options.events?.emit(denied ? "rpc.denied" : "rpc.finished", {
                caller: current.server.caller, method: child.auditMethod, engineId: child.engineId,
                code: child.evidence.code, outcome: child.observation,
                latencyMs: Math.round(performance.now() - child.started),
              });
            }
          });
          completed++;
          if (batch && !child.terminal) child.log("terminal");
          if (current.server.initialized) current.notifications.ready();
        }
        return messages.filter((message) => "id" in message).slice();
      };
      const replies = await bounded(enqueue(current, () => verified ? options.authorization!.run(verified, dispatch) : dispatch()), deadline);
      if (stream && response.headersSent) stream.finish(replies[0]);
      else if (!replies.length) json(response, 202);
      else json(response, 200, batch ? replies : replies[0]);
    } catch (cause) {
      const status = cause instanceof HttpError || cause instanceof GatewayHttpError ? cause.status : 503;
      if (stream && response.headersSent) {
        if (status === 408) parent.expired = true;
        httpFailure(parent, status);
        parent.log("response");
        stream.finish();
        return;
      }
      if (status === 408 || status === 413) response.setHeader("connection", "close");
      let message = cause instanceof HttpError ? cause.message : "MCP request failed";
      if (status === 408) {
        parent.expired = true;
        const partial = completed > 0 || children.some(child => child.attempted);
        for (const child of children.slice(completed)) {
          child.expired = true;
          if (child === parent) continue;
          const snapshot = child.snapshot();
          if (!snapshot.evidence) httpFailure(snapshot, 408);
          snapshot.log("response");
        }
        const timeout = parent.snapshot();
        if (partial) {
          timeout.record("DEADLINE_EXCEEDED", "response", "unknown");
          message = "MCP response budget exceeded. Work may have completed. Inspect the reference before continuing. Do not replay.";
        }
        timeout.run(() => json(response, status, rpcError(cause instanceof HttpError ? cause.code : -32603, message)));
        return;
      }
      json(response, status, rpcError(cause instanceof HttpError ? cause.code : -32603, message));
    } finally {
      releaseReadPin();
    }
  }

  return {
    handle,
    notifyToolsChanged: () => { for (const session of sessions.values()) session.notifications.toolsChanged(); },
    retirePrincipal: async principal => {
      const tasks = [...sessions.values()].filter(session => session.principal === principal)
        .map(session => retire(session, Date.now() + budgetMs, "console"));
      for (const pool of pools.values()) {
        if (pool.principal === principal && !pool.sessions) {
          if (pool.timer) clearTimeout(pool.timer);
          tasks.push(closePool(pool));
        }
      }
      const results = await Promise.allSettled(tasks);
      if (results.some(result => result.status === "rejected")) throw new Error("Principal session cleanup requires retry");
    },
    disconnect: async label => {
      await Promise.all([...sessions.values()].filter(session => session.server.caller.label === label)
        .map(session => retire(session, Date.now() + budgetMs, "console")));
      await Promise.all([...pools.values()].filter(pool => pool.label === label && !pool.sessions)
        .map(pool => { if (pool.timer) clearTimeout(pool.timer); return closePool(pool); }));
    },
    clients: () => {
      const counts = new Map<string, number>();
      for (const session of sessions.values()) counts.set(session.server.caller.label, (counts.get(session.server.caller.label) ?? 0) + 1);
      return [...counts].map(([label, activeSessions]) => ({ label, activeSessions }));
    },
    shutdown: () => {
      stopped = true;
      clearInterval(sweep);
      for (const session of sessions.values()) void retire(session, Date.now() + budgetMs, "shutdown").catch(() => undefined);
      for (const session of retired) void scheduleCleanup(session, Date.now() + budgetMs).catch(() => undefined);
      for (const pool of pools.values()) if (!pool.sessions) { if (pool.timer) clearTimeout(pool.timer); void closePool(pool); }
    },
  };
}
