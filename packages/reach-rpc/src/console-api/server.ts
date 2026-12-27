import { VaultAudit } from "./vault-audit.js";
import { SkillError } from "./skills.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { GATEWAY_VERSION } from "../version.js";
import { MCP_VERSION } from "../mcp/version.js";
import type { createMcpHttpHandler } from "../mcp/http.js";
import type { ConsoleConfig } from "./config.js";
import { ConsoleAuth, ConsoleError, type SessionUser } from "./auth.js";
import { AccountRoutes, accountRouteNeedsRecent, isSelfServiceRoute } from "./accounts.js";
import { UserStoreError } from "./users.js";
import { ActivityLog, type ActivityFilters } from "./activity.js";
import type { AuditWriter } from "./audit.js";
import { GatewayEvents } from "./events.js";
import { InvalidJsonError, readJsonBody, PayloadTooLargeError, sendJson } from "./http.js";
import { EngineRegistry, RegistryError, deviceKinds, type RegisteredEngine } from "./registry.js";
import type { ConsoleStore } from "./store.js";
import { serveEvents } from "./sse.js";
import type { OAuthServer } from "./oauth.js";
import { ClientAccess, ClientAccessError } from "./client-access.js";

const name = z.string().trim().min(1).max(64).regex(/^[^\x00-\x1f\x7f]+$/);
const override = z.object({ kind: z.enum(deviceKinds), model: z.string().max(64).regex(/^[^\x00-\x1f\x7f]*$/) }).strict();
const enginePatch = z.object({ displayName: name.optional(), deviceOverride: override.nullable().optional() }).strict();
const settingsPatch = z.object({ retentionDays: z.number().int().min(1).max(365).optional(), theme: z.enum(["light", "dark", "system"]).optional(), heartbeatDisplay: z.boolean().optional() }).strict();
const activityRef = z.string().regex(/^[a-f0-9]{32}$/).optional();
const activityQuery = z.object({
  reference: activityRef, diagnosticId: activityRef, parentId: activityRef, operationRef: activityRef,
  from: z.coerce.number().int().optional(), to: z.coerce.number().int().optional(), engineId: z.string().optional(), clientLabel: z.string().optional(),
  methodClass: z.enum(["read", "write", "exec", "control", "skill"]).optional(), outcome: z.enum(["ok", "error", "denied", "not_ok"]).optional(),
  cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).optional(),
  excludeAuthFailed: z.enum(["1", "true"]).optional(),
});

export function engineView(engine: RegisteredEngine, registry: EngineRegistry, now: number, heartbeatInterval: number): Record<string, unknown> {
  const { tokenDigest: _digest, server: _server, api, retire: _retire, ...registration } = engine;
  const status = api.status();
  return {
    ...registration, session: status, enrollmentStatus: registry.enrollmentStatus(engine.id),
    // A connected Engine stops heartbeating while its session socket is open.
    online: ["ready", "connecting"].includes(String(status.status))
      || engine.lastSeenAt !== null && now - engine.lastSeenAt < heartbeatInterval * 3000,
    effectiveHardware: engine.hardware || engine.deviceOverride ? { ...engine.hardware, ...engine.deviceOverride } : null,
  };
}

export class ConsoleServer {
  constructor(
    private readonly store: ConsoleStore, private readonly config: ConsoleConfig,
    private readonly registry: EngineRegistry, private readonly events: GatewayEvents,
    private readonly audit: AuditWriter, private readonly activity: ActivityLog,
    private readonly auth: ConsoleAuth, private readonly mcp: ReturnType<typeof createMcpHttpHandler>,
    private readonly oauth: OAuthServer,
    private readonly access: ClientAccess,
    private readonly heartbeatInterval: number, private readonly updateEnabled: boolean,
    private readonly now = Date.now,
    private readonly credentials?: import("./credential-policy.js").CredentialPolicy,
    private readonly vault?: import("../credential-coordinator.js").CredentialCoordinator,
  ) { this.accounts = new AccountRoutes(auth, now); }

  private readonly accounts: AccountRoutes;

