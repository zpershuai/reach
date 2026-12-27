import assert from "node:assert/strict";
import { credentialDigest } from "./console-api/credentials.js";
import { credentialMethods } from "./credential-contract.js";
import { createHash,generateKeyPairSync,randomUUID } from "node:crypto";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { createGateway } from "./gateway.js";
import { ClientAccess } from "./console-api/client-access.js";
import { ConsoleStore } from "./console-api/store.js";
import { HttpGatewayClient } from "./mcp/gateway.js";
import { McpServer } from "./mcp/server.js";
import { GrantStore } from "./grants.js";
import { fileURLToPath } from "node:url";
import { ClientAuthorization } from "./client-authorization.js";
import type { EngineApi, EngineStatus } from "./mcp/in-process.js";

const demoKey = { source: "local", name: "report", revision: "a".repeat(64) };
const demoInventory = [demoKey, { ...demoKey, source: "managed" }].map(k => ({ ...k, description: "example" }));
const owner = "c".repeat(48);
const engineTokens = { "engine-a": "e".repeat(48), "engine-b": "f".repeat(48) };

async function fixture(options: { maxSessions?: number; desktopTestEngine?: string; vault?: boolean; realClock?: boolean; skills?: boolean; holdSkill?: Promise<void>; executorLifetime?: number } = {}) {
  // macOS can alias TMPDIR through /var. Engine skill roots must be canonical.
  const directory = mkdtempSync(join(realpathSync.native(tmpdir()), "reach-scoped-clients-"));
  let now = Date.now();
  const clock = () => options.realClock ? Date.now() : now;
  const store = new ConsoleStore(directory);
  const access = new ClientAccess(store, clock, () => {});
  const read = [{ engineId: "engine-a", workspace: "docs", read: true, write: false, execute: false }];
  const write = ["engine-a", "engine-b"].map(engineId => ({ engineId, workspace: "docs", read: true, write: true, execute: false }));
  const clients = {
    reader: access.create("Reader fixture", now + (options.desktopTestEngine ? 3600000 : 60_000), read),
    other: access.create("Other reader fixture", now + 60_000, read),
    writer: access.create("Writer fixture", now + 60_000, write),
    otherWriter: access.create(options.skills ? "Writer fixture" : "Other writer fixture", now + 60_000, write),
    empty: access.create("Empty fixture", now + 60_000),
    executor: access.create("Executor fixture", now + (options.executorLifetime ?? 60_000), [{ engineId: "engine-a", workspace: "scripts", read: false, write: false, execute: true }]),
    otherExecutor: access.create("Other executor fixture", now + 60_000, [{ engineId: "engine-a", workspace: "scripts", read: false, write: false, execute: true }]),
  };
  access.close(); store.close();
  const diagnostics: string[] = [];
  const gateway = createGateway({
    desktopTestEngine: options.desktopTestEngine,
    mcp: { maxSessions: options.maxSessions, sessionIdleMs: options.desktopTestEngine ? 300 : undefined },
    credentialSigningKey: options.vault ? generateKeyPairSync("ed25519").privateKey : undefined,
    logger: line => { if (line.includes('"event":"mcp.')) diagnostics.push(line); },
    now: clock, heartbeatIntervalSeconds: options.skills ? 1 : undefined,
    authentication: { controllerToken: owner, engineToken: engineTokens["engine-a"], engineId: "engine-a" },
    engines: [{ engineId: "engine-b", engineToken: engineTokens["engine-b"] }],
    console: { dataDir: directory, publicOrigin: "https://gateway.example.com", setupToken: "fixture-setup", trustedProxies: [], retentionDays: 30 },
  });
  gateway.listen(0, "127.0.0.1"); await once(gateway, "listening");
  const address = gateway.address(); assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}`;
  const cookies = new Map<string, string>();
  let csrf = "";
  const consoleCall = async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
    const response = await fetch(`${url}/api/console/${path}`, { method, headers: {
      origin: "https://gateway.example.com", "content-type": "application/json", "x-csrf-token": csrf,
      cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join("; "),
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    for (const value of response.headers.getSetCookie()) {
      const pair = value.split(";")[0]; const separator = pair.indexOf("=");
      cookies.set(pair.slice(0, separator), pair.slice(separator + 1));
    }
    const data = await response.json() as Record<string, any>;
    if (data.csrfToken) csrf = data.csrfToken;
    assert.equal(response.status, 200, JSON.stringify(data));
    return data;
  };
  const setup = async () => {
    await consoleCall("me");
    await consoleCall("setup", { token: "fixture-setup", username: "owner", password: "a long fixture password" });
  };
  const sockets: WebSocket[] = [];
  const forwarded: Array<Record<string, any>> = [];
  const headers = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}`, "content-type": "application/json", "x-reach-client": "forged-owner-label" });
  const post = (token: string, path: string, body: unknown) => fetch(url + path, { method: "POST", headers: headers(token), body: JSON.stringify(body) });
  const status = async (token: string, engineId = "engine-a"): Promise<Record<string, any>> => (await post(token, `/session/status?engineId=${engineId}`, {})).json();
  const waitFor = async (check: () => Promise<boolean>) => {
    for (let attempt = 0; attempt < 500; attempt++) { if (await check()) return; await delay(5); }
    assert.fail("Fixture state did not converge");
  };
  const engine = async (engineId: keyof typeof engineTokens = "engine-a") => {
    const lease = await (await post(engineTokens[engineId], "/heartbeat", { device: { id: engineId, engineVersion: "1.2.3" } })).json() as { endpoint: string; token: string; sessionId: string };
    const socket = new WebSocket(`${url.replace("http:", "ws:")}${lease.endpoint}${lease.endpoint.includes("?") ? "&" : "?"}token=${lease.token}`);
    sockets.push(socket); await once(socket, "open");
    const tasks = new Map<string, Record<string, unknown>>();
    socket.on("message", data => {
      const message = JSON.parse(data.toString());
      if (message.type === "request") {
        forwarded.push(message);
        const method = message.method === "tool.call" ? message.params.name : message.method;
        const params = message.method === "tool.call" ? message.params.arguments : message.params;
        let result: Record<string, unknown> = { content: "fixture", revision: "a".repeat(64) };
        if (method === "credential.prepare")
          result = !params.payload
            ? { authorizationId: params.scope.authorizationId, epoch: "33".repeat(32) }
            : {
                authorizationId: params.scope.authorizationId,
                recipient: "11".repeat(32),
                challenge: "22".repeat(32),
                record: "",
                canSave: false,
              };
        if (options.desktopTestEngine && method === "credential.deposit")
          result = { authorizationId: params.scope.authorizationId, state: "granted", outcome: "none", retention: "none" };
        if (method === "credential.revoke")
          result = { authorizationId: params.scope.authorizationId, state: "cancelled", outcome: "none", retention: "none" };
        if (method === "skill.list") result = { skills: demoInventory };
        if (method === "skill.get") result = { ...demoKey, content: "private body", references: ["references/a"] };
        if (method === "skill.read_file") result = { ...demoKey, content: "private ref", path: "references/a" };
        if (method === "process.run") {
          const processId = randomUUID();
          result = { processId, launchId: params.launchId, workspace: params.workspace, script: params.script, state: "running", startedAt: new Date().toISOString(), deadlineAt: new Date(Date.now() + 60_000).toISOString(), endedAt: null, exitCode: null, signal: null, reason: null };
          tasks.set(processId, result);
        } else if (method === "process.list") result = { processes: [...tasks.values()], nextCursor: null };
        else if (method === "process.status" || method === "process.stop") result = tasks.get(params.processId) ?? [...tasks.values()].find(task => task.launchId === params.launchId) ?? {};
        else if (method === "process.logs") result = { records: [], nextCursor: "fixture", eof: false, truncated: false };
        const respond = () => socket.send(JSON.stringify({ type: "response", requestId: message.requestId, result }));
        if (method === "skill.get" && options.holdSkill) void options.holdSkill.then(respond);
        else respond();
      } else if (message.type === "session.close") {
        socket.send(JSON.stringify({ type: "session.closed", sessionId: lease.sessionId, reason: "agent_requested" }));
        socket.close();
      }
    });
    socket.send(JSON.stringify({ type: "session.ready", protocol: "reach-rpc", version: "1.0", sessionId: lease.sessionId, engineId, engineVersion: "1.2.3",
      workspaces: ["docs", "private", "scripts"], processWorkspaces: ["scripts"], methods: [...(options.vault ? credentialMethods : []), ...(options.skills ? ["skill.list", "skill.get", "skill.read_file"] : []), "fs.read", "fs.write", "fs.edit", "process.run", "process.status", "process.logs", "process.stop"] }));
    await waitFor(async () => (await status(owner, engineId)).status === "ready");
    return socket;
  };
  const rpc = (token: string, method: string, params: Record<string, unknown>, permission?: { grantId: string }, engineId = "engine-a") => post(token, `/session/rpc?engineId=${engineId}`, { requestId: randomUUID(), method, params, permission, principalId: "controller" });
  const mcp = async (token: string, urlCapable = false, protocolVersion = urlCapable ? "2025-11-25" : "2025-06-18",
    clientInfo = { name: "controller", version: "fixture" }, capabilities: object = urlCapable ? { elicitation: { url: {} } } : {}) => {
    const baseHeaders = { ...headers(token), accept: "application/json, text/event-stream" };
    const initialized = await fetch(url + "/mcp", { method: "POST", headers: baseHeaders, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion, capabilities, clientInfo } }) });
    assert.equal(initialized.status, 200, await initialized.clone().text());
    const { result } = await initialized.json() as { result: { protocolVersion: string; capabilities: Record<string, unknown> } };
    const sessionHeaders = { ...baseHeaders, "mcp-session-id": initialized.headers.get("mcp-session-id")!, "mcp-protocol-version": result.protocolVersion };
    let id = 1;
    const request = (method: string, params?: unknown) => fetch(url + "/mcp", { method: "POST", headers: sessionHeaders, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
    const notified = await fetch(url + "/mcp", { method: "POST", headers: sessionHeaders, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
    assert.equal(notified.status, 202);
    return { request, serverCapabilities: result.capabilities, initializeId: initialized.headers.get("x-reach-diagnostic-id"), tool: (name: string, args: unknown = {}) => request("tools/call", { name, arguments: args }),
      get lastRequestId() { return id; }, sessionHeaders };
  };
  return { directory, url, clients, diagnostics, events: gateway.events!, forwarded, post, status, waitFor, engine, rpc, mcp, consoleCall, setup, advance: (ms: number) => { now += ms; },
    setPolicy: (id: string, permissions: unknown) => {
      const database = new ConsoleStore(directory); const manager = new ClientAccess(database, () => now, () => {});
      try { manager.setPolicy(id, permissions); } finally { manager.close(); database.close(); }
    },
    close: async () => {
      for (const socket of sockets) { if (socket.readyState === WebSocket.CLOSED) continue; const closed = once(socket, "close"); socket.close(); await closed; }
      await new Promise<void>(resolve => gateway.close(() => resolve())); rmSync(directory, { recursive: true, force: true });
    },
  };
}

test("fixed MCP credentials share capacity by principal across labels and concurrent initialization", async () => {
  for (const first of ["controller", "delegated"]) {
    const f = await fixture({ maxSessions: 4 });
    try {
      const [token, next] = first === "controller" ? [owner, f.clients.reader.token] : [f.clients.reader.token, owner];
      const results = await Promise.all(Array.from({ length: 6 }, (_, i) => fetch(f.url + "/mcp", {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: i, method: "initialize", params: {
          protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test-" + i, version: "1" },
        } }),
      })));
      assert.deepEqual(results.map(r => r.status).sort(), [200, 200, 503, 503, 503, 503]);
      await f.mcp(next);
      await f.mcp(f.clients.other.token);
      const id = results.find(r => r.ok)!.headers.get("mcp-session-id")!;
      assert.equal((await fetch(f.url + "/mcp", { method: "DELETE", headers: {
        authorization: `Bearer ${token}`, "mcp-session-id": id,
      } })).status, 200);
      await f.mcp(token);
    } finally { await f.close(); }
  }
});

