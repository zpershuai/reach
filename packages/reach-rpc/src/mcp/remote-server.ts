import { currentAttempt } from "./rpc-diagnostics.js";
import { credentialReply } from "./credential.js";
import { actions, actionSchemas } from "../credential-contract.js";
import { GatewayHttpError, SessionReplacedError } from "./gateway.js";
import { InProcessGatewayClient, type EngineApi } from "./in-process.js";
import { ApprovalProtocol, type ApprovalCard } from "./approval-card.js";
import type { McpProtocol } from "./protocol.js";
import { GrantAwareInvoker } from "./invoker.js";
import { toolError, toolText } from "./result.js";
import { credentialTools, deviceTools, staticDeviceScopedTools } from "./tools.js";
import { MCP_VERSION } from "./version.js";
import type { CallerContext } from "../console-api/events.js";

const skillNames = new Map([["skill.list", "list_skills"], ["skill.get", "get_skill"], ["skill.read_file", "read_skill_file"]]);
const METHODS: Record<string, string> = {
  ...Object.fromEntries([...skillNames].map(([method, name]) => [name, method])),
  process_run: "process.run", process_status: "process.status", process_logs: "process.logs", process_stop: "process.stop", process_list: "process.list",
  fs_read: "fs.read", fs_write: "fs.write", fs_edit: "fs.edit", fs_list: "fs.list",
  fs_glob: "fs.glob", fs_stat: "fs.stat", fs_grep: "fs.grep",
};

/** Engine ownership keyed by deviceId; one MCP session's own, or shared by every session of one OAuth client. */
export type OwnedClients = Map<string, InProcessGatewayClient>;

/** Closes every owned Engine session, keeping failed ones for a later retry. */
export async function closeOwnedClients(clients: OwnedClients, deadlineAt: number): Promise<void> {
  const failures: unknown[] = [];
  for (const [id, client] of clients) {
    client.deadlineAt = deadlineAt;
    try { await client.close(); clients.delete(id); }
    catch (cause) {
      if (cause instanceof SessionReplacedError) clients.delete(id);
      else failures.push(cause);
    }
  }
  if (failures.length) throw new AggregateError(failures, "Owned Engine sessions are still closing");
}

export class RemoteMcpServer {
  private selectedId: string | undefined;
  public deadlineAt = 0;
  private readonly protocol: McpProtocol;
  private readonly invoker = new GrantAwareInvoker(async () => {}, () => false);
  public readonly caller: CallerContext;
  public get initialized(): boolean { return this.protocol.acknowledged; }
  public receive(value: unknown): Promise<void> { return this.protocol.receive(value); }

  public constructor(private readonly engines: ReadonlyMap<string, EngineApi>, send: (message: Record<string, unknown>) => void, protocolVersion: string, clientLabel = "MCP client", mcpSessionId?: string,
    private readonly clients: OwnedClients = new Map(), private readonly canMethod?: (method: string) => boolean, principalId?: string, private readonly card?: ApprovalCard) {
    this.caller = { type: "mcp-http", label: clientLabel, verified: false, mcpSessionId, ...(principalId ? { principalId } : {}) };
    this.protocol = new ApprovalProtocol(() => this.card && this.canMethod?.("credential.request") ? this.card : undefined, send, () => this.listTools(), params => this.callTool(params), undefined, {
      protocolVersion, listChanged: true, http: true,
      instructionsPrefix: "Use list_devices, then list_workspaces with deviceId to discover workspace names before file or process operations. If connecting, poll device_status after retryAfterMs, then call list_workspaces again. Use workspaces for file operations and processWorkspaces for process execution. Read revision before overwrite/edit and pass ifMatch. After any write timeout, re-read before another write. Use process_status with the same launchId and owned session after an uncertain launch. Close owned sessions when finished. ",
    });
  }