  private settings(): Record<string, unknown> {
    const result: Record<string, unknown> = { retentionDays: this.config.retentionDays, theme: "system", heartbeatDisplay: true };
    for (const row of this.store.db.prepare("SELECT key,value FROM settings").all()) result[String(row.key)] = JSON.parse(String(row.value));
    return result;
  }

  private engines(): Record<string, unknown>[] {
    return [...this.registry.engines.values()].map(engine => engineView(engine, this.registry, this.now(), this.heartbeatInterval));
  }

  private clients(): Record<string, unknown>[] {
    const active = this.mcp.clients();
    const rows = this.store.db.prepare("SELECT * FROM clients").all();
    for (const client of active) if (!rows.some(row => row.label === client.label && row.type === "mcp-http")) rows.push({ label: client.label, type: "mcp-http", last_seen_at: this.now() });
    return rows.map(row => {
      const counts = this.store.db.prepare(`SELECT count(*) AS calls, coalesce(sum(outcome IN ('error','denied')),0) AS errors
        FROM activity WHERE client_label=? AND client_type=? AND event_type IN ('rpc.finished','rpc.denied') AND ts >= ?`).get(row.label, row.type, this.now() - 86_400_000)!;
      return { label: row.label, type: row.type, verified: false, lastSeenAt: row.last_seen_at,
        activeSessions: row.type === "mcp-http" ? active.find(client => client.label === row.label)?.activeSessions ?? 0 : 0,
        ownedEngines: [...this.registry.engines.values()].filter(engine => {
          const session = engine.api.status() as { status: string; ownerLabel?: string };
          return session.status !== "none" && session.ownerLabel === row.label;
        }).map(engine => engine.id), calls24h: counts.calls, errors24h: counts.errors };
    });
  }

  snapshot(): Record<string, unknown> {
    const now = this.now();
    const clients = this.clients();
    const engines = this.engines();
    const requests = this.store.db.prepare("SELECT count(*) AS n FROM activity WHERE event_type IN ('rpc.finished','rpc.denied') AND ts >= ?").get(now - 60_000)!;
    const errorRate = this.store.db.prepare("SELECT count(*) AS n,coalesce(sum(outcome != 'ok'),0) AS errors FROM activity WHERE event_type IN ('rpc.finished','rpc.denied') AND ts >= ?").get(now - 300_000)!;
    const midnight = new Date(now); midnight.setUTCHours(0, 0, 0, 0);
    const denials = this.store.db.prepare("SELECT count(*) AS n FROM activity WHERE event_type='rpc.denied' AND stage='policy' AND ts >= ?").get(midnight.getTime())!;
    // Keep the legacy strings while new consoles translate the stable codes.
    const warningDetails: Array<{ code: string; message: string; params?: { path: string } }> = [];
    if (!this.audit.storageHealth || !this.registry.storageHealth || !this.activity.storageHealth) {
      warningDetails.push({
        code: "AUDIT_STORAGE_FAILURE", message: `Audit storage failure: ${this.config.dataDir}`,
        params: { path: this.config.dataDir },
      });
    }
    if (!this.config.publicOrigin.startsWith("https:")) {
      warningDetails.push({ code: "INSECURE_HTTP", message: "Console uses HTTP; configure an HTTPS public origin for public access." });
    }
    if (!this.config.trustedProxies.length) {
      warningDetails.push({ code: "NO_TRUSTED_PROXIES", message: "No trusted proxies configured; behind a proxy, per-client rate limiting may share one peer address." });
    }
    if (this.auth.users.adminsWithoutTotp() > 0) {
      warningDetails.push({ code: "ADMIN_WITHOUT_TOTP", message: "An enabled administrator account has no authenticator; enable TOTP in Settings > Account." });
    }
    return { ts: now, eventId: this.events.replay(0).at(-1)?.id ?? 0, clients, engines, settings: this.settings(), activity: this.activity.query({ limit: 100 }).rows,
      gateway: { ...(this.credentials ? { credentialVault: true } : {}), version: GATEWAY_VERSION, mcpVersion: MCP_VERSION, publicOrigin: this.config.publicOrigin, updateEnabled: this.updateEnabled, heartbeatInterval: this.heartbeatInterval, warnings: warningDetails.map(warning => warning.message), warningDetails },
      kpis: { clients: clients.length, registeredEngines: engines.length, onlineEngines: engines.filter(engine => engine.online).length,
        activeMcpSessions: this.mcp.clients().reduce((sum, client) => sum + client.activeSessions, 0), requestsPerMinute: Number(requests.n),
        errorRate5m: Number(errorRate.n) ? Number(errorRate.errors) / Number(errorRate.n) : 0, policyDenialsToday: Number(denials.n) } };
  }