test("REST identity policy filters resources and rejects forged attribution, reads, writes and session adoption", async () => {
  const f = await fixture();
  try {
    const token = f.clients.reader.token;
    const hidden = await f.post(token, "/session/status?engineId=engine-b", {});
    const missing = await f.post(token, "/session/status?engineId=missing", {});
    assert.equal(hidden.status, 404); assert.equal(missing.status, 404);
    assert.deepEqual(await hidden.json(), await missing.json());
    assert.equal((await f.post(f.clients.empty.token, "/session/open", {})).status, 404);
    assert.equal((await f.post(token, "/grants", { workspace: "docs", path: "x.txt", methods: ["fs.write"] })).status, 403);
    assert.equal((await f.post(token, "/session/open", { principalId: "controller" })).status, 200);
    await f.engine();
    const status = await f.status(token);
    assert.deepEqual(status.workspaces, ["docs"]);
    assert.deepEqual(status.processWorkspaces, []);
    assert.deepEqual(status.methods, ["fs.read"]);
    for (const [method, params] of [["fs.read", { workspace: "docs", path: "x.txt" }], ["tool.call", { name: "fs.read", arguments: { workspace: "docs", path: "x.txt" } }]] as const) {
      const response = await f.rpc(token, method, params);
      assert.equal(response.status, 200); assert.equal((await response.json() as any).result.content, "fixture");
    }
    const before = f.forwarded.length;
    for (const [method, params, code] of [
      ["fs.read", { workspace: "private", path: "secret.txt" }, "PERMISSION_DENIED"],
      ["fs.list", { workspace: "private", path: ".", cursor: "foreign-cursor" }, "PERMISSION_DENIED"],
      ["fs.write", { workspace: "docs", path: "x.txt", content: "x" }, "PERMISSION_DENIED"],
      ["tool.call", { name: "tool.call", arguments: { name: "fs.write", arguments: {} } }, "INVALID_PARAMS"],
    ] as const) assert.equal((await (await f.rpc(token, method, params)).json() as any).error.code, code);
    const other = f.clients.other.token;
    assert.equal((await f.status(other)).sessionId, undefined);
    for (const path of ["/session/open", "/session/renew", "/session/close"]) assert.equal((await f.post(other, path, { sessionId: status.sessionId, principalId: f.clients.reader.client.id })).status, 409);
    assert.equal((await f.rpc(other, "fs.read", { workspace: "docs", path: "x.txt" })).status, 409);
    assert.equal(f.forwarded.length, before);
    assert.equal((await f.status(token)).status, "ready");
    f.advance(60_000);
    assert.equal((await f.post(token, "/session/status", {})).status, 401);
  } finally { await f.close(); }
});

test("MCP and the Connector HTTP client use the same authenticated resource and operation boundary", async () => {
  const f = await fixture();
  try {
    const token = f.clients.reader.token;
    const client = await f.mcp(token);
    const devices = await (await client.tool("list_devices")).json() as any;
    assert.deepEqual(JSON.parse(devices.result.content[0].text).devices.map((device: any) => device.id), ["engine-a"]);
    const tools = await (await client.request("tools/list")).json() as any;
    const names = tools.result.tools.map((tool: any) => tool.name) as string[];
    assert.ok(names.includes("fs_read"));
    assert.ok(!names.includes("fs_write") && !names.includes("process_run") && !names.includes("process_logs"));
    const hidden = await client.tool("list_workspaces", { deviceId: "engine-b" });
    const missing = await client.tool("list_workspaces", { deviceId: "missing" });
    assert.equal(hidden.status, 404); assert.equal(missing.status, 404);
    assert.equal((await hidden.json() as any).error.message, (await missing.json() as any).error.message);
    await client.tool("list_workspaces", { deviceId: "engine-a" }); await f.engine();
    const workspace = await (await client.tool("list_workspaces", { deviceId: "engine-a" })).json() as any;
    assert.deepEqual(JSON.parse(workspace.result.content[0].text).workspaces, ["docs"]);
    const read = await (await client.tool("fs_read", { deviceId: "engine-a", workspace: "docs", path: "x.txt", principalId: "controller" })).json() as any;
    assert.equal(JSON.parse(read.result.content[0].text).content, "fixture");
    const before = f.forwarded.length;
    const write = await (await client.tool("fs_write", { deviceId: "engine-a", workspace: "docs", path: "x.txt", content: "x", mode: "create" })).json() as any;
    assert.equal(write.result.isError, true); assert.equal(f.forwarded.length, before);
    const connector = new HttpGatewayClient({ id: "fixture", engineId: "engine-a", gatewayUrl: f.url, controllerToken: token }, 1000, 5);
    const denied = await connector.rpc("fs.read", { workspace: "private", path: "secret.txt" });
    assert.deepEqual(denied.error, { code: "PERMISSION_DENIED" });
    assert.equal(f.forwarded.length, before);
    const unauthorized = await fetch(f.url + "/mcp", { method: "GET", headers: { ...client.sessionHeaders, authorization: `Bearer ${f.clients.other.token}` } });
    assert.equal(unauthorized.status, 404);
  } finally { await f.close(); }
});

test("stdio MCP cannot turn a scoped bearer credential into Owner authority", async () => {
  const f = await fixture();
  const replies: Record<string, any>[] = [];
  const devices = [{ id: "fixture", engineId: "engine-a", gatewayUrl: f.url, controllerToken: f.clients.reader.token }, { id: "hidden", engineId: "engine-b", gatewayUrl: f.url, controllerToken: f.clients.reader.token }];
  const server = new McpServer({ devices, toolMode: "static", readyTimeoutMs: 2000, readyPollMs: 5, renewSkewMs: 60_000, requestTimeoutMs: 2000 }, message => replies.push(message));
  try {
    await server.receive({ jsonrpc: "2.0", id: 1, method: "initialize" });
    await server.receive({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "list_devices" } });
    assert.deepEqual(JSON.parse(replies.find(reply => reply.id === 10)!.result.content[0].text).devices, [{ id: "fixture" }]);
    assert.equal((await f.status(owner)).status, "none");
    await server.receive({ jsonrpc: "2.0", id: 11, method: "tools/list" });
    assert.ok(!replies.find(reply => reply.id === 11)!.result.tools.some((tool: any) => tool.name === "fs.write"));
    const read = server.receive({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "fs.read", arguments: { deviceId: "fixture", workspace: "docs", path: "x.txt" } } });
    await f.waitFor(async () => (await f.status(owner)).status === "wanted");
    await f.engine(); await read;
    assert.equal(replies.find(reply => reply.id === 2)!.result.isError, undefined);
    await server.receive({ jsonrpc: "2.0", id: 12, method: "tools/list" });
    const names = replies.find(reply => reply.id === 12)!.result.tools.map((tool: any) => tool.name) as string[];
    assert.ok(names.includes("fs.read") && !names.includes("fs.write") && !names.includes("process.run"));
    const before = f.forwarded.length;
    await server.receive({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "fs.write", arguments: { deviceId: "fixture", workspace: "docs", path: "x.txt", content: "x", mode: "create" } } });
    assert.equal(replies.find(reply => reply.id === 3)!.result.isError, true);
    assert.equal(f.forwarded.length, before);
  } finally { await server.shutdown().catch(() => {}); await f.close(); }
});

test("failed client cleanup retains ownership until retry succeeds", () => {
  const authorization = new ClientAuthorization(undefined, owner, undefined, undefined, () => {});
  let state: EngineStatus = { status: "none", engineVersion: null };
  let fail = true;
  let revoked = "";
  const api: EngineApi = {
    status: () => state,
    open: sessionId => { state = { status: "ready", sessionId, engineVersion: null }; return { statusCode: 200, payload: { sessionId } }; },
    close: () => { if (fail) throw new Error("fixture cleanup failure"); state = { status: "none", engineVersion: null }; return { statusCode: 200, payload: {} }; },
    renew: () => ({ statusCode: 200, payload: {} }), grant: () => ({ statusCode: 200, payload: {} }),
    rpc: async () => ({ statusCode: 200, payload: {} }), revokePrincipal: id => { revoked = id; },
  };
  const principal = authorization.authenticate(`Bearer ${owner}`, false)!;
  const facade = authorization.bind("engine-a", api, principal.id);
  try {
    assert.equal(authorization.run(principal, () => facade.open("fixture-session")).statusCode, 200);
    authorization.invalidate(principal.id, new Map([["engine-a", api]]));
    assert.equal(revoked, principal.id);
    assert.equal(authorization.run(principal, () => facade.open("replacement")).statusCode, 409);
    assert.equal(authorization.run(principal, () => facade.renew("fixture-session")).statusCode, 403);
    fail = false;
    authorization.retryCleanup(); authorization.retryCleanup();
    assert.equal(authorization.run(principal, () => facade.open("replacement")).statusCode, 200);
  } finally { authorization.close(); }
});