  private listTools(): readonly Record<string, unknown>[] {
    const tools: Record<string, unknown>[] = [...deviceTools(), ...staticDeviceScopedTools()].map((tool) => ({ ...tool, name: skillNames.get(String(tool.name)) ?? (tool.name as string).replaceAll(".", "_") }));
    for (const tool of tools) {
      if (tool.name === "list_devices") tool.description = "List this Gateway's registered Reach Engine devices, last heartbeat times, and reported versions. A last reported version does not prove the device is online.";
      if (tool.name === "pick_device") tool.description = "Connect to a Reach Engine without waiting for it to wake up. When connecting, wait retryAfterMs and poll device_status. ENGINE_BUSY means another controller owns it.";

    }
    const permitted = tools.filter(tool => {
      const method = METHODS[String(tool.name)];
      return !method || !this.canMethod || this.canMethod(method);
    });
    if (this.canMethod?.("credential.request")) {
      for (const tool of credentialTools(true)) {
        const name = String(tool.name).replace(".", "_");
        const ui = this.card && name === "credential_request" ? { _meta: { ui: { resourceUri: this.card.uri } } } : {};
        permitted.push({ ...tool, name, ...ui });
      }
    }
    return [...permitted, {
      name: "device_status", description: "Observe a device connection without opening or canceling its session. Poll after retryAfterMs when connecting.",
      inputSchema: { type: "object", properties: { deviceId: { type: "string" } }, required: ["deviceId"], additionalProperties: false },
    }];
  }