  async handle(url: URL, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = url.pathname.slice("/api/console/".length);
    if (await this.auth.handle(path, request, response)) return;
    response.setHeader("cache-control", "no-store");
    let attempt: VaultAudit | undefined;
    try {
      const mutation = !["GET", "HEAD"].includes(request.method ?? "");
      const recent = mutation && path.startsWith("vault/") || request.method === "DELETE" && path.startsWith("engines/")
        || request.method === "POST" && (path === "engines" || /^engines\/[^/]+\/rotate$/.test(path) || /^clients\/[^/]+\/disconnect$/.test(path)) || request.method === "DELETE" && path.startsWith("oauth/")
        || mutation && (path.startsWith("skills/") || path === "access-clients" || path.startsWith("access-clients/"))
        || accountRouteNeedsRecent(path, request.method ?? "");
      // Deny by default: every mutation, and user management even when reading, needs the admin role.
      const adminOnly = path.startsWith("vault/") || mutation && !isSelfServiceRoute(path) || path === "skills/body" || path === "users" || path.startsWith("users/");
      const authorize = () => {
        const session = this.auth.require(request, mutation, false, adminOnly ? "admin" : "any");
        // Only attribute an attempt after session, CSRF and role checks, including when re-auth is due.
        if (!attempt && this.vault && request.method === "POST" && (path === "vault/lookup" || path === "vault/decision")) {
          attempt = new VaultAudit(this.events);
          attempt.caller = { type: "console", label: session.user.username, verified: true };
        }
        if (recent) this.auth.requireRecent(session);
        return session;
      };
      const session = authorize();
      const actor: SessionUser = session.user;
      const act = (action: string): void => this.auth.action(action, actor);
      // Reading the body yields to other requests; a revocation or demotion meanwhile must stop the write.
      const readBody = async (): Promise<unknown> => {
        const value = await readJsonBody(request);
        authorize();
        return value;
      };
      if (await this.accounts.handle(path, request, response, session, authorize)) {
        if (this.vault && mutation && path.startsWith("users/")) {
          this.vault.invalidate();
          this.mcp.notifyToolsChanged();
        }
        return;
      }
      const method = request.method;
      if (this.vault && path === "vault/pending" && method === "POST") {
        z.object({}).strict().parse(await readBody());
        sendJson(response, 200, { requests: this.vault.inbox(actor.id) });
        return;
      }
      if (this.vault && attempt) {
        const body = await readBody();
        const result = path === "vault/lookup" ? this.vault.review(body, actor.id, attempt) : await this.vault.decide(body, actor.id, attempt);
        if (!result) {
          attempt.record("rejected", "VAULT_REVIEW_UNAVAILABLE");
          sendJson(response, 404, { code: "CREDENTIAL_NOT_FOUND" });
          return;
        }
        if (!("state" in result)) {
          attempt.engineId = result.scope.engineId;
          attempt.record("review");
        }
        sendJson(response, 200, result);
        return;
      }
      if (this.credentials && path === "vault/assignments") {
        if (method === "GET") {
          const approvers = this.store.db
            .prepare("SELECT id,username FROM users WHERE role='admin' AND disabled=0 ORDER BY username")
            .all();
          sendJson(response, 200, { assignments: this.credentials.list(), approvers });
          return;
        }
        if (method === "POST" || method === "DELETE") {
          const body = await readBody();
          if (method === "POST") this.credentials.assign(body);
          else this.credentials.remove(z.object({ id: z.number().int().positive().safe() }).strict().parse(body).id);
          this.vault?.invalidate();
          act(method === "POST" ? "vault.assign" : "vault.remove");
          this.mcp.notifyToolsChanged();
          sendJson(response, 200, { ok: true });
          return;
        }
      }
      if (path === "skills" || path.startsWith("skills/")) {
        authorize();
        const skills = this.access.skills;
        if (method === "GET" && path === "skills") { sendJson(response, 200, skills.snapshot()); return; }
        if (method === "GET" && path === "skills/body") { sendJson(response, 200, skills.body(Object.fromEntries(url.searchParams))); return; }
        if (method === "POST") {
          const body = await readBody();
          let result: unknown = { ok: true };
          switch (path) {
            case "skills/publish": result = skills.publish(body); break;
            case "skills/remove": skills.remove(body); break;
            case "skills/assign": this.access.assignSkill(body); break;
            case "skills/target": this.access.selectSkill(body); break;
            default: throw new SkillError(404, "NOT_FOUND");
          }
          act(path.replace("skills/", "skill."));
          sendJson(response, 200, result);
          return;
        }
      }
      if (method === "GET" && path === "access-clients") { sendJson(response, 200, { clients: this.access.list() }); return; }
      if (method === "POST" && path === "access-clients") {
        const body = z.object({ name, expiresAt: z.number().int(), permissions: z.unknown().optional() }).strict().parse(await readBody());
        const result = this.access.create(body.name, body.expiresAt, body.permissions);
        act(`client.create:${result.client.id}`);
        sendJson(response, 201, result); return;
      }
      const accessRoute = /^access-clients\/([^/]+)(?:\/(rotate|policy|review-global))?$/.exec(path);
      if (accessRoute) {
        const id = decodeURIComponent(accessRoute[1]);
        const action = accessRoute[2];
        if (method === "GET" && !action) { sendJson(response, 200, { client: this.access.get(id) }); return; }
        if (method === "DELETE" && !action) {
          this.access.revoke(id); act(`client.revoke:${id}`);
          sendJson(response, 200, { revoked: id }); return;
        }
        if (method === "POST" && action === "rotate") {
          const body = z.object({ expiresAt: z.number().int() }).strict().parse(await readBody());
          const result = this.access.rotate(id, body.expiresAt);
          act(`client.rotate:${id}`); sendJson(response, 200, result); return;
        }
        if (method === "PATCH" && action === "policy") {
          const body = z.object({ permissions: z.unknown() }).strict().parse(await readBody());
          const client = this.access.setPolicy(id, body.permissions);
          act(`client.policy:${id}`); sendJson(response, 200, { client }); return;
        }
        if (method === "POST" && action === "review-global") {
          z.object({ confirm: z.literal(true) }).strict().parse(await readBody());
          const client = this.access.reviewLegacy(id);
          act(`client.review-global:${id}`); sendJson(response, 200, { client }); return;
        }
      }
      if (method === "GET" && path === "events") { serveEvents(this.events, request, response, () => Boolean(this.auth.session(request))); return; }
      if (method === "GET" && path === "snapshot") { sendJson(response, 200, this.snapshot()); return; }
      if (method === "GET" && (path === "activity" || path === "activity/export")) {
        const filters = activityQuery.parse(Object.fromEntries(url.searchParams)) as ActivityFilters;
        if (path === "activity") sendJson(response, 200, this.activity.query(filters));
        else {
          const format = z.enum(["csv", "jsonl"]).parse(url.searchParams.get("format"));
          await this.activity.export(response, format, filters, this.events, actor.username);
        }
        return;
      }
      if (method === "GET" && path === "engines") { sendJson(response, 200, { engines: this.engines() }); return; }
      if (method === "POST" && path === "engines") {
        const body = z.object({ id: z.string(), displayName: name }).strict().parse(await readBody());
        const result = this.registry.add(body.id, body.displayName);
        act(`engine.add:${body.id}`);
        sendJson(response, 201, { engine: this.engines().find(engine => engine.id === body.id), token: result.token, publicOrigin: this.config.publicOrigin });
        return;
      }
      const engineRoute = /^engines\/([^/]+)(\/rotate)?$/.exec(path);
      if (engineRoute) {
        const id = decodeURIComponent(engineRoute[1]);
        if (method === "PATCH" && !engineRoute[2]) {
          this.registry.update(id, enginePatch.parse(await readBody()));
          act(`engine.update:${id}`);
          sendJson(response, 200, { engine: this.engines().find(engine => engine.id === id) }); return;
        }
        if (method === "POST" && engineRoute[2]) {
          const token = this.registry.rotate(id); act(`engine.rotate:${id}`); sendJson(response, 200, { token }); return;
        }
        if (method === "DELETE" && !engineRoute[2]) {
          this.registry.remove(id);
          this.vault?.invalidate();
          this.mcp.notifyToolsChanged();
          act(`engine.remove:${id}`); sendJson(response, 200, { removed: id }); return;
        }
      }
      if (method === "GET" && path === "clients") { sendJson(response, 200, { clients: this.clients() }); return; }
      const disconnect = /^clients\/([^/]+)\/disconnect$/.exec(path);
      if (method === "POST" && disconnect) {
        const label = decodeURIComponent(disconnect[1]);
        await this.mcp.disconnect(label); act(`client.disconnect:${label}`); sendJson(response, 200, { disconnected: label }); return;
      }
      if (method === "GET" && path === "oauth") { sendJson(response, 200, { clients: this.oauth.clients() }); return; }
      const oauthClient = /^oauth\/([^/]+)$/.exec(path);
      if (method === "DELETE" && oauthClient) {
        const id = decodeURIComponent(oauthClient[1]);
        if (!this.oauth.revoke(id)) { sendJson(response, 404, { error: "Unknown OAuth application", code: "OAUTH_APPLICATION_NOT_FOUND" }); return; }
        act(`oauth.revoke:${id}`); sendJson(response, 200, { revoked: id }); return;
      }
      if (method === "GET" && path === "settings") { sendJson(response, 200, this.settings()); return; }
      if (method === "PATCH" && path === "settings") {
        const settings = settingsPatch.parse(await readBody());
        if (settings.retentionDays !== undefined) this.auth.require(request, true, true, "admin");
        this.store.transaction(() => {
          const upsert = this.store.db.prepare("INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value");
          for (const [key, value] of Object.entries(settings)) upsert.run(key, JSON.stringify(value));
        });
        act("settings.update"); sendJson(response, 200, this.settings()); return;
      }
      sendJson(response, 404, { error: "not found", code: "NOT_FOUND" });
    } catch (error) {
      if (attempt) attempt.record("rejected", error instanceof ConsoleError && error.code === "REAUTH_REQUIRED"
        ? "REAUTH_REQUIRED" : "VAULT_NOT_SENT");
      if (response.headersSent) { response.destroy(); return; }
      if (error instanceof UserStoreError) sendJson(response, error.status, { error: error.message, code: error.code });
      else if (error instanceof ConsoleError) sendJson(response, error.status, { error: error.message, code: error.code, ...(error.retryAfter ? { retryAfter: error.retryAfter } : {}) });
      else if (error instanceof RegistryError) sendJson(response, error.status, { error: error.message, code: error.code });
      else if (error instanceof ClientAccessError || error instanceof SkillError) sendJson(response, error.status, { error: error.message, code: error.code });
      else if (error instanceof PayloadTooLargeError) sendJson(response, 413, { error: "Body exceeds 64 KiB", code: "BODY_TOO_LARGE" });
      else if (error instanceof z.ZodError || error instanceof InvalidJsonError || error instanceof URIError || error instanceof Error && error.message.includes("cursor")) sendJson(response, 400, { error: "Invalid console request", code: "INVALID_REQUEST" });
      else sendJson(response, 500, { error: "Console storage unavailable", code: "STORAGE_UNAVAILABLE" });
    }
  }
}