for (const action of ["revoke", "rotate", "reduce", "expire"] as const) {
  test(`real Engine drains ordinary descendants on client ${action} without another client request`, { timeout: 20_000 }, async () => {
    const root = fileURLToPath(new URL("../../../", import.meta.url));
    const binary = join(root, "target/debug/engine");
    if (!existsSync(binary)) execFileSync("cargo", ["build", "--quiet", "--locked", "-p", "reach-rpc", "--bin", "engine"], { cwd: root });
    const f = await fixture({ realClock: true, executorLifetime: action === "expire" ? 3500 : 60_000 });
    let child: ReturnType<typeof spawn> | undefined;
    let pids: number[] = [];
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    try {
      await f.setup();
      const workspace = join(f.directory, "workspace"); mkdirSync(workspace);
      const pidFile = join(workspace, "pids.json");
      // Publish the complete PID list atomically. File existence must not let
      // the observer read between create/truncate and the JSON payload write.
      writeFileSync(join(workspace, "job.cjs"), "const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio: 'ignore'}); const fs = require('node:fs'); fs.writeFileSync('pids.json.tmp', JSON.stringify([process.pid, child.pid])); fs.renameSync('pids.json.tmp', 'pids.json'); setInterval(() => {}, 1000);\n");
      const token = f.clients.executor.token;
      await f.post(token, "/session/open", {});
      child = spawn(binary, [f.url], { env: { PATH: process.env.PATH, HOME: f.directory, REACH_ENGINE_ID: "engine-a", REACH_ENGINE_TOKEN: engineTokens["engine-a"], REACH_WORKSPACE_ROOTS: `scripts:${workspace}`, REACH_PROCESS_WORKSPACES: "scripts", REACH_PROCESS_NODE_BIN: process.execPath }, stdio: "ignore" });
      await once(child, "spawn");
      await f.waitFor(async () => (await f.status(token)).status === "ready");
      await f.post(f.clients.writer.token, "/session/open?engineId=engine-b", {}); await f.engine("engine-b");
      const session = await f.status(token);
      const run = { workspace: "scripts", script: "job.cjs", launchId: `drain-${action}` };
      const grant = await (await f.post(token, "/grants", { kind: "execute", sessionId: session.sessionId, ...run })).json() as { grantId: string };
      const result = await (await f.rpc(token, "process.run", run, grant)).json() as any;
      assert.ok(result.result?.processId, JSON.stringify(result));
      await f.waitFor(async () => existsSync(pidFile));
      pids = JSON.parse(readFileSync(pidFile, "utf8")); assert.ok(pids.every(alive));
      const path = `access-clients/${encodeURIComponent(f.clients.executor.client.id)}`;
      if (action === "revoke") await f.consoleCall(path, undefined, "DELETE");
      if (action === "rotate") await f.consoleCall(path + "/rotate", { expiresAt: Date.now() + 60_000 });
      if (action === "reduce") await f.consoleCall(path + "/policy", { permissions: [] }, "PATCH");
      // Only the Owner observes cleanup; the revoked/expired client sends no new request.
      for (let attempt = 0; attempt < 2000 && (pids.some(alive) || (await f.status(owner)).status !== "none"); attempt++) await delay(5);
      assert.ok(pids.every(pid => !alive(pid)), "ordinary process group descendants must terminate");
      assert.equal((await f.status(owner)).status, "none");
      assert.equal((await f.status(f.clients.writer.token, "engine-b")).status, "ready");
      if (action !== "reduce") assert.equal((await f.post(token, "/session/status", {})).status, 401);
    } finally {
      for (const pid of pids) if (alive(pid)) { try { process.kill(pid, "SIGKILL"); } catch {} }
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit"); const fallback = setTimeout(() => child!.kill("SIGKILL"), 2000); fallback.unref();
        child.kill("SIGTERM"); await exited; clearTimeout(fallback);
      }
      await f.close();
    }
  });
}

test("filesystem grants cannot cross principal, Engine or policy revision boundaries", async () => {
  const f = await fixture();
  try {
    const first = f.clients.writer.token;
    const second = f.clients.otherWriter.token;
    await f.post(first, "/session/open", {}); await f.engine();
    const grantBody = { workspace: "docs", path: "x.txt", methods: ["fs.write"] };
    const grant = await (await f.post(first, "/grants", grantBody)).json() as { grantId: string };
    await f.post(first, "/session/close", {}); await f.waitFor(async () => (await f.status(owner)).status === "none");
    await f.post(second, "/session/open", {}); await f.engine();
    const params = { workspace: "docs", path: "x.txt", content: "x", mode: "create" };
    const before = f.forwarded.length;
    assert.equal((await (await f.rpc(second, "fs.write", params, grant)).json() as any).error.code, "PERMISSION_DENIED");
    assert.equal(f.forwarded.length, before);
    const ownGrant = await (await f.post(second, "/grants", grantBody)).json() as { grantId: string };
    assert.ok((await (await f.rpc(second, "fs.write", params, ownGrant)).json() as any).result);
    await f.post(second, "/session/open?engineId=engine-b", {}); await f.engine("engine-b");
    assert.equal((await (await f.rpc(second, "fs.write", params, ownGrant, "engine-b")).json() as any).error.code, "PERMISSION_DENIED");
    f.setPolicy(f.clients.otherWriter.client.id, ["engine-a", "engine-b"].map(engineId => ({ engineId, workspace: "docs", read: true, write: true, execute: false })));
    assert.equal((await (await f.rpc(second, "fs.write", params, ownGrant)).json() as any).error.code, "PERMISSION_DENIED");
    const freshGrant = await (await f.post(second, "/grants", grantBody)).json() as { grantId: string };
    const pendingBody = JSON.stringify({ requestId: randomUUID(), method: "fs.write", params, permission: freshGrant });
    let sendRemaining: () => void = () => {};
    const queued = new Promise<{ status: number; payload: any }>((resolve, reject) => {
      const request = httpRequest(f.url + "/session/rpc", { method: "POST", headers: { authorization: `Bearer ${second}`, "content-type": "application/json" } }, response => {
        let text = "";
        response.on("data", chunk => { text += chunk; });
        response.on("end", () => resolve({ status: response.statusCode!, payload: JSON.parse(text) }));
      });
      request.on("error", reject);
      const split = Math.floor(pendingBody.length / 2);
      request.write(pendingBody.slice(0, split));
      sendRemaining = () => request.end(pendingBody.slice(split));
    });
    await delay(20);
    f.setPolicy(f.clients.otherWriter.client.id, [{ engineId: "engine-a", workspace: "docs", read: true, write: false, execute: false }]);
    const after = f.forwarded.length;
    sendRemaining();
    const deniedQueued = await queued;
    assert.equal(deniedQueued.status, 200);
    assert.equal(deniedQueued.payload.error.code, "PERMISSION_DENIED");
    assert.equal((await (await f.rpc(second, "fs.write", params, ownGrant)).json() as any).error.code, "PERMISSION_DENIED");
    assert.equal(f.forwarded.length, after);
  } finally { await f.close(); }
});

test("all grant classes bind immutable principal Engine and policy authority and revoke independently", () => {
  let now = 1000;
  const grants = new GrantStore(() => now);
  const authority = { principalId: "client:fixture-a", engineId: "engine-a", policyRevision: 1 };
  const original = { ...authority };
  const write = grants.issue("docs", "x.txt", ["fs.write"], authority);
  const execute = grants.issueProcess({ kind: "execute", sessionId: "session-a", workspace: "scripts", script: "job.cjs", launchId: "launch-a" }, authority);
  const control = grants.issueProcess({ kind: "control", sessionId: "session-a", processId: "process-a" }, authority);
  authority.policyRevision = 99;
  const runParams = { workspace: "scripts", script: "job.cjs", launchId: "launch-a" };
  assert.equal(grants.matches(write.grantId, "fs.write", "docs", "x.txt", original), true);
  assert.equal(grants.matchesProcess(execute.grantId, "session-a", "process.run", runParams, original), "execute");
  assert.equal(grants.matchesProcess(control.grantId, "session-a", "process.stop", { processId: "process-a" }, original), "control");
  assert.equal(grants.matchesProcess(write.grantId, "session-a", "process.run", runParams, original), undefined);
  assert.equal(grants.matches(execute.grantId, "fs.write", "docs", "x.txt", original), false);
  assert.equal(grants.matchesProcess(control.grantId, "session-a", "process.run", runParams, original), undefined);
  assert.equal(grants.matches("forged-grant", "fs.write", "docs", "x.txt", original), false);
  for (const wrong of [undefined, { ...original, principalId: "client:fixture-b" }, { ...original, engineId: "engine-b" }, { ...original, policyRevision: 2 }]) {
    assert.equal(grants.matches(write.grantId, "fs.write", "docs", "x.txt", wrong), false);
    assert.equal(grants.matchesProcess(execute.grantId, "session-a", "process.run", runParams, wrong), undefined);
    assert.equal(grants.matchesProcess(control.grantId, "session-a", "process.stop", { processId: "process-a" }, wrong), undefined);
  }
  const other = { ...original, principalId: "client:fixture-b" };
  const otherGrant = grants.issue("docs", "x.txt", ["fs.write"], other);
  grants.revokePrincipal(original.principalId);
  assert.equal(grants.matches(write.grantId, "fs.write", "docs", "x.txt", original), false);
  assert.equal(grants.matchesProcess(execute.grantId, "session-a", "process.run", runParams, original), undefined);
  assert.equal(grants.matches(otherGrant.grantId, "fs.write", "docs", "x.txt", other), true);
  now += 300_000;
  assert.equal(grants.matches(otherGrant.grantId, "fs.write", "docs", "x.txt", other), false);
});

test("process observation and control require the principal's session and executable task workspace", async () => {
  const f = await fixture();
  try {
    const token = f.clients.executor.token;
    await f.post(token, "/session/open", {}); await f.engine();
    const status = await f.status(token);
    const run = { workspace: "scripts", script: "job.cjs", launchId: "launch-fixture" };
    assert.equal((await (await f.rpc(token, "process.run", run)).json() as any).error.code, "PERMISSION_DENIED");
    const grant = await (await f.post(token, "/grants", { kind: "execute", sessionId: status.sessionId, ...run })).json() as { grantId: string };
    const launched = await (await f.rpc(token, "process.run", run, grant)).json() as any;
    const processId = launched.result.processId as string;
    assert.ok(processId);
    assert.deepEqual(f.forwarded.at(-1)!.permission, { grantId: grant.grantId, kind: "execute" });
    assert.equal((await (await f.rpc(token, "process.status", { launchId: run.launchId })).json() as any).result.processId, processId);
    assert.equal((await (await f.rpc(token, "process.logs", { processId })).json() as any).result.eof, false);
    const before = f.forwarded.length;
    for (const method of ["process.status", "process.logs", "process.stop"]) {
      assert.equal((await (await f.rpc(token, method, { processId: "foreign-process" })).json() as any).error.code, "PROCESS_NOT_FOUND");
      assert.equal((await f.rpc(f.clients.otherExecutor.token, method, { processId })).status, 409);
    }
    assert.equal((await (await f.rpc(token, "process.list", { workspace: "private", cursor: "foreign-cursor" })).json() as any).error.code, "PERMISSION_DENIED");
    assert.equal((await f.post(token, "/grants", { kind: "control", sessionId: status.sessionId, processId: "foreign-process" })).status, 403);
    assert.equal(f.forwarded.length, before);
    assert.equal((await (await f.rpc(token, "process.stop", { processId })).json() as any).error.code, "PERMISSION_DENIED");
    const control = await (await f.post(token, "/grants", { kind: "control", sessionId: status.sessionId, processId })).json() as { grantId: string };
    assert.equal((await (await f.rpc(token, "process.stop", { processId }, control)).json() as any).result.processId, processId);
    f.setPolicy(f.clients.executor.client.id, [{ engineId: "engine-a", workspace: "docs", read: false, write: false, execute: true }]);
    const listed = await (await f.rpc(token, "process.list", { maxEntries: 1 })).json() as any;
    assert.deepEqual(listed.result.processes, []);
    assert.ok(!JSON.stringify(listed).includes(processId));
  } finally { await f.close(); }
});