  private async callTool(params: unknown): Promise<Record<string, unknown>> {
    if (!params || typeof params !== "object" || Array.isArray(params)) return toolError("INVALID_PARAMS: tools/call params must be an object.");
    const call = params as Record<string, unknown>;
    if (typeof call.name !== "string") return toolError("INVALID_PARAMS: tools/call requires a tool name.");
    const method = Object.hasOwn(METHODS, call.name) ? METHODS[call.name] : undefined;
    if (call.name === "list_devices") return toolText({ devices: [...this.engines].map(([id, api]) => {
      const status = api.status();
      return { id, status: status.status, lastSeenAt: status.lastSeenAt ?? null, gatewayVersion: status.gatewayVersion ?? null, engineVersion: status.engineVersion ?? null };
    }) });
    const attempt = currentAttempt();
    const action = actions.find(a => call.name === "credential_" + a);
    if (attempt) attempt.auditMethod = method ?? (action ? "credential." + action :
      ["pick_device", "list_workspaces", "device_status", "session_close", "get_versions"].includes(call.name)
        ? attempt.method : undefined);
    const args = call.arguments ?? {};
    if (!args || typeof args !== "object" || Array.isArray(args)) return toolError("INVALID_PARAMS: Tool arguments must be an object.");
    const { deviceId, ...parameters } = args as Record<string, unknown>;
    if (call.name === "get_versions" && deviceId === undefined) {
      const status = this.selectedId ? this.engines.get(this.selectedId)?.status() : undefined;
      return toolText({ mcpVersion: MCP_VERSION, ...(this.selectedId ? { deviceId: this.selectedId } : {}), gatewayVersion: status?.gatewayVersion ?? null, engineVersion: status?.engineVersion ?? null });
    }
    if (!action && !method && !["pick_device", "list_workspaces", "device_status", "session_close", "get_versions"].includes(call.name)) return toolError(`INVALID_PARAMS: Unknown tool: ${call.name}`);
    if (typeof deviceId !== "string" || !deviceId) return toolError("INVALID_PARAMS: A non-empty deviceId is required.");
    const api = this.engines.get(deviceId);
    if (!api && action) return toolError("PERMISSION_DENIED");
    if (!api) return toolError(`INVALID_PARAMS: Unknown device: ${deviceId}`);
    if (attempt) attempt.engineId = deviceId;
    if (this.clients.has(deviceId) && !this.clients.get(deviceId)!.usesApi(api)) this.clients.delete(deviceId);
    if (action) {
      if (!actionSchemas[action].safeParse(parameters).success) return toolError("INVALID_PARAMS");
      if (!api.credentials || (action === "request" && !api.credentials.allowed(parameters, this.caller)))
        return toolError("PERMISSION_DENIED");
      if (action !== "request" && !this.clients.has(deviceId)) return toolError("CREDENTIAL_NOT_FOUND");
    }
    if (method?.startsWith("skill.")) {
      const allowed = api.authorizeSkill?.(method, parameters, this.caller) ?? this.canMethod?.(method);
      if (allowed === false) return toolError("SKILL_NOT_FOUND");
    }
    if (call.name === "get_versions") return toolText({ deviceId, mcpVersion: MCP_VERSION, gatewayVersion: api.status().gatewayVersion ?? null, engineVersion: api.status().engineVersion ?? null });
    if (call.name === "device_status") {
      const status = api.status();
      return toolText({ deviceId, status: status.status, owned: this.clients.get(deviceId)?.owns(status.sessionId) ?? false,
        ...(status.status === "ready" || status.status === "none" ? {} : { retryAfterMs: 1000 }) });
    }
    if (attempt) {
      attempt.localStage = "session";
      attempt.deadlineAt = this.deadlineAt;
    }
    try {
      let client = this.clients.get(deviceId);
      if (call.name === "session_close") {
        if (!client && api.status().status !== "none") return toolError("ENGINE_BUSY: This MCP session does not own the Engine session; it was not closed.");
        const owned = client?.owns(api.status().sessionId) ?? false;
        if (client && owned && attempt) attempt.attempted = true;
        if (client) { await client.close(); this.clients.delete(deviceId); }
        if (this.selectedId === deviceId) this.selectedId = undefined;
        return toolText({ closedDeviceId: deviceId, closed: owned, owned });
      }
      if (!client && method?.startsWith("process.") && method !== "process.run") return toolError("PROCESS_NOT_FOUND: No owned session for this task.");
      if (!client) { client = new InProcessGatewayClient(api, this.caller); this.clients.set(deviceId, client); }
      const observeCredential = action && action !== "request";
      const observing = observeCredential || method?.startsWith("process.") && method !== "process.run";
      if (observing && client.expired()) return toolError("SESSION_EXPIRED");
      if (observing && !client.owns(api.status().sessionId))
        return toolError(observeCredential ? "CREDENTIAL_NOT_FOUND" : "PROCESS_NOT_FOUND: Owner session ended.");
      const status = observing ? await client.status() : await client.begin();
      if (observeCredential && (status.status !== "ready" || !client.owns(status.sessionId))) return toolError("CREDENTIAL_NOT_FOUND");
      if (call.name === "pick_device") this.selectedId = deviceId;
      if (status.status !== "ready") return toolText({ deviceId, status: "connecting", retryAfterMs: 1000 });
      if (call.name === "pick_device") return toolText({ selectedDeviceId: deviceId, status: "ready" });
      if (call.name === "list_workspaces") {
        if (status.workspaces === undefined) return toolError("WORKSPACES_UNAVAILABLE: This Engine did not advertise workspace names.");
        return toolText({ deviceId, status: "ready", workspaces: status.workspaces, processWorkspaces: status.processWorkspaces ?? [] });
      }
      if (!observeCredential && status.leaseExpiresAt && Date.parse(status.leaseExpiresAt) <= Date.now() + 60_000) await client.renew();
      if (action) {
        const reply = await api.credentials!.call(action, parameters, this.caller);
        return credentialReply(action, parameters, reply, this.card ? deviceId : undefined);
      }
      return await this.invoker.call(client, method!, parameters);
    } catch (cause) {
      if (cause instanceof SessionReplacedError) {
        this.clients.delete(deviceId);
        return toolError("ENGINE_BUSY: This Engine session belongs to another controller.");
      }
      if (cause instanceof GatewayHttpError && cause.path === "/session/open" && cause.status === 409) {
        this.clients.delete(deviceId);
        return toolError("ENGINE_BUSY: Another controller owns this Engine. Close its session and try again.");
      }
      if (action) return toolError("CREDENTIAL_UNAVAILABLE");
      return toolError(cause instanceof Error ? cause.message : "INTERNAL_ERROR: Engine operation failed.");
    }
  }

  public shutdown(): Promise<void> {
    return closeOwnedClients(this.clients, this.deadlineAt);
  }
}