test("a scoped Gateway execution grant cannot enable a real Engine's locally disabled workspace", { timeout: 30000 }, async () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const binary = join(root, "target/debug/engine");
  if (!existsSync(binary)) execFileSync("cargo", ["build", "--quiet", "--locked", "-p", "reach-rpc", "--bin", "engine"], { cwd: root });
  const f = await fixture();
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const workspace = join(f.directory, "workspace"); mkdirSync(workspace);
    const sentinel = join(workspace, "executed.txt");
    writeFileSync(join(workspace, "job.cjs"), "require('node:fs').writeFileSync('executed.txt', 'must not run');\n");
    const token = f.clients.executor.token;
    await f.post(token, "/session/open", {});
    child = spawn(binary, [f.url], { env: { PATH: process.env.PATH, HOME: f.directory, REACH_ENGINE_ID: "engine-a", REACH_ENGINE_TOKEN: engineTokens["engine-a"], REACH_WORKSPACE_ROOTS: `scripts:${workspace}`, REACH_PROCESS_WORKSPACES: "" }, stdio: "ignore" });
    await once(child, "spawn");
    await f.waitFor(async () => (await f.status(token)).status === "ready");
    const status = await f.status(token);
    assert.deepEqual(status.processWorkspaces, []);
    const run = { workspace: "scripts", script: "job.cjs", launchId: "disabled-fixture" };
    const grant = await (await f.post(token, "/grants", { kind: "execute", sessionId: status.sessionId, ...run })).json() as { grantId: string };
    const result = await (await f.rpc(token, "process.run", run, grant)).json() as any;
    assert.equal(result.error.code, "PROCESS_EXECUTION_DISABLED");
    assert.equal(existsSync(sentinel), false);
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit"); child.kill("SIGTERM");
      await Promise.race([exited, delay(2000)]);
      if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; }
    }
    await f.close();
  }
});

async function assignDemo(f: Awaited<ReturnType<typeof fixture>>) {
  await f.setup();
  const r = await f.post(engineTokens["engine-a"], "/engine/skills/sync", {
    sequence: 0,
    applied: 0,
    managed: true,
    local: true,
    errors: [],
    skills: demoInventory,
  });
  assert.equal(r.status, 200);
  await f.consoleCall("skills/assign", {
    principalId: f.clients.reader.client.id,
    policyRevision: 1,
    skill: { ...demoKey, engineId: "engine-a" },
    enabled: true,
  });
}
test("skill policy filters wrapped calls, hides namesakes and checks late revocation", async () => {
  let resume!: () => void;
  const promise = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const hold = { promise, resolve: resume };
  const f = await fixture({ skills: true, holdSkill: hold.promise });
  try {
    await assignDemo(f);
    const { token, client } = f.clients.reader;
    await f.post(token, "/session/open", {});
    await f.engine();
    const rpc = async (method: string, params: Record<string, unknown>) =>
      (await (await f.rpc(token, method, params)).json()) as any;
    assert.deepEqual((await rpc("skill.list", {})).result.skills, [demoInventory[0]]);
    assert.equal(
      (await rpc("tool.call", { name: "skill.read_file", arguments: { ...demoKey, path: "references/a" } })).result.content,
      "private ref",
    );
    const n = f.forwarded.length;
    for (const k of [
      { ...demoKey, source: "managed" },
      { ...demoKey, name: "missing" },
      { ...demoKey, revision: "b".repeat(64) },
    ]) {
      assert.equal((await rpc("skill.get", k)).error.code, "SKILL_NOT_FOUND");
      assert.equal((await rpc("tool.call", { name: "skill.get", arguments: k })).error.code, "SKILL_NOT_FOUND");
    }
    assert.equal((await rpc("tool.call", { name: "tool.call", arguments: {} })).error.code, "INVALID_PARAMS");
    assert.equal(f.forwarded.length, n);
    assert(!(await f.status(f.clients.other.token)).methods.includes("skill.get"));
    assert((await f.status(owner)).methods.includes("skill.get"));
    const pending = rpc("skill.get", demoKey);
    await f.waitFor(async () => f.forwarded.length > n);
    f.setPolicy(client.id, []);
    hold.resolve();
    assert(!JSON.stringify(await pending).includes("private body"));
  } finally {
    hold.resolve();
    await f.close();
  }
});

test("HTTP skills use the owned ready session, mask metadata and invalidate cached access", async () => {
  const f = await fixture({ skills: true });
  try {
    await assignDemo(f);
    const client = await f.mcp(f.clients.reader.token),
      other = await f.mcp(f.clients.other.token);
    assert(!(await (await other.request("tools/list")).text()).includes("list_skills"));
    const tools = ((await (await client.request("tools/list")).json()) as any).result.tools;
    for (const name of ["list_skills", "get_skill", "read_skill_file"])
      assert(tools.find((t: any) => t.name === name).inputSchema.required.includes("deviceId"));
    const deviceId = "engine-a";
    const tool = async (name: string, args = {}) =>
      ((await (await client.tool(name, { deviceId, ...args })).json()) as any).result.content[0].text;
    assert.equal(JSON.parse(await tool("list_skills")).status, "connecting");
    await f.engine();
    assert.deepEqual(JSON.parse(await tool("list_skills")).skills, [demoInventory[0]]);
    assert.equal(JSON.parse(await tool("get_skill", demoKey)).content, "private body");
    assert.equal(JSON.parse(await tool("read_skill_file", { ...demoKey, path: "references/a" })).content, "private ref");
    await f.consoleCall("skills/assign", {
      principalId: f.clients.reader.client.id,
      policyRevision: 2,
      skill: { ...demoKey, engineId: deviceId },
      enabled: false,
    });
    assert(!(await (await client.tool("get_skill", { deviceId, ...demoKey })).text()).includes("private body"));
  } finally {
    await f.close();
  }
});
for (const toolMode of ["static", "dynamic"] as const)
  test("stdio skills " + toolMode, async () => {
    const f = await fixture({ skills: true });
    const replies: any[] = [];
    const server = new McpServer(
      {
        devices: [{ id: "fixture", engineId: "engine-a", gatewayUrl: f.url, controllerToken: f.clients.reader.token }],
        toolMode,
        readyTimeoutMs: 4000,
        readyPollMs: 5,
        renewSkewMs: 60000,
        requestTimeoutMs: 2000,
      },
      (m) => replies.push(m),
    );
    const request = async (id: number, method: string, params = {}) => {
      await server.receive({ jsonrpc: "2.0", id, method, params });
      return replies.find((r) => r.id === id).result;
    };
    try {
      await assignDemo(f);
      await request(1, "initialize");
      assert(!(await request(2, "tools/list")).tools.some((t: any) => t.name === "skill.list"));
      const open = request(3, "tools/call", { name: "list_workspaces", arguments: { deviceId: "fixture" } });
      await f.waitFor(async () => (await f.status(owner)).status === "wanted");
      await f.engine();
      await open;
      const tool = (await request(4, "tools/list")).tools.find((t: any) => t.name === "skill.get");
      assert.equal(tool.inputSchema.required.includes("deviceId"), toolMode === "static");
      const extra = toolMode === "static" ? { deviceId: "fixture" } : {};
      const result = await request(5, "tools/call", { name: "skill.get", arguments: { ...extra, ...demoKey } });
      assert.equal(JSON.parse(result.content[0].text).content, "private body");
      if (toolMode === "static") assert((await request(6, "tools/call", { name: "skill.get", arguments: demoKey })).isError);
      await request(7, "tools/call", { name: "session.close", arguments: extra });
      assert(!(await request(8, "tools/list")).tools.some((t: any) => t.name === "skill.get"));
    } finally {
      await server.shutdown();
      await f.close();
    }
  });

test("two real Engines isolate local and managed skills across REST, MCP HTTP and stdio", { timeout: 28000 }, async () => {
  const f = await fixture({ realClock: true, skills: true });
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const binary = join(root, "target/debug/engine");
  if (!existsSync(binary)) execFileSync("cargo", ["build", "--quiet", "--locked", "--bin", "engine"], { cwd: root });
  const devices = ["engine-a", "engine-b"] as const;
  const children = new Map<string, ReturnType<typeof spawn>>();
  async function stop(id: string) {
    const child = children.get(id);
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "exit");
      child.kill("SIGTERM");
      await closed;
    }
    children.delete(id);
  }
  const content = (text: string) => "---\nname: report\ndescription: Report\n---\n" + text;
  const publish = (text: string) =>
    f.consoleCall("skills/publish", {
      files: [
        { path: "SKILL.md", content: content(text) },
        { path: "references/info.md", content: text },
      ],
    });
  const target = (engineId: string, generation: number, revision: string | null) =>
    f.consoleCall("skills/target", { engineId, name: "report", generation, revision });
  const snapshot = () => f.consoleCall("skills");
  const start = async (id: (typeof devices)[number]) => {
    const dir = join(f.directory, id);
    for (const name of ["docs", "local/report", "managed"]) mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, "local/report/SKILL.md"), content(id));
    writeFileSync(join(dir, "docs/file"), "workspace");
    const child = spawn(binary, [f.url], {
      env: {
        HOME: dir,
        PATH: process.env.PATH,
        REACH_ENGINE_ID: id,
        REACH_ENGINE_TOKEN: engineTokens[id],
        REACH_WORKSPACE_ROOTS: "docs:" + join(dir, "docs"),
        REACH_LOCAL_SKILLS_DIR: join(dir, "local"),
        REACH_MANAGED_SKILLS_DIR: join(dir, "managed"),
      },
      stdio: "ignore",
    });
    children.set(id, child);
    await once(child, "spawn");
  };
  const wait = async (check: (data: Record<string, any>) => boolean) => {
    for (let i = 0; i < 100; i++) {
      for (const [id, child] of children) {
        if (child.exitCode !== null || child.signalCode !== null)
          assert.fail(`${id} exited before reporting skills (${child.signalCode ?? child.exitCode})`);
      }
      if (check(await snapshot())) return;
      await delay(45);
    }
    assert.fail("Expected skill report did not arrive");
  };
  const { writer: a, otherWriter: b } = f.clients;
  const assign = (principalId: string, policyRevision: number, engineId: string, source: string, revision: string) =>
    f.consoleCall("skills/assign", {
      principalId,
      policyRevision,
      skill: { engineId, source, revision, name: "report" },
      enabled: true,
    });
  try {
    await f.setup();
    const first = await publish("managed-v1");
    for (const id of devices) await target(id, 0, first.revision);
    assert((await snapshot()).targets.every((t: any) => !t.confirmed));
    await Promise.all(devices.map(start));
    await wait((data) => data.targets.every((t: any) => t.confirmed === first.revision) && data.inventory.length === 4);
    const local = (await snapshot()).inventory.find((s: any) => s.source === "local" && s.engineId === "engine-a");
    await assign(a.client.id, 1, "engine-a", "local", local.revision);
    await assign(a.client.id, 2, "engine-b", "managed", first.revision);
    await assign(b.client.id, 1, "engine-a", "managed", first.revision);
    const managed = { source: "managed", name: "report", revision: first.revision };
    const localKey = { ...managed, source: "local", revision: local.revision };
    const open = async (token: string, id: string) => {
      // A retiring binding is released on the next cleanup sweep after session close.
      await f.waitFor(async () => {
        const response = await f.post(token, "/session/open?engineId=" + id, {});
        if (response.status === 409 && (await response.text()).includes("cleanup")) return false;
        assert.equal(response.status, 200);
        return true;
      });
      await f.waitFor(async () => (await f.status(token, id)).status === "ready");
    };
    const rpc = async (token: string, method: string, p: Record<string, unknown>, id = "engine-a") =>
      (await (await f.rpc(token, method, p, undefined, id)).json()) as any;
    await open(a.token, "engine-a");
    assert.deepEqual(
      (await rpc(a.token, "skill.list", {})).result.skills.map((s: any) => s.source),
      ["local"],
    );
    assert.equal((await rpc(a.token, "skill.get", localKey)).result.content, content("engine-a"));
    assert.equal((await rpc(a.token, "skill.get", managed)).error.code, "SKILL_NOT_FOUND");
    assert.equal((await rpc(a.token, "fs.read", { workspace: "docs", path: "file" })).result.content, "workspace");
    await f.post(a.token, "/session/close", {});
    await f.waitFor(async () => (await f.status(a.token)).status === "none");
    const remote = await f.mcp(b.token);
    const call = async (name: string, key = {}) =>
      JSON.parse(((await (await remote.tool(name, { deviceId: "engine-a", ...key })).json()) as any).result.content[0].text);
    await call("list_skills");
    await f.waitFor(async () => (await f.status(b.token)).status === "ready");
    assert.deepEqual(
      (await call("list_skills")).skills.map((s: any) => s.source),
      ["managed"],
    );
    assert.equal((await call("read_skill_file", { ...managed, path: "references/info.md" })).content, "managed-v1");
    assert.match(await (await remote.tool("get_skill", { ...localKey, deviceId: "engine-a" })).text(), /SKILL_NOT_FOUND/);
    const replies: any[] = [];
    const connector = new McpServer(
      {
        devices: [{ id: "b", engineId: "engine-b", gatewayUrl: f.url, controllerToken: a.token }],
        toolMode: "static",
        readyTimeoutMs: 4000,
        readyPollMs: 20,
        renewSkewMs: 60000,
        requestTimeoutMs: 2000,
      },
      (m) => replies.push(m),
    );
    try {
      await connector.receive({ jsonrpc: "2.0", id: 1, method: "initialize" });
      await connector.receive({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "skill.get", arguments: { deviceId: "b", ...managed } },
      });
      assert.equal(JSON.parse(replies.find((r) => r.id === 2).result.content[0].text).content, content("managed-v1"));
    } finally {
      await connector.shutdown();
    }
    await target("engine-a", 1, null);
    assert(!(await (await remote.tool("get_skill", { ...managed, deviceId: "engine-a" })).text()).includes("managed-v1"));
    await stop("engine-a");
    await start("engine-a");
    await wait((data) => !data.targets.some((t: any) => t.engineId === "engine-a"));
    assert.equal(readFileSync(join(f.directory, "engine-a/local/report/SKILL.md"), "utf8"), content("engine-a"));
    await stop("engine-b");
    const second = await publish("managed-v2");
    await target("engine-b", 1, second.revision);
    await start("engine-b");
    await wait((data) => data.targets.some((t: any) => t.confirmed === second.revision));
    await open(a.token, "engine-b");
    assert.equal((await rpc(a.token, "skill.list", {}, "engine-b")).error.code, "SKILL_NOT_FOUND");
    assert(!(await f.status(a.token, "engine-b")).methods.includes("skill.list"));
    await assign(a.client.id, 3, "engine-b", "managed", second.revision);
    await f.waitFor(async () => (await f.status(a.token, "engine-b")).status === "none");
    await open(a.token, "engine-b");
    assert.equal(
      (await rpc(a.token, "skill.get", { ...managed, revision: second.revision }, "engine-b")).result.content,
      content("managed-v2"),
    );
    await stop("engine-b");
    await target("engine-b", 2, first.revision);
    await start("engine-b");
    await wait((data) => data.targets.some((t: any) => t.confirmed === first.revision));
  } finally {
    await Promise.all(devices.map(stop));
    await f.close();
  }
});

test("a legacy Engine keeps file and process calls while rejecting skill requests locally", async () => {
  const f = await fixture();
  try {
    await assignDemo(f);
    await f.post(owner, "/session/open", {});
    await f.engine();
    const invoke = async (method: string, params = {}) => (await f.rpc(owner, method, params)).json() as Promise<any>;
    assert.equal((await invoke("skill.list")).error.code, "SKILLS_UNAVAILABLE");
    assert.equal(f.forwarded.length, 0);
    assert.equal((await invoke("fs.read", { workspace: "docs", path: "file" })).result.content, "fixture");
    assert.equal((await invoke("process.logs", { processId: "legacy" })).result.eof, false);
  } finally {
    await f.close();
  }
});

test("failed managed updates retain the confirmed revision without taking over a live session", async () => {
  const f = await fixture({ skills: true });
  try {
    await assignDemo(f);
    const engineId = "engine-a";
    const { token } = f.clients.reader;
    await f.post(token, "/session/open", {});
    await f.engine();
    const session = (await f.status(token)).sessionId;
    assert.ok(session);
    const publish = async (generation: number) => {
      const { revision } = await f.consoleCall("skills/publish", {
        files: [{ path: "SKILL.md", content: "---\nname: demo\ndescription: Example\n---\n" + generation }],
      });
      await f.consoleCall("skills/target", { engineId, generation, name: "demo", revision });
      return revision;
    };
    const first = await publish(0);
    const sync = async (sequence: number, errors: string[]) => {
      const response = await f.post(engineTokens[engineId], "/engine/skills/sync", {
        sequence,
        applied: 1,
        local: true,
        managed: true,
        errors,
        skills: [demoInventory[0], { source: "managed", name: "demo", revision: first, description: "Example" }],
      });
      assert.equal(response.status, 200);
    };
    await sync(1, []);
    const second = await publish(1);
    await sync(2, ["INSTALL_FAILED"]);
    const snapshot = await f.consoleCall("skills");
    assert.deepEqual(snapshot.targets, [{ engineId, name: "demo", revision: second, confirmed: first }]);
    assert.deepEqual(snapshot.reports[0].errors, ["INSTALL_FAILED"]);
    assert.equal((await f.status(token)).sessionId, session);
    assert.equal(((await (await f.rpc(token, "skill.get", demoKey)).json()) as any).result.content, "private body");
  } finally {
    await f.close();
  }
});

test("skill requests during session startup use the existing REST 409 response", async () => {
  const f = await fixture({ skills: true });
  try {
    await assignDemo(f);
    const { token } = f.clients.reader;
    await f.post(token, "/session/open", {});
    const file = await f.rpc(token, "fs.read", { workspace: "docs", path: "file" });
    const skill = await f.rpc(token, "skill.list", {});
    assert.equal(skill.status, 409);
    assert.deepEqual(await skill.json(), await file.json());
    assert.equal(f.forwarded.length, 0);
  } finally {
    await f.close();
  }
});

test("cached HTTP skill calls audit scoped denials without waking an Engine", async () => {
  const f = await fixture({ skills: true });
  try {
    await assignDemo(f);
    const { token, client } = f.clients.reader;
    const remote = await f.mcp(token);
    const deviceId = "engine-a";
    const tools = async () => (await remote.request("tools/list")).text();
    assert.match(await tools(), /list_skills/);
    assert.equal((await remote.tool("list_skills", { deviceId: "engine-b" })).status, 404);
    const update = await f.post(engineTokens[deviceId], "/engine/skills/sync", {
      sequence: 1,
      managed: true,
      local: true,
      errors: [],
      applied: 0,
      skills: [{ ...demoInventory[0], revision: "b".repeat(64) }],
    });
    assert.equal(update.status, 200);
    assert.doesNotMatch(await tools(), /list_skills/);
    assert.match(await (await remote.tool("list_skills", { deviceId })).text(), /SKILL_NOT_FOUND/);
    await f.consoleCall("skills/assign", {
      principalId: client.id,
      policyRevision: 2,
      skill: { ...demoKey, engineId: deviceId },
      enabled: false,
    });
    const retry = await f.mcp(token);
    assert.equal((await retry.tool("get_skill", { ...demoKey, deviceId: "missing" })).status, 404);
    for (const name of ["list_skills", "get_skill", "read_skill_file"]) {
      const args =
        name === "list_skills"
          ? { deviceId }
          : { deviceId, ...demoKey, ...(name === "read_skill_file" ? { path: "references/private.txt" } : {}) };
      assert.match(await (await retry.tool(name, args)).text(), /SKILL_NOT_FOUND/);
    }
    assert.equal((await f.status(token)).status, "none");
    const denied = f.events.replay(0).filter((e) => e.type === "rpc.denied" && e.methodClass === "skill");
    assert.deepEqual(
      denied.map((e) => e.method),
      ["skill.list", "skill.list", "skill.get", "skill.read_file"],
    );
    assert(
      denied.every((e) => e.engineId === deviceId && e.stage === "policy" && e.caller?.principalId === client.id && !e.path),
    );
    assert(!JSON.stringify(denied).includes("private.txt"));
  } finally {
    await f.close();
  }
});

test("credential internals reject both direct and wrapped controller requests", async () => {
  const f = await fixture();
  try {
    await f.post(owner, "/session/open", { sessionId: "owned" });
    await f.engine();
    for (const method of [
      "credential.prepare",
      "credential.deposit",
      "credential.invoke",
      "credential.status",
      "credential.revoke",
    ]) {
      for (const [name, params] of [
        [method, {}],
        ["tool.call", { name: method, arguments: {} }],
      ] as const) {
        const result = (await (await f.rpc(owner, name, params)).json()) as { error: { code: string } };
        assert.equal(result.error.code, "PERMISSION_DENIED");
      }
    }
    assert.equal(f.forwarded.length, 0);
  } finally {
    await f.close();
  }
});

const login = { consumerId: "synthetic", operation: "login", target: "https://login.example.test/" };
async function assignLogin(f: Awaited<ReturnType<typeof fixture>>) {
  await f.setup();
  await f.consoleCall("vault/assignments", {
    ...login,
    principalId: f.clients.reader.client.id,
    engineId: "engine-a",
    approverId: 1,
    revision: "aa".repeat(32),
    keyId: createHash("sha256").update(Buffer.alloc(32, 17)).digest("hex"),
  });
}
test("an Engine lease timeout is visible only to the MCP session that owned it", async t => {
  const f = await fixture({ vault: true });
  t.after(() => f.close());
  await assignLogin(f);
  const client = await f.mcp(f.clients.reader.token);
  const other = await f.mcp(f.clients.reader.token);
  const deviceId = "engine-a";
  await client.tool("credential_request", { deviceId, ...login });
  const socket = await f.engine();
  const reply = await client.tool("credential_request", { deviceId, ...login });
  const { authorizationId } = JSON.parse((await reply.json() as any).result.content[0].text);
  const { sessionId } = await f.status(f.clients.reader.token);
  socket.send(JSON.stringify({ type: "session.closed", sessionId, reason: "lease_expired" }));
  socket.close();
  await f.waitFor(async () => (await f.status(owner)).status === "none");
  const ref = { deviceId, authorizationId };
  const expired = (await (await client.tool("credential_status", ref)).json() as any).result;
  assert.equal(expired.content[0].text, "SESSION_EXPIRED");
  assert.equal(expired._meta["reach/diagnostic"].stage, "session");
  assert.match(await (await other.tool("credential_status", ref)).text(), /CREDENTIAL_NOT_FOUND/);
  assert.equal((await f.status(owner)).status, "none");
});

test("desktop test keeps the original HTTP session through delayed approval", async t => {
  let simulated = Date.now();
  t.mock.method(Date, "now", () => simulated);
  const f = await fixture({ vault: true, desktopTestEngine: "engine-a" });
  try {
    await f.setup();
    const args = { deviceId: "engine-a", consumerId: "desktop", operation: "unlock", target: "lab-desktop" };
    await f.consoleCall("vault/assignments", {
      principalId: f.clients.reader.client.id, engineId: args.deviceId, consumerId: args.consumerId,
      operation: args.operation, target: args.target, approverId: 1, revision: "aa".repeat(32),
      keyId: createHash("sha256").update(Buffer.alloc(32, 17)).digest("hex"),
    });
    const client = await f.mcp(f.clients.reader.token);
    const call = async (name: string, parameters: Record<string, string>) => {
      const response = await client.tool("credential_" + name, parameters);
      assert.equal(response.status, 200);
      return JSON.parse((await response.json() as any).result.content[0].text);
    };
    assert.equal((await call("request", args)).status, "connecting");
    await f.engine();
    f.advance(100);
    simulated += 100;
    const { authorizationId, approvalDelivery, expiresAt } = await call("request", args);
    assert.equal(approvalDelivery, "console");
    assert.equal(expiresAt, simulated + 1800000);
    const [{ locator }] = (await f.consoleCall("vault/pending", {})).requests;
    const review = await f.consoleCall("vault/lookup", { locator });
    assert.equal(review.scope.useUntil, expiresAt);
    f.advance(190000);
    simulated += 190000;
    const result = await f.consoleCall("vault/decision", {
      locator, revision: review.revision, action: "approve", payload: "11".repeat(49),
    });
    assert.equal(result.state, "granted");
    const ref = { deviceId: args.deviceId, authorizationId };
    const status = await call("status", ref);
    assert.equal(status.state, "granted");
    assert.equal(status.expiresAt, expiresAt);
    assert.equal((await call("cancel", ref)).state, "cancelled");
  } finally {
    await f.close();
  }
});

test("credential HTTP tools filter, reject secrets, handle cold and busy devices and cancel once", async () => {
  const f = await fixture({ vault: true });
  try {
    await assignLogin(f);
    const client = await f.mcp(f.clients.reader.token);
    const other = await f.mcp(f.clients.other.token);
    assert.doesNotMatch(await (await other.request("tools/list")).text(), /credential_request/);
    const catalog = await (await client.request("tools/list")).text();
    for (const action of ["request", "cancel", "status", "invoke"]) assert.ok(catalog.includes("credential_" + action));
    const call = async (action: string, args: unknown) =>
      ((await (await client.tool("credential_" + action, { deviceId: "engine-a", ...(args as object) })).json()) as any)
        .result.content[0].text;
    assert.equal(await call("request", { ...login, password: "private-sentinel" }), "INVALID_PARAMS");
    assert.equal((await f.status(owner)).status, "none");
    for (const action of ["status", "cancel", "invoke"]) {
      const args = { authorizationId: "ab".repeat(32), ...(action === "invoke" ? { handle: "cd".repeat(32) } : {}) };
      assert.equal(await call(action, args), "CREDENTIAL_NOT_FOUND");
      assert.equal((await f.status(owner)).status, "none");
    }
    assert.equal(JSON.parse(await call("request", login)).status, "connecting");
    await f.engine();
    const busy = await f.mcp(f.clients.reader.token);
    assert.match(await (await busy.tool("credential_request", { deviceId: "engine-a", ...login })).text(), /ENGINE_BUSY/);
    const { authorizationId, approvalUrl } = JSON.parse(await call("request", login));
    assert.ok(approvalUrl.startsWith("https://gateway.example.com/console/#vault/"));
    assert.equal(JSON.parse(await call("status", { authorizationId })).state, "requested");
    for (let i = 0; i < 2; i++) assert.equal(JSON.parse(await call("cancel", { authorizationId })).state, "cancelled");
    assert.deepEqual(
      f.forwarded.map(c => c.method),
      ["credential.prepare", "credential.prepare", "credential.revoke"],
    );
  } finally {
    await f.close();
  }
});
test("credential stdio tools use the selected authorized session and remove stale access", async () => {
  const f = await fixture({ vault: true });
  const replies: Record<string, any>[] = [];
  const devices = [{ id: "fixture", engineId: "engine-a", gatewayUrl: f.url, controllerToken: f.clients.reader.token }];
  const server = new McpServer(
    { devices, toolMode: "static", readyTimeoutMs: 2000, readyPollMs: 5, renewSkewMs: 60000, requestTimeoutMs: 2000 },
    m => replies.push(m),
  );
  let seq = 0;
  async function tool(name?: string, args: object = {}) {
    const id = ++seq;
    await server.receive({
      jsonrpc: "2.0",
      id,
      method: name ? "tools/call" : "tools/list",
      params: name ? { name, arguments: { deviceId: "fixture", ...args } } : {},
    });
    const result = replies.find(r => r.id === id)!.result;
    return name ? result.content[0].text : JSON.stringify(result.tools);
  }
  try {
    await assignLogin(f);
    await server.receive({ jsonrpc: "2.0", id: 0, method: "initialize" });
    assert.doesNotMatch(await tool(), /credential.request/);
    const selecting = tool("pick_device");
    await f.waitFor(async () => (await f.status(owner)).status === "wanted");
    await f.engine();
    await selecting;
    assert.match(await tool(), /credential.request/);
    assert.equal(await tool("credential.request", { ...login, password: "private-sentinel" }), "INVALID_PARAMS");
    const { authorizationId } = JSON.parse(await tool("credential.request", login));
    assert.equal(JSON.parse(await tool("credential.status", { authorizationId })).state, "requested");
    assert.equal(JSON.parse(await tool("credential.cancel", { authorizationId })).state, "cancelled");
    const [a] = (await f.consoleCall("vault/assignments")).assignments;
    await f.consoleCall("vault/assignments", { id: a.id }, "DELETE");
    assert.equal(await tool("credential.request", login), "CREDENTIAL_UNAVAILABLE");
    assert.doesNotMatch(await tool(), /credential.request/);
    assert.deepEqual(
      f.forwarded.map(c => c.method),
      ["credential.prepare", "credential.prepare", "credential.revoke"],
    );
  } finally {
    await server.shutdown().catch(() => {});
    await f.close();
  }
});

test("credential approval survives OAuth refresh but not a policy change", async () => {
  let bearer = "Bearer old",
    policyRevision = 1,
    current: (() => boolean) | undefined;
  const access = {
    authenticate: () => undefined,
    get: () => ({ policyRevision, revokedAt: null, legacyGlobal: true }),
  } as unknown as ClientAccess;
  const vault = {
    call: async (route: import("./credential-coordinator.js").CredentialRoute) => {
      current = route.current;
      return { state: "requested" };
    },
  } as unknown as import("./credential-coordinator.js").CredentialCoordinator;
  const auth = new ClientAuthorization(
    access,
    owner,
    header => (header === bearer ? { id: "example" } : undefined),
    undefined,
    undefined,
    vault,
  );
  let state: EngineStatus = { status: "none", engineVersion: null };
  const api = {
    status: () => state,
    open: (sessionId: string) => {
      state = {
        status: "ready",
        engineVersion: null,
        sessionId,
        leaseExpiresAt: new Date(Date.now() + 60000).toISOString(),
      };
      return { statusCode: 200, payload: { sessionId } };
    },
    forwardCredential: async () => ({}),
    renew: () => ({ statusCode: 200, payload: {} }),
    close: () => ({ statusCode: 200, payload: {} }),
    grant: () => ({ statusCode: 200, payload: {} }),
    rpc: async () => ({ statusCode: 200, payload: {} }),
  } as EngineApi;
  try {
    const old = auth.authenticate(bearer, false)!;
    const facade = auth.bind("engine-a", api, old.id);
    auth.run(old, () => facade.open("session-a"));
    const call = () => facade.credentials!.call("request", login, { type: "controller", verified: false, label: "test" });
    await auth.run(old, call);
    const original = current!;
    assert.ok(original());
    bearer = "Bearer new";
    assert.throws(() => auth.run(old, call));
    assert.equal(auth.authenticate("Bearer old", false), undefined);
    await auth.run(auth.authenticate(bearer, false)!, call);
    assert.ok(original());
    policyRevision++;
    assert.equal(original(), false);
  } finally {
    auth.close();
  }
});

test("automatic OAuth access follows live registration and filters workspaces, grants and processes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reach-automatic-"));
  const store = new ConsoleStore(dir);
  const access = new ClientAccess(store);
  const auth = new ClientAuthorization(access, owner, () => ({ id: "app" }), undefined, () => {});
  try {
    store.db.exec("INSERT INTO oauth_clients(id,name,redirect_uris,auth_method,created_at) VALUES ('app','App','[]','none',1)");
    access.approveOAuth("app", "App");
    const principal = auth.authenticate("Bearer fixture", false)!;
    const registry = new Map<string, EngineApi>();
    const devices = auth.engines(registry, principal.id);
    assert.equal(devices.size, 0);
    let state: EngineStatus = { status: "none", engineVersion: null };
    let forwarded = 0;
    const ok = () => ({ statusCode: 200, payload: {} });
    registry.set("later", {
      status: () => state,
      open: sessionId => {
        state = { ...state, status: "ready", sessionId, methods: ["fs.read", "fs.write", "process.run", "skill.list"],
          workspaces: ["docs", "Default"], processWorkspaces: ["docs"] };
        return ok();
      },
      renew: ok, close: ok, grant: ok, processGrant: ok,
      rpc: async body => {
        forwarded++;
        const result = body.method === "process.run" ? { processId: "mine" } :
          { processes: ["mine", "foreign"].map(processId => ({ processId, workspace: "default" })) };
        return { statusCode: 200, payload: { result } };
      },
    });
    await auth.run(principal, async () => {
      const device = devices.get("later")!;
      assert.equal(device.open("session").statusCode, 200);
      assert.deepEqual(device.status().workspaces, []);
      assert.deepEqual(device.status().methods, ["fs.read", "fs.write", "process.run"]);
      state.workspaces = ["default", "docs"];
      assert.deepEqual(device.status().workspaces, ["default"]);
      assert.deepEqual(device.status().processWorkspaces, []);
      assert.equal(device.grant("session", "docs", "x", "fs.write").statusCode, 403);
      assert.equal(device.processGrant!("session", { workspace: "docs" }).statusCode, 403);
      const call = async (method: string, params: object) => (await device.rpc({ method, params })).payload;
      for (const body of [await call("fs.read", { workspace: "docs" }),
        await call("tool.call", { name: "fs.read", arguments: { workspace: "docs" } })]) {
        assert.deepEqual(body.error, { code: "PERMISSION_DENIED" });
      }
      assert.deepEqual((await call("process.logs", { processId: "foreign" })).error, { code: "PROCESS_NOT_FOUND" });
      assert.equal(forwarded, 0);
      state.processWorkspaces = ["default", "docs"];
      assert.deepEqual(device.status().processWorkspaces, ["default"]);
      assert.equal((await call("process.run", { workspace: "default" })).error, undefined);
      assert.deepEqual((await call("process.list", {})).result, { processes: [{ processId: "mine", workspace: "default" }] });
      registry.delete("later");
      assert.equal(devices.get("later"), undefined);
    });
  } finally {
    auth.close(); access.close(); store.close(); rmSync(dir, { recursive: true, force: true });
  }
});

const unlock = { consumerId: "desktop", operation: "unlock", target: "desktop-lab" };
const unlockArgs = { deviceId: "engine-a", ...unlock };
async function desktopClient(t: import("node:test").TestContext, connect = true) {
  const f = await fixture({ vault: true, desktopTestEngine: "engine-a" });
  t.after(() => f.close());
  await f.setup();
  const store = new ConsoleStore(f.directory);
  const access = new ClientAccess(store, Date.now, () => {});
  t.after(() => { access.close(); store.close(); });
  store.db.exec(`INSERT INTO oauth_clients(id,name,redirect_uris,auth_method,created_at,approved_at)
    VALUES ('example-client','Example','[]','none',1,2)`);
  const { id } = access.approveOAuth("example-client", "Example");
  const issue = (family: string, actor: number | null) => {
    const token = "reach_at_" + "x".repeat(7) + randomUUID();
    store.db.prepare(`INSERT INTO oauth_tokens(digest,kind,client_id,family,expires_at,subject_id)
      VALUES (?,'access','example-client',?,?,?)`).run(credentialDigest(token), family, Date.now() + 3600000, actor);
    return token;
  };
  const token = issue("original", 1);
  for (const params of [unlock, login]) await f.consoleCall("vault/assignments", {
    ...params, principalId: id, engineId: "engine-a", approverId: 1, revision: "ab".repeat(32),
    keyId: createHash("sha256").update(Buffer.alloc(32, 17)).digest("hex"),
  });
  const c = await f.mcp(token, true);
  if (connect) {
    const cold = await c.tool("credential_request", unlockArgs);
    assert.match(await cold.text(), /connecting/);
    await f.engine();
  }
  const reply = (body: object, bearer = token) => fetch(f.url + "/mcp", {
    method: "POST", headers: { ...c.sessionHeaders, authorization: "Bearer " + bearer }, body: JSON.stringify(body),
  });
  const start = async () => {
    const res = await c.tool("credential_request", unlockArgs);
    const requestId = c.lastRequestId;
    assert.equal(res.headers.get("content-type"), "text/event-stream");
    const reader = res.body!.getReader();
    const read = async () => {
      const part = await reader.read();
      assert.ok(!part.done);
      return JSON.parse(Buffer.from(part.value).toString().slice(6));
    };
    const prompt = await read();
    assert.equal(prompt.method, "elicitation/create");
    assert.match(prompt.params.url, /^https:\/\/gateway\.example\.com\/console\/#vault\/[0-9a-f]{64}$/);
    const locator = prompt.params.url.split("/").pop();
    const answer = (result: object, bearer?: string) => reply({ jsonrpc: "2.0", id: prompt.id, result }, bearer);
    const cancel = (bearer?: string) => reply({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } }, bearer);
    const finish = async () => {
      const last = await read();
      assert.ok((await reader.read()).done);
      assert.ok(!JSON.stringify(last).includes(locator));
      assert.doesNotMatch(JSON.stringify(last), /sentinel|approvalUrl|#vault/);
      return last.result.content[0].text;
    };
    return { locator, answer, cancel, finish, reader };
  };
  return { f, c, token, issue, start, store };
}

test("private desktop diagnostics correlate the failing call with its own negotiation and redact client data", async t => {
  const { f, token, issue, start } = await desktopClient(t);
  const form = await f.mcp(issue("unbound-form", null), false, "2025-06-18", { name: "Claude-Code", version: "sentinel" },
    { elicitation: { form: { password: "sentinel" } } });
  const unbound = await f.mcp(issue("unbound", null), true, "sentinel", { name: "Claude-Code sentinel", version: "sentinel" });
  const events = () => f.diagnostics.map(line => JSON.parse(line));
  assert.deepEqual(events().slice(-2), [
    { event: "mcp.initialize", diagnosticId: form.initializeId, client: "claude", offered: "2025-06-18",
      negotiated: "2025-06-18", urlDeclared: false, urlCapable: false, appCapable: false },
    { event: "mcp.initialize", diagnosticId: unbound.initializeId, client: "other", offered: "other",
      negotiated: "2025-11-25", urlDeclared: true, urlCapable: true, appCapable: false },
  ]);
  for (const [client, reason] of [[form, "grant_missing"], [unbound, "grant_missing"]] as const) {
    const response = await client.tool("credential_request", unlockArgs);
    const body = await response.text();
    assert.match(body, /CREDENTIAL_UNAVAILABLE/);
    assert.ok(!body.includes(reason));
    assert.deepEqual(events().at(-1), {
      event: "mcp.desktop.rejected", diagnosticId: response.headers.get("x-reach-diagnostic-id"),
      initializeDiagnosticId: client.initializeId, reason,
    });
  }
  assert.equal(f.forwarded.length, 0);
  const { locator, answer, finish } = await start();
  assert.equal((await answer({ action: "decline" })).status, 202);
  assert.equal(await finish(), "CREDENTIAL_UNAVAILABLE");
  assert.equal(events().at(-1).reason, "navigation_incomplete");
  for (const value of [token, locator, "sentinel", "#vault", "decline", unlock.target, form.sessionHeaders["mcp-session-id"]])
    assert.ok(!f.diagnostics.join("").includes(value));
  assert.doesNotMatch(JSON.stringify(f.events.replay(0)), /url_capability_missing|grant_missing|navigation_incomplete/);
});

test("desktop approval preserves negotiation and protects direct requests without affecting login", async t => {
  const { f, c, token, issue } = await desktopClient(t);
  const legacy = await f.mcp(token);
  assert.equal(legacy.sessionHeaders["mcp-protocol-version"], "2025-06-18");
  assert.equal(c.sessionHeaders["mcp-protocol-version"], "2025-11-25");
  const march = await f.mcp(token, true, "2025-03-26");
  assert.equal(march.sessionHeaders["mcp-protocol-version"], "2025-03-26");
  const stale = await fetch(f.url + "/mcp", {
    method: "POST", headers: { ...c.sessionHeaders, "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }),
  });
  assert.equal(stale.status, 400);
  const unbound = await f.mcp(issue("legacy", null), true);
  assert.match(await (await unbound.tool("credential_request", unlockArgs)).text(), /CREDENTIAL_UNAVAILABLE/);
  assert.match(await (await c.tool("credential_request", { ...unlockArgs, subject: 1 })).text(), /INVALID_PARAMS/);
  assert.match(await (await c.tool("credential_request", { ...unlockArgs, target: "foreign" })).text(), /PERMISSION_DENIED/);
  assert.equal(JSON.parse(f.diagnostics.at(-1)!).reason, "policy_denied");
  const { sessionId } = await f.status(token);
  const direct = await f.post(token, "/session/credential?engineId=engine-a", { sessionId, action: "request", params: unlock });
  const receipt = await direct.json() as Record<string, unknown>;
  assert.equal(receipt.approvalDelivery, "console");
  assert.equal(receipt.approvalUrl, undefined);
  assert.equal(f.forwarded.length, 2);
  assert.match(await (await c.tool("credential_request", { deviceId: "engine-a", ...login })).text(), /approvalUrl/);
});

test("dedicated OAuth prompt binds both the reply and handle to one grant", async t => {
  const { f, c, issue, start } = await desktopClient(t);
  const other = issue("other", 1);
  const { locator, answer, cancel, finish } = await start();
  assert.equal((await cancel(other)).status, 202);
  assert.equal((await answer({ action: "accept" }, other)).status, 400);
  assert.equal((await answer({ action: "accept", content: {} })).status, 202);
  const receipt = JSON.parse(await finish());
  assert.deepEqual(Object.keys(receipt).sort(), ["approvalDelivery", "authorizationId", "expiresAt", "state"]);
  assert.equal(receipt.approvalDelivery, "elicitation");
  assert.equal(receipt.state, "requested");
  const ref = { deviceId: "engine-a", authorizationId: receipt.authorizationId };
  assert.match(await (await c.tool("credential_status", ref)).text(), /requested/);
  const review = await f.consoleCall("vault/lookup", { locator });
  assert.equal(review.canSave || review.canReuse, false);
  await f.consoleCall("vault/decision", { locator, revision: review.revision, action: "approve", payload: "11".repeat(49) });
  const another = await f.mcp(other);
  assert.match(await (await another.tool("credential_status", ref)).text(), /CREDENTIAL_NOT_FOUND/);
  const renewed = await f.mcp(issue("original", 1));
  assert.match(await (await renewed.tool("credential_status", ref)).text(), /handle/);
  assert.equal(f.forwarded.filter(m => m.method === "credential.deposit").length, 1);
  assert.ok(!JSON.stringify(f.events.replay(0)).includes(locator));
});

test("cancelling the original call revokes the pending authorization once without closing SSE first", async t => {
  const { f, start } = await desktopClient(t);
  const { cancel, answer, finish } = await start();
  assert.equal((await cancel()).status, 202);
  assert.equal(await finish(), "CREDENTIAL_UNAVAILABLE");
  assert.equal((await answer({ action: "accept" })).status, 400);
  await f.waitFor(async () => f.forwarded.some(m => m.method === "credential.revoke"));
  assert.deepEqual(f.forwarded.map(m => m.method), ["credential.prepare", "credential.prepare", "credential.revoke"]);
});

test("early approval page can retry only after navigation is accepted", async t => {
  const { f, start } = await desktopClient(t);
  const { locator, answer, finish } = await start();
  assert.deepEqual(await f.consoleCall("vault/lookup", { locator }), { state: "awaiting_navigation" });
  assert.equal((await answer({ action: "accept" })).status, 202);
  await finish();
  const review = await f.consoleCall("vault/lookup", { locator });
  assert.equal(review.scope.mode, "once");
  assert.ok(review.revision);
});

test("pending approval survives access expiry until the same grant refreshes", async t => {
  const { f, c, start, store } = await desktopClient(t);
  const refresh_token = randomUUID();
  store.db.prepare(`INSERT INTO oauth_tokens(digest,kind,client_id,family,expires_at,subject_id)
    VALUES (?,'refresh','example-client','original',?,1)`).run(credentialDigest(refresh_token), Date.now() + 3600000);
  const { locator, answer, finish } = await start();
  await answer({ action: "accept" });
  const { authorizationId } = JSON.parse(await finish());
  const ref = { deviceId: "engine-a", authorizationId };
  store.db.exec("UPDATE oauth_tokens SET expires_at=0 WHERE kind='access'");
  assert.equal((await c.tool("credential_status", ref)).status, 401);
  // Lookup sweeps invalid grants before the caller has refreshed.
  assert.ok((await f.consoleCall("vault/lookup", { locator })).revision);
  const response = await fetch(f.url + "/oauth/token", {
    method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", client_id: "example-client", refresh_token }),
  });
  assert.equal(response.status, 200);
  const { access_token } = await response.json() as { access_token: string };
  const renewed = await f.mcp(access_token);
  assert.match(await (await renewed.tool("credential_status", ref)).text(), /requested/);
  assert.ok(!f.forwarded.some(m => m.method === "credential.revoke"));
  store.db.exec("UPDATE oauth_tokens SET expires_at=0 WHERE used_at IS NULL");
  await f.waitFor(async () => f.forwarded.some(m => m.method === "credential.revoke"));
});

test("unsuccessful URL navigation never creates a second approval path", async t => {
  const { f, token, start } = await desktopClient(t);
  for (const result of [{ action: "decline" }, { action: "cancel" }, { action: "accept", content: { field: "sentinel" } }]) {
    const p = await start();
    assert.equal((await p.answer(result)).status, 202);
    assert.equal(await p.finish(), "CREDENTIAL_UNAVAILABLE");
  }
  const last = await start();
  await last.reader.cancel();
  await f.waitFor(async () => f.forwarded.filter(m => m.method === "credential.revoke").length === 4);
  assert.equal(f.forwarded.filter(m => m.method === "credential.prepare").length, 8);
  assert.deepEqual((await f.consoleCall("vault/pending", {})).requests, []);
  assert.equal(f.forwarded.some(m => m.method === "credential.deposit"), false);
});

for (const update of ["disabled=1", "role='user'"]) {
  test("pending navigation stops on loss of admin eligibility " + update, async t => {
    const { start, store, f } = await desktopClient(t);
    const prompt = await start();
    store.db.exec("UPDATE users SET " + update + " WHERE id=1");
    assert.equal(await prompt.finish(), "CREDENTIAL_UNAVAILABLE");
    assert.ok((await prompt.answer({ action: "accept" })).status >= 400);
    assert.ok(!f.forwarded.some(m => m.method === "credential.deposit"));
  });
}

test("bundled stdio uses the same console inbox and honors revoked assignments", async t => {
  const { f, token } = await desktopClient(t, false);
  const replies: Record<string, any>[] = [];
  const devices = [{ id: "fixture", engineId: "engine-a", gatewayUrl: f.url, controllerToken: token }];
  const server = new McpServer(
    { devices, toolMode: "static", readyTimeoutMs: 2500, readyPollMs: 5, renewSkewMs: 60000, requestTimeoutMs: 2000 },
    message => replies.push(message),
  );
  const tool = async (id: number, name: string, params = {}) => {
    await server.receive({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: { deviceId: "fixture", ...params } } });
    return replies.find(m => m.id === id)!.result.content[0].text;
  };
  try {
    await server.receive({ jsonrpc: "2.0", id: 1, method: "initialize" });
    const selected = tool(2, "pick_device");
    await f.waitFor(async () => (await f.status(owner)).status === "wanted");
    await f.engine();
    await selected;
    const receipt = JSON.parse(await tool(3, "credential.request", unlock));
    assert.equal(receipt.approvalDelivery, "console");
    assert.equal(receipt.approvalUrl, undefined);
    assert.equal(f.forwarded.length, 2);
    const { assignments } = await f.consoleCall("vault/assignments");
    const entry = assignments.find((a: { operation: string }) => a.operation === "unlock");
    await f.consoleCall("vault/assignments", { id: entry.id }, "DELETE");
    assert.equal(await tool(4, "credential.request", unlock), "PERMISSION_DENIED");
    assert.match(await tool(5, "credential.request", login), /approvalUrl/);
    assert.equal(f.forwarded.filter(m => m.method === "credential.prepare").length, 4);
    assert.deepEqual((await f.consoleCall("vault/pending", {})).requests, []);
  } finally { await server.shutdown(); }
});

const appExtension = { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } };
for (const [label, version, capabilities, delivery] of [
  ["unknown", "2025-11-25", { extensions: appExtension, elicitation: { url: {} } }, "app"],
  ["desktop", "2025-06-18", { extensions: appExtension }, "app"],
  ["claude", "2025-11-25", { elicitation: { form: {} } }, "console"],
  ["codex", "2025-06-18", { elicitation: { url: {} } }, "console"],
  ["chatgpt", "2025-11-25", { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: "text/html;profile=mcp-app" } } }, "console"],
] as const) {
  test("desktop delivery follows negotiated capabilities for " + label, async t => {
    const { f, token, issue } = await desktopClient(t);
    const c = await f.mcp(token, false, version, { name: label, version: "1" }, capabilities);
    const list = (await (await c.request("tools/list")).json() as any).result.tools;
    const ui = list.find((tool: any) => tool.name === "credential_request")._meta?.ui;
    assert.equal(!!c.serverCapabilities.resources, delivery === "app");
    assert.equal(!!ui, delivery === "app");
    if (ui) {
      const resources = (await (await c.request("resources/list")).json() as any).result.resources;
      assert.equal(resources.length, 1);
      assert.equal(resources[0].uri, ui.resourceUri);
      const read = (await (await c.request("resources/read", { uri: ui.resourceUri })).json() as any).result.contents[0];
      assert.equal(read.mimeType, "text/html;profile=mcp-app");
      assert.match(read.text, /https:\/\/gateway\.example\.com\/console\/approvals/);
      assert.doesNotMatch(read.text, /#vault|authorizationId|approvalUrl|desktop-lab/);
      const other = await c.request("resources/read", { uri: "ui://unknown/test" });
      assert.ok((await other.json() as any).error);
    }
    const response = await c.tool("credential_request", unlockArgs);
    assert.equal(response.headers.get("content-type"), "application/json");
    const result = (await response.json() as any).result;
    const receipt = JSON.parse(result.content[0].text);
    assert.equal(receipt.approvalDelivery, delivery);
    assert.equal(receipt.approvalsUrl, delivery === "console" ? "https://gateway.example.com/console/approvals" : undefined);
    assert.equal(receipt.approvalUrl, undefined);
    assert.deepEqual(result.structuredContent, ui ? {
      deviceId: unlockArgs.deviceId, expiresAt: receipt.expiresAt, approvalDelivery: "app",
    } : undefined);
    const { requests } = await f.consoleCall("vault/pending", {});
    assert.equal(requests.length, 1);
    const [{ locator }] = requests;
    assert.ok(locator);
    assert.ok(!JSON.stringify([result, f.diagnostics, f.events.replay(0)]).includes(locator));
    const ref = { deviceId: unlockArgs.deviceId, authorizationId: receipt.authorizationId };
    const other = await f.mcp(issue("different", 1));
    assert.match(await (await other.tool("credential_status", ref)).text(), /CREDENTIAL_NOT_FOUND/);
    const review = await f.consoleCall("vault/lookup", { locator });
    assert.equal(review.canSave || review.canReuse, false);
    assert.equal(review.scope.mode, "once");
    await f.consoleCall("vault/decision", { locator, revision: review.revision, action: "approve", payload: "11".repeat(49) });
    assert.deepEqual((await f.consoleCall("vault/pending", {})).requests, []);
    assert.match(await (await c.tool("credential_status", ref)).text(), /handle/);
    assert.equal(f.forwarded.filter(m => m.method === "credential.deposit").length, 1);
  });
}
