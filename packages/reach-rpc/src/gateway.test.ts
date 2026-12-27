import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { connect, type Socket } from "node:net";
import { createServer, type IncomingMessage } from "node:http";
import { PassThrough } from "node:stream";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import WebSocket, { WebSocketServer } from "ws";
import { SessionRpcForwarder } from "./gateway-forwarder.js";
import { EngineSessionState } from "./gateway-state.js";
import { GrantStore } from "./grants.js";
import { SessionLiveness } from "./session-liveness.js";
import { GATEWAY_VERSION } from "./version.js";
import {
  createGateway,
  type GatewayOptions,
  DEFAULT_HEARTBEAT_INTERVAL_SECONDS,
  SESSION_WANTED_HEARTBEAT_INTERVAL_SECONDS,
  MAX_HTTP_BODY_BYTES,
  MAX_WEBSOCKET_TEXT_BYTES,
  MAX_PENDING_RPCS,
  normalizeWorkspacePath,
} from "./gateway.js";

const repositoryRoot = fileURLToPath(new URL("../../..", import.meta.url));

test("Gateway WebSocket limit matches the shared serialized response budget", async () => {
  const limits = JSON.parse(await fs.readFile(join(repositoryRoot, "fixtures/rpc-limits.json"), "utf8")) as { maxSerializedResponseBytes: number };
  assert.equal(MAX_WEBSOCKET_TEXT_BYTES, limits.maxSerializedResponseBytes);
});

test("refusing an upgrade handles socket errors in both routing and Engine checks", () => {
  const gateway = createGateway({ logger: () => {} });
  try {
    for (const url of ["/session?engineId=missing", "/session"]) {
      const socket = new PassThrough();
      const request = { method: "GET", url, headers: {}, socket } as unknown as IncomingMessage;
      gateway.emit("upgrade", request, socket, Buffer.alloc(0));
      assert.match(socket.read().toString(), /^HTTP\/1.1 401/);
      socket.emit("error", new Error("connection closed"));
      assert.ok(socket.destroyed);
    }
  } finally { gateway.close(); }
});

test("malformed HTTP targets and Engine JSON cannot terminate the Gateway process or another session", async () => {
  const controllerToken = "c".repeat(48);
  const engines = [{ engineId: "a", engineToken: "a".repeat(48) }, { engineId: "b", engineToken: "b".repeat(48) }];
  const options = { authentication: { controllerToken, ...engines[0]! }, engines: [engines[1]!] };
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { createGateway } from ${JSON.stringify(new URL("./gateway.js", import.meta.url).href)};
    const server = createGateway({ ...${JSON.stringify(options)}, logger: () => {} });
    server.listen(0, "127.0.0.1", () => process.send(server.address().port));
  `], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  let diagnostics = "";
  child.stderr?.on("data", chunk => { diagnostics += chunk; });
  const exit = once(child, "exit");
  const peers: WebSocket[] = [];
  try {
    const [port] = await once(child, "message", { signal: AbortSignal.timeout(5000) });
    const baseUrl = `http://127.0.0.1:${port}`;
    const post = (engineId: string, path: string, body: unknown, token = controllerToken) => fetch(`${baseUrl}${path}?engineId=${engineId}`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(3000),
    });
    for (const engine of engines) {
      await post(engine.engineId, "/session/open", {});
      const lease = await (await post(engine.engineId, "/heartbeat", { device: { id: engine.engineId } }, engine.engineToken)).json() as { endpoint: string; token: string; sessionId: string };
      const endpoint = new URL(lease.endpoint, wsBaseUrl(baseUrl));
      endpoint.searchParams.set("token", lease.token);
      const peer = new WebSocket(endpoint); peers.push(peer);
      await once(peer, "open");
      peer.send(JSON.stringify({ type: "session.ready", protocol: "reach-rpc", version: "1.0", sessionId: lease.sessionId, engineId: engine.engineId, workspaces: ["fixture"], methods: ["fs.read"] }));
      attachMockEngine(peer);
      await waitUntil(async () => (await (await fetch(`${baseUrl}/session/status?engineId=${engine.engineId}`, { headers: { authorization: `Bearer ${controllerToken}` } })).json() as { status: string }).status === "ready");
    }
    async function checkOtherSession(): Promise<void> {
      assert.equal(child.exitCode, null, diagnostics);
      assert.equal((await fetch(`${baseUrl}/healthz`)).status, 200);
      const reply = await post("b", "/session/rpc", rpcBody(`healthy-${Math.random()}`, "fs.read", { workspace: "fixture", path: "note.txt" }));
      assert.equal(reply.status, 200, diagnostics);
    }
    for (const upgrade of [false, true]) {
      const raw = connect(Number(port), "127.0.0.1");
      let response = "";
      raw.on("data", chunk => { response += chunk; });
      raw.on("error", () => {});
      const closed = once(raw, "close");
      await once(raw, "connect");
      raw.end(`GET http://[ HTTP/1.1\r\nHost: localhost\r\nConnection: ${upgrade ? "Upgrade" : "close"}\r\n${upgrade ? "Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\n" : ""}\r\n`);
      await closed;
      assert.match(response, /^HTTP\/1\.1 400/, diagnostics);
      await checkOtherSession();
    }
    for (const value of [null, [], "text", 1, true, { type: "response", requestId: 1 }, { type: "response", requestId: "r" }, { type: "session.ready" }]) {
      const rejected = once(peers[0]!, "message");
      peers[0]!.send(JSON.stringify(value));
      const [message] = await rejected;
      assert.equal(JSON.parse(String(message)).error.code, "INVALID_PARAMS");
      await checkOtherSession();
    }
  } finally {
    for (const peer of peers) peer.terminate();
    child.kill();
    await exit;
  }
});

async function withGateway(
  check: (baseUrl: string) => Promise<void>,
  options: GatewayOptions = {},
): Promise<void> {
  const server = createGateway(options);
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("gateway did not bind to a TCP port");
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    await check(baseUrl);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
}

function wsBaseUrl(baseUrl: string): string {
  return baseUrl.replace("http://", "ws://");
}

test("Gateway reports its own version and the last accepted Engine version without opening a session", async () => {
  await withGateway(async (url) => {
    const health = await (await fetch(`${url}/healthz`)).json() as { gatewayVersion: string };
    assert.equal(health.gatewayVersion, GATEWAY_VERSION);
    const status = () => fetch(`${url}/session/status`).then((response) => response.json()) as Promise<{ status: string; gatewayVersion: string; engineVersion: string | null }>;
    assert.equal((await status()).engineVersion, null);
    const heartbeat = (engineVersion?: unknown) => fetch(`${url}/heartbeat`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ device: { id: "engine", engineVersion } }),
    });
    assert.equal((await heartbeat("1.2.3")).status, 200);
    assert.equal((await status()).gatewayVersion, GATEWAY_VERSION);
    assert.equal((await status()).engineVersion, "1.2.3");
    assert.equal((await status()).status, "none");
    assert.equal((await heartbeat(123)).status, 400);
    assert.equal((await status()).engineVersion, "1.2.3");
    await heartbeat();
    assert.equal((await status()).engineVersion, null);
  });
});

test("remote Gateway separates controller and Engine credentials and binds device identity", async () => {
  const controllerToken = "c".repeat(48);
  const engineToken = "e".repeat(48);
  const engineId = "mac-engine";
  await withGateway(async (url) => {
    assert.equal((await fetch(`${url}/healthz`)).status, 200);
    for (const path of ["/session/status", "/session/open", "/session/renew", "/session/close", "/session/rpc", "/grants"]) {
      for (const token of [undefined, engineToken, "wrong"]) {
        const response = await fetch(`${url}${path}`, { method: "POST", headers: token ? { authorization: `Bearer ${token}` } : {} });
        assert.equal(response.status, 401, path);
      }
    }
    const heartbeat = (token: string, id: string) => fetch(`${url}/heartbeat`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ device: { id } }),
    });
    assert.equal((await heartbeat(controllerToken, engineId)).status, 401);
    assert.equal((await heartbeat(engineToken, "another-device")).status, 403);
    assert.deepEqual(await (await heartbeat(engineToken, engineId)).json(), { intervalSeconds: 15 });
    const opened = await fetch(`${url}/session/open`, { method: "POST", headers: { authorization: `Bearer ${controllerToken}`, "content-type": "application/json" }, body: "{}" });
    assert.equal(opened.status, 200);
    const lease = await (await heartbeat(engineToken, engineId)).json() as { endpoint: string; token: string; sessionId: string };
    const socket = new WebSocket(`${wsBaseUrl(url)}${lease.endpoint}?token=${lease.token}`);
    await once(socket, "open");
    const ready = { type: "session.ready", protocol: "reach-rpc", version: "1.0", sessionId: lease.sessionId, engineId, workspaces: ["default"], methods: ["fs.read"] };
    const rejected = once(socket, "message");
    socket.send(JSON.stringify({ ...ready, engineId: "another-device" }));
    await rejected;
    const status = () => fetch(`${url}/session/status`, { headers: { authorization: `Bearer ${controllerToken}` } }).then((response) => response.json()) as Promise<{ status: string }>;
    assert.equal((await status()).status, "connecting");
    socket.send(JSON.stringify(ready));
    for (let attempt = 0; attempt < 20 && (await status()).status !== "ready"; attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal((await status()).status, "ready");
    socket.close();
    await once(socket, "close");
  }, { authentication: { controllerToken, engineToken, engineId }, heartbeatIntervalSeconds: 15 });
});

test("Gateway refuses incomplete or shared remote credentials", () => {
  assert.throws(() => createGateway({ authentication: { controllerToken: "same".repeat(12), engineToken: "same".repeat(12), engineId: "mac" } }));
  assert.throws(() => createGateway({ authentication: { controllerToken: "short", engineToken: "e".repeat(48), engineId: "mac" } }));
});

async function openEngineSession(
  baseUrl: string,
  options: { ready?: boolean; autoPong?: boolean } = {},
): Promise<{ socket: WebSocket; sessionId: string; endpoint: string; token: string }> {
  await fetch(`${baseUrl}/session-wanted`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ wanted: true }),
  });
  const heartbeat = await fetch(`${baseUrl}/heartbeat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ device: { id: "engine-1" } }),
  });
  const session = await heartbeat.json() as { endpoint: string; token: string; sessionId: string; leaseExpiresAt: string };
  const socket = new WebSocket(`${wsBaseUrl(baseUrl)}${session.endpoint}?token=${session.token}`, { autoPong: options.autoPong ?? true });
  await once(socket, "open");
  if (options.ready !== false) {
    // A live Engine announces readiness before the Gateway forwards RPC.
    socket.send(JSON.stringify({
      type: "session.ready",
      protocol: "reach-rpc",
      version: "1.0",
      sessionId: session.sessionId,
      engineId: "test-engine",
      workspaces: ["fixture"],
      methods: ["fs.read", "fs.write", "fs.edit", "fs.list", "fs.stat", "fs.glob", "fs.grep"],
    }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return { socket, ...session };
}

/** Minimal Model B engine peer: announces readiness and answers Gateway-forwarded requests. */
function attachMockEngine(
  socket: WebSocket,
  handler?: (envelope: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>>,
): void {
  socket.on("message", async (data) => {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(data.toString()) as Record<string, unknown>;
    } catch {
      return;
    }
    if (message.type !== "request") return;
    const requestId = message.requestId;
    if (typeof requestId !== "string") return;

    if (message.method === "session.complete") {
      socket.send(JSON.stringify({ type: "response", requestId, result: { ok: true } }));
      socket.send(JSON.stringify({ type: "job.done" }));
      return;
    }

    try {
      const reply = handler
        ? await handler(message)
        : { type: "response", requestId, result: { ok: true, method: message.method } };
      socket.send(JSON.stringify(reply));
    } catch (error) {
      const code = error instanceof Error ? error.message : "INVALID_PARAMS";
      socket.send(JSON.stringify({ type: "error", requestId, error: { code } }));
    }
  });
}

function rpcBody(requestId: string, method: string, params: unknown, permission?: unknown): Record<string, unknown> {
  return {
    requestId,
    method,
    params,
    ...(permission === undefined ? {} : { permission }),
  };
}

test("Gateway checks process grants before HTTP forwarding and stamps claim type", async () => {
  await withGateway(async (url) => {
    const { socket } = await openEngineSession(url);
    let forwarded = 0;
    attachMockEngine(socket, (envelope) => {
      forwarded++;
      return { type: "response", requestId: envelope.requestId, result: { permission: envelope.permission } };
    });
    const post = async (path: string, body: unknown) => (await fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json() as Promise<any>;
    const status = await (await fetch(`${url}/session/status`)).json() as { sessionId: string };
    const params = { workspace: "fixture", script: "main.cjs", launchId: "launch" };
    const wrapped = { name: "process.run", arguments: params };
    assert.equal((await post("/session/rpc", rpcBody("forged-run", "tool.call", wrapped, { grantId: "forged", kind: "execute" }))).error.code, "PERMISSION_DENIED");
    assert.equal(forwarded, 0);
    const grant = await post("/grants", { kind: "execute", sessionId: status.sessionId, ...params });
    assert.equal((await post("/session/rpc", rpcBody("allowed-run", "tool.call", wrapped, { grantId: grant.grantId, kind: "control" }))).result.permission.kind, "execute");
    assert.equal(forwarded, 1);
    const nested = { name: "tool.call", arguments: wrapped };
    assert.equal((await post("/session/rpc", rpcBody("nested-run", "tool.call", nested, { grantId: grant.grantId }))).error.code, "INVALID_PARAMS");
    assert.equal(forwarded, 1);
    socket.close(); await once(socket, "close");
  });
});

test("session controls bind pending intent and reject a replacement id", async () => {
  await withGateway(async (baseUrl) => {
    const post = (path: string, body: unknown) => fetch(`${baseUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const opened = await post("/session/open", { sessionId: "intent-a" });
    assert.equal((await opened.json() as { sessionId: string }).sessionId, "intent-a");
    assert.equal((await post("/session/close", { sessionId: "intent-b" })).status, 409);
    assert.equal((await (await fetch(`${baseUrl}/session/status`)).json() as { status: string }).status, "wanted");
    assert.equal((await post("/session/close", { sessionId: "intent-a" })).status, 200);
  });
});

test("reopening an intent preserves pending credentials and rejects another owner", async () => {
  await withGateway(async (baseUrl) => {
    const post = (path: string, body: unknown) => fetch(`${baseUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    await post("/session/open", { sessionId: "intent-a" });
    assert.equal((await post("/session/open", { sessionId: "intent-b" })).status, 409);
    const before = await (await post("/heartbeat", { device: { id: "engine" } })).json();
    assert.equal((await post("/session/open", { sessionId: "intent-a" })).status, 200);
    assert.equal((await post("/session-wanted", { wanted: true })).status, 200);
    assert.equal((await post("/session/open", {})).status, 200);
    assert.equal((await post("/session/open", { sessionId: "intent-b" })).status, 409);
    const after = await (await post("/heartbeat", { device: { id: "engine" } })).json();
    assert.deepEqual(after, before);
    assert.equal((after as { sessionId: string }).sessionId, "intent-a");
    // The preserved token must still connect the Engine.
    const socket = new WebSocket(`${wsBaseUrl(baseUrl)}${(after as { endpoint: string }).endpoint}?token=${(after as { token: string }).token}`);
    await once(socket, "open");
    socket.close();
    await once(socket, "close");
  });
});

test("Gateway binds one RPC deadline and never forwards expired work", async () => {
  await withGateway(async (baseUrl) => {
    const { socket } = await openEngineSession(baseUrl);
    let forwarded = 0;
    attachMockEngine(socket, (envelope) => {
      forwarded += 1;
      assert.ok(typeof envelope.deadlineAt === "string");
      assert.ok(Date.parse(envelope.deadlineAt as string) <= Date.now() + 30_000);
      return { type: "response", requestId: envelope.requestId, result: {} };
    });
    const post = (body: unknown) => fetch(`${baseUrl}/session/rpc`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const expired = await post({ ...rpcBody("expired", "fs.read", {}), deadlineAt: "2000-01-01T00:00:00Z" });
    assert.equal((await expired.json() as { error: { code: string } }).error.code, "DEADLINE_EXCEEDED");
    assert.equal(forwarded, 0);
    const live = await post({ ...rpcBody("live", "fs.read", {}), deadlineAt: "2100-01-01T00:00:00Z" });
    assert.equal((await live.json() as { type: string }).type, "response");
    assert.equal(forwarded, 1);
    socket.close();
    await once(socket, "close");
  });
});

test("heartbeat returns the idle interval for device information", async () => {
  await withGateway(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/heartbeat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device: { id: "engine-1", platform: "linux" } }),
    });

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { intervalSeconds: DEFAULT_HEARTBEAT_INTERVAL_SECONDS });
  });
});

test("heartbeat rejects a missing device object", async () => {
  await withGateway(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/heartbeat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device: "engine-1" }),
    });

    assert.equal(response.status, 400);
  });
});

test("session-wanted heartbeat returns one-time session credentials", async () => {
  await withGateway(async (baseUrl) => {
    const control = await fetch(`${baseUrl}/session-wanted`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wanted: true }),
    });
    assert.equal(control.status, 200);
    assert.deepEqual(await control.json(), { wanted: true, status: "wanted" });

    const heartbeat = await fetch(`${baseUrl}/heartbeat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device: { id: "engine-1" } }),
    });
    assert.equal(heartbeat.status, 200);
    const payload = await heartbeat.json() as {
      intervalSeconds: number;
      token: string;
      endpoint: string;
      sessionId: string;
      leaseExpiresAt: string;
    };
    assert.equal(payload.intervalSeconds, SESSION_WANTED_HEARTBEAT_INTERVAL_SECONDS);
    assert.match(payload.token, /^[0-9a-f-]{36}$/);
    assert.match(payload.sessionId, /^[0-9a-f-]{36}$/);
    assert.equal(payload.endpoint, "/session");
    assert.ok(!Number.isNaN(Date.parse(payload.leaseExpiresAt)));

    const repeatedHeartbeat = await fetch(`${baseUrl}/heartbeat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device: { id: "engine-1" } }),
    });
    assert.deepEqual(await repeatedHeartbeat.json(), payload);

    await new Promise<void>((resolve) => {
      const invalid = new WebSocket(`${wsBaseUrl(baseUrl)}${payload.endpoint}?token=invalid`);
      invalid.once("unexpected-response", (_request, response) => {
        response.resume();
        resolve();
      });
      invalid.once("error", () => resolve());
    });
  });
});

test("session-wanted control rejects invalid payloads", async () => {
  await withGateway(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/session-wanted`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wanted: "yes" }),
    });

    assert.equal(response.status, 400);
  });
});

test("session credentials are consumed once and require an explicit re-request", async () => {
  await withGateway(async (baseUrl) => {
    const heartbeat = async (): Promise<{ endpoint?: string; token?: string; intervalSeconds?: number }> => {
      const response = await fetch(`${baseUrl}/heartbeat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device: { id: "engine-1" } }),
      });
      return response.json() as Promise<{ endpoint?: string; token?: string; intervalSeconds?: number }>;
    };
    await fetch(`${baseUrl}/session-wanted`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wanted: true }),
    });
    const first = await heartbeat();
    assert.ok(first.token && first.endpoint);
    const engine = new WebSocket(`${wsBaseUrl(baseUrl)}${first.endpoint}?token=${first.token}`);
    await once(engine, "open");

    // A second connection with the same (now consumed) token is rejected.
    await new Promise<void>((resolve) => {
      const concurrent = new WebSocket(`${wsBaseUrl(baseUrl)}${first.endpoint}?token=${first.token}`);
      concurrent.once("unexpected-response", (_request, response) => {
        response.resume();
        resolve();
      });
      concurrent.once("error", resolve);
    });
    engine.close();
    await once(engine, "close");
    assert.deepEqual(await heartbeat(), { intervalSeconds: DEFAULT_HEARTBEAT_INTERVAL_SECONDS });

    await fetch(`${baseUrl}/session-wanted`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wanted: true }),
    });
    const renewed = await heartbeat();
    assert.ok(renewed.token);
    assert.notEqual(renewed.token, first.token);
  });
});

test("invalid credential deadlines reject asynchronously without reserving or sending a request", async () => {
  const state = new EngineSessionState(Date.now, () => {}, 300_000, "/session");
  let sent = 0;
  const socket = { readyState: WebSocket.OPEN, send() { sent++; } } as unknown as WebSocket;
  state.liveSession = { sessionId: "live", socket, ready: true, closed: false, leaseExpiresAt: Date.now() + 60_000 };
  const forwarder = new SessionRpcForwarder(state, new GrantStore(Date.now), Date.now, 30_000);
  for (const deadlineAt of [undefined, "invalid", new Date(0).toISOString()]) {
    const reply = forwarder.forwardToEngine({ method: "credential.deposit", requestId: "test", deadlineAt }, false);
    await assert.rejects(reply, { code: "VAULT_NOT_SENT" });
  }
  assert.equal(sent, 0);
  assert.equal(forwarder.pendingRpcs.size, 0);
  assert.equal(forwarder.seenRequestIds.size, 0);
  assert.equal(forwarder.timedOutRequestIds.size, 0);
});

test("a failed probe cleans itself up before reporting failure even if the session was replaced", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let complete!: (error: Error) => void;
  const socket = Object.assign(new EventEmitter(), {
    ping(_token: string, _mask: boolean, callback: typeof complete) { complete = callback; },
  });
  const failures: string[] = [];
  const monitor = new SessionLiveness(socket as unknown as WebSocket, { pongMs: 10 }, code => {
    assert.equal(socket.listenerCount("pong"), 0);
    failures.push(code);
  });
  monitor.ready();
  monitor.probe();
  complete(new Error("write failed"));
  complete(new Error("late callback"));
  monitor.closing();
  t.mock.timers.tick(30_000);
  assert.deepEqual(failures, ["SESSION_PING_FAILED"]);
});

test("retirement drains waiters and stale callbacks cannot affect a replacement or another Engine", async t => {
  const emit = WebSocketServer.prototype.emit;
  let retired!: WebSocket;
  const capture = t.mock.method(WebSocketServer.prototype, "emit", function (this: WebSocketServer, event: string | symbol, ...args: unknown[]) {
    if (event === "connection") retired = args[0] as WebSocket;
    return Reflect.apply(emit, this, [event, ...args]);
  });
  const gateway = createGateway({
    logger: () => {},
    authentication: { controllerToken: "c".repeat(48), engineId: "a", engineToken: "a".repeat(48) },
    engines: [{ engineId: "b", engineToken: "b".repeat(48) }],
    liveness: { intervalMs: 40, pongMs: 1000 },
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const address = gateway.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port;
  const engine = (id: string) => gateway.registry.engines.get(id)!;
  const open = async (id: string, sessionId: string) => {
    const { api } = engine(id);
    assert.equal(api.open(sessionId).statusCode, 200);
    const res = await fetch(url + "/heartbeat", {
      method: "POST", headers: { authorization: "Bearer " + id.repeat(48), "content-type": "application/json" },
      body: JSON.stringify({ device: { id } }),
    });
    const lease = await res.json() as { endpoint: string; token: string };
    const endpoint = new URL(lease.endpoint, wsBaseUrl(url));
    endpoint.searchParams.set("token", lease.token);
    const peer = new WebSocket(endpoint, { autoPong: sessionId !== "old" });
    await once(peer, "open");
    peer.send(JSON.stringify({ type: "session.ready", protocol: "reach-rpc", version: "1.0",
      sessionId, engineId: id, workspaces: ["fixture"], methods: ["fs.read"] }));
    await waitUntil(() => api.status().status === "ready");
    return peer;
  };
  const read = (id: string, requestId: string) => engine(id).api.rpc(rpcBody(requestId, "fs.read", { workspace: "fixture", path: "a" }));
  try {
    const old = await open("a", "old");
    capture.mock.restore();
    const [pong] = retired.listeners("pong");
    const [token] = await once(old, "ping");
    const other = await open("b", "other");
    const received = once(old, "message");
    const pending = read("a", "retiring");
    await received;
    const closed = once(old, "close");
    engine("a").retire();
    assert.equal((await pending).statusCode, 503);
    await closed;
    await waitUntil(() => engine("a").api.status().status === "none");
    assert.equal(retired.listenerCount("pong"), 0);
    const replacement = await open("a", "new");
    const requests = Promise.all([once(replacement, "message"), once(other, "message")]);
    const replies = Promise.all([read("a", "same"), read("b", "same")]);
    await requests;
    const response = (source: string) => JSON.stringify({ type: "response", requestId: "same", result: { source } });
    pong.call(retired, token);
    retired.emit("message", Buffer.from(response("stale")), false);
    retired.emit("close", 1006);
    replacement.send(response("new"));
    other.send(response("other"));
    assert.deepEqual((await replies).map(reply => reply.payload.result), [{ source: "new" }, { source: "other" }]);
    await Promise.all([once(replacement, "ping"), once(other, "ping")]);
    assert.equal(engine("a").api.status().status, "ready");
    assert.equal(engine("b").api.status().status, "ready");
  } finally {
    await new Promise<void>(resolve => gateway.close(() => resolve()));
  }
});

test("only matching Pongs keep a ready socket alive and probes never reset application bounds", async () => {
  for (const limits of [{ sessionIdleMs: 200 }, { sessionDurationMs: 200 }]) {
    await withGateway(async url => {
      const { socket } = await openEngineSession(url);
      let pings = 0;
      socket.on("ping", () => pings++);
      const [code] = await once(socket, "close", { signal: AbortSignal.timeout(1500) });
      assert.equal(code, 1008);
      assert.ok(pings >= 2);
    }, { ...limits, liveness: { intervalMs: 35, pongMs: 100 } });
  }
});

test("a slow response extends only the outstanding probe while bytes keep arriving", async () => {
  await withGateway(async url => {
    const { socket } = await openEngineSession(url, { autoPong: false });
    const ping = once(socket, "ping");
    const request = once(socket, "message");
    const pending = fetch(url + "/session/rpc", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(rpcBody("slow", "fs.read", { workspace: "fixture", path: "a" })) });
    await request;
    const [token] = await ping;
    const text = JSON.stringify({ type: "response", requestId: "slow", result: { content: "a".repeat(16384) } });
    for (let i = 0; i < 4; i++) {
      socket.send(text.slice(i * 4096, (i + 1) * 4096), { fin: false });
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    const nextPing = once(socket, "ping", { signal: AbortSignal.timeout(1500) });
    socket.send(text.slice(16384), { fin: true });
    socket.pong(token);
    assert.equal((await pending).status, 200);
    const [next] = await nextPing;
    assert.notDeepEqual(token, next);
    const closed = once(socket, "close", { signal: AbortSignal.timeout(1500) });
    const nextRequest = once(socket, "message");
    const stalled = fetch(url + "/session/rpc", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(rpcBody("stalled", "fs.read", { workspace: "fixture", path: "a" })) });
    await nextRequest;
    socket.send('{"type":"response",', { fin: false });
    assert.equal((await stalled).status, 503);
    await closed;
  }, { liveness: { intervalMs: 100, pongMs: 200 } });
});

test("readiness refresh and a stale Pong cannot extend a probe or reuse its session", async () => {
  await withGateway(async url => {
    const { socket, sessionId } = await openEngineSession(url, { autoPong: false });
    const [first] = await once(socket, "ping");
    socket.pong(first);
    const [second] = await once(socket, "ping");
    assert.notDeepEqual(first, second);
    socket.pong(first);
    socket.send(JSON.stringify({ type:"session.ready", protocol:"reach-rpc", version:"1.0",
      engineId:"test-engine", sessionId, workspaces:["fixture"], methods:["fs.read"] }));
    const pending = fetch(url + "/session/rpc", { method:"POST", headers:{"content-type":"application/json"},
      body:JSON.stringify(rpcBody("stalled","fs.read",{workspace:"fixture",path:"a"})) });
    const closed = once(socket,"close",{signal:AbortSignal.timeout(1500)});
    assert.equal((await pending).status,503);
    await closed;
    await waitForStatus(url,"none");
    const status = await (await fetch(url + "/session/status")).json() as {closureReason:string};
    assert.equal(status.closureReason, "disconnected");
    const next = await openEngineSession(url);
    assert.notEqual(next.sessionId,sessionId);
    attachMockEngine(next.socket);
    await waitForStatus(url,"ready");
    const read = (id: string) => fetch(url + "/session/rpc", {method:"POST", headers:{"content-type":"application/json"},
      body:JSON.stringify(rpcBody(id,"fs.read",{workspace:"fixture",path:"a"}))});
    assert.equal((await read("stalled")).status,409);
    assert.equal((await read("fresh")).status,200);
    next.socket.close();
  }, { liveness:{intervalMs:35,pongMs:130} });
});

test("closing has a hard deadline even if the peer responds to probes", async () => {
  await withGateway(async url => {
    const {socket,sessionId}=await openEngineSession(url);
    await waitForStatus(url,"ready");
    const closed=once(socket,"close",{signal:AbortSignal.timeout(1500)});
    await fetch(url+"/session/close",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({sessionId})});
    await closed;
    await waitForStatus(url,"none");
    assert.equal(((await (await fetch(url+"/session/status")).json()) as {closureReason:string}).closureReason,"disconnected");
  },{liveness:{intervalMs:30,pongMs:100,closeMs:90}});
});

test("shutdown retires an unresponsive upgraded connection", async () => {
  const server=createGateway({logger:()=>{}});
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const address=server.address();
  assert.ok(address && typeof address!=="string");
  const {socket}=await openEngineSession("http://127.0.0.1:"+address.port);
  const closed=once(socket,"close",{signal:AbortSignal.timeout(1500)});
  server.close();
  await closed;
});

test("gateway rejects oversized HTTP bodies and closes oversized, idle, and hard-lived sessions", async () => {
  await withGateway(async (baseUrl) => {
    const oversized = await fetch(`${baseUrl}/heartbeat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device: { payload: "x".repeat(MAX_HTTP_BODY_BYTES) } }),
    });
    assert.equal(oversized.status, 413);

    const { socket: oversizedSocket } = await openEngineSession(baseUrl);
    // maxPayload rejects oversized frames at the ws layer; ignore the resulting error event.
    oversizedSocket.on("error", () => undefined);
    oversizedSocket.send("x".repeat(MAX_WEBSOCKET_TEXT_BYTES + 1));
    const [oversizedCode] = await once(oversizedSocket, "close") as [number];
    assert.equal(oversizedCode, 1009);
    // The client close event can win the server's close handler. Wait until
    // the Gateway has released its live-session binding before opening again.
    await waitForStatus(baseUrl, "none");

    const { socket: idleSocket } = await openEngineSession(baseUrl);
    const [idleCode] = await once(idleSocket, "close") as [number];
    assert.equal(idleCode, 1008);
  }, { sessionIdleMs: 20, sessionDurationMs: 100 });

  await withGateway(async (baseUrl) => {
    const { socket } = await openEngineSession(baseUrl);
    const [code] = await once(socket, "close") as [number];
    assert.equal(code, 1008);
  }, { sessionIdleMs: 100, sessionDurationMs: 20 });
});

test("job completion closes the session and restores the idle heartbeat", async () => {
  const events: string[] = [];
  let resolveSessionClosed: () => void = () => {};
  const sessionClosed = new Promise<void>((resolve) => {
    resolveSessionClosed = resolve;
  });
  await withGateway(async (baseUrl) => {
    const { socket } = await openEngineSession(baseUrl);
    attachMockEngine(socket);
    const complete = await fetch(`${baseUrl}/session/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(rpcBody("done-1", "session.complete", {})),
    });
    assert.equal(complete.status, 200);
    assert.equal((await complete.json() as { type: string }).type, "response");
    await Promise.all([once(socket, "close"), sessionClosed]);

    const trace = events.filter(line => line.startsWith("{")).map(line => JSON.parse(line));
    const dispatch = trace.find(row => row.event === "dispatch");
    assert.ok(trace.some(row => row.event === "terminal" && row.diagnosticId === dispatch.diagnosticId && row.execution === "succeeded" && !row.code));
    assert.deepEqual(events.filter(line => !line.startsWith("{")), [
      "Reach session connected",
      "Reach session ready",
      "Reach session job done",
      "Reach session closed",
    ]);

    const idleHeartbeat = await fetch(`${baseUrl}/heartbeat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device: { id: "engine-1" } }),
    });
    assert.deepEqual(await idleHeartbeat.json(), {
      intervalSeconds: DEFAULT_HEARTBEAT_INTERVAL_SECONDS,
    });
  }, {
    logger: (message) => {
      events.push(message);
      if (message === "Reach session closed") resolveSessionClosed();
    },
  });
});

test("session/rpc requires a live engine and forwards requests", async () => {
  await withGateway(async (baseUrl) => {
    const missing = await fetch(`${baseUrl}/session/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(rpcBody("r1", "fs.read", { workspace: "fixture", path: "note.txt" })),
    });
    assert.equal(missing.status, 409);

    const { socket } = await openEngineSession(baseUrl);
    attachMockEngine(socket, (envelope) => ({
      type: "response",
      requestId: envelope.requestId,
      result: { content: "hello", startLine: 1, endLine: 1, totalLines: 1, truncated: false, revision: "a".repeat(64) },
    }));

    const read = await fetch(`${baseUrl}/session/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(rpcBody("read-1", "fs.read", { workspace: "fixture", path: "note.txt", maxLines: 1 })),
    });
    assert.equal(read.status, 200);
    const payload = await read.json() as { type: string; requestId: string; result: { content: string } };
    assert.equal(payload.type, "response");
    assert.equal(payload.requestId, "read-1");
    assert.equal(payload.result.content, "hello");

    const tool = await fetch(`${baseUrl}/session/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(rpcBody("tool-1", "tool.call", {
        name: "fs.read",
        arguments: { workspace: "fixture", path: "note.txt" },
      })),
    });
    assert.equal((await tool.json() as { type: string }).type, "response");

    socket.close();
    await once(socket, "close");
  });
});

test("gateway-issued grants are validated before forwarding mutations", async () => {
  await withGateway(async (baseUrl) => {
    const { socket } = await openEngineSession(baseUrl);
    let forwarded = 0;
    attachMockEngine(socket, (envelope) => {
      forwarded += 1;
      return { type: "response", requestId: envelope.requestId, result: { path: "note.txt", bytesWritten: 7, revision: "b".repeat(64) } };
    });

    const issued = await fetch(`${baseUrl}/grants`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspace: "fixture", path: "note.txt", methods: ["fs.write"] }),
    });
    assert.equal(issued.status, 200);
    const grant = await issued.json() as { grantId: string; expiresAt: string };
    assert.match(grant.grantId, /^[0-9a-f-]{36}$/);
    assert.ok(Date.parse(grant.expiresAt) > Date.now());

    const forged = await fetch(`${baseUrl}/session/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(rpcBody("forged", "fs.write", {
        workspace: "fixture",
        path: "note.txt",
        content: "changed",
        mode: "overwrite",
      }, { grantId: "forged" })),
    });
    assert.equal(forged.status, 200);
    assert.equal((await forged.json() as { error: { code: string } }).error.code, "PERMISSION_DENIED");
    assert.equal(forwarded, 0);

    const mismatched = await fetch(`${baseUrl}/session/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(rpcBody("mismatch", "fs.write", {
        workspace: "other",
        path: "note.txt",
        content: "changed",
        mode: "overwrite",
      }, { grantId: grant.grantId })),
    });
    assert.equal((await mismatched.json() as { error: { code: string } }).error.code, "PERMISSION_DENIED");
    assert.equal(forwarded, 0);

    const allowed = await fetch(`${baseUrl}/session/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(rpcBody("allowed", "fs.write", {
        workspace: "fixture",
        path: "note.txt",
        content: "changed",
        mode: "overwrite",
      }, { grantId: grant.grantId })),
    });
    assert.equal((await allowed.json() as { type: string }).type, "response");
    assert.equal(forwarded, 1);

    socket.close();
    await once(socket, "close");
  });
});

test("nested tool.call cannot bypass grant validation", async () => {
  await withGateway(async (baseUrl) => {
    const { socket } = await openEngineSession(baseUrl);
    let forwarded = 0;
    attachMockEngine(socket, (envelope) => {
      forwarded += 1;
      return { type: "response", requestId: envelope.requestId, result: { ok: true } };
    });

    const nested = await fetch(`${baseUrl}/session/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(rpcBody("nested-write", "tool.call", {
        name: "tool.call",
        arguments: {
          name: "fs.write",
          arguments: { workspace: "fixture", path: "note.txt", content: "x", mode: "overwrite" },
        },
      }, { grantId: "forged" })),
    });
    // Nested tool.call is rejected before grant lookup, so the code is
    // INVALID_PARAMS even with a forged grant (no grant-state oracle).
    assert.equal(nested.status, 200);
    assert.equal((await nested.json() as { error: { code: string } }).error.code, "INVALID_PARAMS");
    assert.equal(forwarded, 0);

    const issued = await fetch(`${baseUrl}/grants`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspace: "fixture", path: "note.txt", methods: ["fs.write"] }),
    });
    const grant = await issued.json() as { grantId: string };
    const nestedRejected = await fetch(`${baseUrl}/session/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(rpcBody("nested-ok", "tool.call", {
        name: "tool.call",
        arguments: {
          name: "fs.write",
          arguments: { workspace: "fixture", path: "note.txt", content: "x", mode: "overwrite" },
        },
      }, { grantId: grant.grantId })),
    });
    assert.equal(nestedRejected.status, 200);
    assert.equal((await nestedRejected.json() as { error: { code: string } }).error.code, "INVALID_PARAMS");
    assert.equal(forwarded, 0);

    socket.close();
    await once(socket, "close");
  });
});

test("pending rpc cap returns 503 without forwarding", async () => {
  await withGateway(async (baseUrl) => {
    const { socket } = await openEngineSession(baseUrl);
    const blocked: Array<() => void> = [];
    attachMockEngine(socket, (envelope) => new Promise((resolve) => {
      blocked.push(() => resolve({ type: "response", requestId: envelope.requestId, result: { ok: true } }));
    }));

    const inflight = Array.from({ length: MAX_PENDING_RPCS }, (_, index) =>
      fetch(`${baseUrl}/session/rpc`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(rpcBody(`pending-${index}`, "fs.read", {
          workspace: "fixture",
          path: "note.txt",
          startLine: 1,
          maxLines: 10,
        })),
      }),
    );

    const deadline = Date.now() + 1000;
    while (blocked.length < MAX_PENDING_RPCS && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(blocked.length, MAX_PENDING_RPCS);

    const overflow = await fetch(`${baseUrl}/session/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(rpcBody("pending-overflow", "fs.read", {
        workspace: "fixture",
        path: "note.txt",
        startLine: 1,
        maxLines: 10,
      })),
    });
    assert.equal(overflow.status, 503);
    assert.equal((await overflow.json() as { error: string }).error, "too many pending rpcs");
    assert.equal(blocked.length, MAX_PENDING_RPCS);

    for (const release of blocked) release();
    await Promise.all(inflight);
    socket.close();
    await once(socket, "close");
  });
});

test("rpc timeout closes the live session and rejects further rpcs", async () => {
  await withGateway(async (baseUrl) => {
    const { socket } = await openEngineSession(baseUrl);
    attachMockEngine(socket, () => new Promise<Record<string, unknown>>(() => {
      // Never reply: force Gateway RPC timeout.
    }));

    const timedOut = fetch(`${baseUrl}/session/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(rpcBody("timeout-1", "fs.read", {
        workspace: "fixture",
        path: "note.txt",
        startLine: 1,
        maxLines: 10,
      })),
    });

    const [closeCode] = await once(socket, "close") as [number];
    assert.equal(closeCode, 1011);
    const timedOutResponse = await timedOut;
    assert.equal(timedOutResponse.status, 503);
    assert.equal((await timedOutResponse.json() as { error: string }).error, "session rpc timeout");

    const afterTimeout = await fetch(`${baseUrl}/session/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(rpcBody("timeout-2", "fs.read", {
        workspace: "fixture",
        path: "note.txt",
        startLine: 1,
        maxLines: 10,
      })),
    });
    assert.equal(afterTimeout.status, 409);
  }, { sessionRpcTimeoutMs: 30 });
});

test("a shorter caller deadline leaves other pending requests and the session intact", async () => {
  await withGateway(async (baseUrl) => {
    const { socket } = await openEngineSession(baseUrl);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let firstStarted!: () => void;
    const started = new Promise<void>((resolve) => { firstStarted = resolve; });
    attachMockEngine(socket, async (envelope) => {
      if (envelope.requestId === "first") firstStarted();
      if (envelope.requestId === "expired") return new Promise<Record<string, unknown>>(() => {});
      await gate;
      return { type: "response", requestId: envelope.requestId, result: { ok: true } };
    });
    const post = (body: unknown) => fetch(`${baseUrl}/session/rpc`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const first = post(rpcBody("first", "fs.read", {}));
    await started;
    const expired = post({ ...rpcBody("expired", "fs.read", {}), deadlineAt: new Date(Date.now() + 80).toISOString() });
    const next = post(rpcBody("next", "fs.read", {}));
    const timedOut = await expired;
    assert.equal(timedOut.status, 200);
    assert.equal((await timedOut.json() as { error: { code: string } }).error.code, "DEADLINE_EXCEEDED");
    assert.equal((await (await fetch(`${baseUrl}/session/status`)).json() as { status: string }).status, "ready");
    assert.equal((await post(rpcBody("expired", "fs.read", {}))).status, 409);
    release();
    for (const response of await Promise.all([first, next])) {
      assert.equal(response.status, 200);
      assert.equal((await response.json() as { type: string }).type, "response");
    }
    socket.close();
    await once(socket, "close");
  }, { sessionRpcTimeoutMs: 1_000 });
});

test("pending RPC execution remains active when its idle bound is shorter", async () => {
  await withGateway(async (baseUrl) => {
    const { socket } = await openEngineSession(baseUrl);
    attachMockEngine(socket, async (envelope) => {
      await new Promise((resolve) => setTimeout(resolve, 120));
      return { type: "response", requestId: envelope.requestId, result: { ok: true } };
    });
    const response = await fetch(`${baseUrl}/session/rpc`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(rpcBody("active", "fs.read", {})),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json() as { type: string }).type, "response");
    socket.close();
    await once(socket, "close");
  }, { sessionIdleMs: 50, sessionRpcTimeoutMs: 1_000 });
});

test("timed-out requestId cannot be retried across session teardown", async () => {
  await withGateway(async (baseUrl) => {
    const first = await openEngineSession(baseUrl);
    attachMockEngine(first.socket, () => new Promise<Record<string, unknown>>(() => {
      // Never reply: force Gateway RPC timeout.
    }));

    const timedOut = fetch(`${baseUrl}/session/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(rpcBody("stuck-request", "fs.read", {
        workspace: "fixture",
        path: "note.txt",
        startLine: 1,
        maxLines: 10,
      })),
    });
    const [firstCloseCode] = await once(first.socket, "close") as [number];
    assert.equal(firstCloseCode, 1011);
    const timedOutResponse = await timedOut;
    assert.equal(timedOutResponse.status, 503);

    // A fresh session must still refuse the same requestId: the Engine may have
    // already applied a timed-out mutation, and retrying it would re-execute it.
    const second = await openEngineSession(baseUrl);
    let forwarded = 0;
    attachMockEngine(second.socket, (envelope) => {
      forwarded += 1;
      return { type: "response", requestId: envelope.requestId, result: { ok: true } };
    });
    const retry = await fetch(`${baseUrl}/session/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(rpcBody("stuck-request", "fs.read", {
        workspace: "fixture",
        path: "note.txt",
        startLine: 1,
        maxLines: 10,
      })),
    });
    assert.equal(retry.status, 409);
    assert.equal((await retry.json() as { error: string }).error, "duplicate requestId");
    assert.equal(forwarded, 0);

    // A different requestId on the fresh session still works.
    const fresh = await fetch(`${baseUrl}/session/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(rpcBody("fresh-request", "fs.read", {
        workspace: "fixture",
        path: "note.txt",
        startLine: 1,
        maxLines: 10,
      })),
    });
    assert.equal(fresh.status, 200);
    assert.equal(forwarded, 1);

    second.socket.close();
    await once(second.socket, "close");
  }, { sessionRpcTimeoutMs: 30 });
});

test("grant path scope rejects .. escapes and normalizes grant paths", async () => {
  assert.equal(normalizeWorkspacePath("note.txt/../escaped.txt"), undefined);
  assert.equal(normalizeWorkspacePath("notes/./today.txt"), "notes/today.txt");

  await withGateway(async (baseUrl) => {
    const badGrant = await fetch(`${baseUrl}/grants`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspace: "fixture", path: "note.txt/../other.txt", methods: ["fs.write"] }),
    });
    assert.equal(badGrant.status, 400);

    const { socket } = await openEngineSession(baseUrl);
    let forwarded = 0;
    attachMockEngine(socket, (envelope) => {
      forwarded += 1;
      return { type: "response", requestId: envelope.requestId, result: { ok: true } };
    });

    const issued = await fetch(`${baseUrl}/grants`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspace: "fixture", path: "note.txt", methods: ["fs.write"] }),
    });
    const grant = await issued.json() as { grantId: string };

    const escaped = await fetch(`${baseUrl}/session/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(rpcBody("escape", "fs.write", {
        workspace: "fixture",
        path: "note.txt/../escaped.txt",
        content: "x",
        mode: "overwrite",
      }, { grantId: grant.grantId })),
    });
    assert.equal((await escaped.json() as { error: { code: string } }).error.code, "PERMISSION_DENIED");
    assert.equal(forwarded, 0);

    socket.close();
    await once(socket, "close");
  });
});

test("Engine deadline, closed errors, and lost replies protect request ids across teardown", async () => {
  for (const code of ["DEADLINE_EXCEEDED", "SESSION_CLOSED", "disconnect"]) {
    await withGateway(async (baseUrl) => {
      const { socket } = await openEngineSession(baseUrl);
      let forwarded = 0;
      let started!: () => void;
      const received = new Promise<void>((resolve) => { started = resolve; });
      attachMockEngine(socket, (envelope) => {
        forwarded += 1;
        started();
        return code === "disconnect" ? new Promise<Record<string, unknown>>(() => {})
          : { type: "error", requestId: envelope.requestId, error: { code } };
      });
      const grant = await (await fetch(`${baseUrl}/grants`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspace: "fixture", path: "note.txt", methods: ["fs.write"] }),
      })).json() as { grantId: string };
      const body = rpcBody("uncertain-write", "fs.write", { workspace: "fixture", path: "note.txt", content: "x", mode: "overwrite" }, { grantId: grant.grantId });
      const post = () => fetch(`${baseUrl}/session/rpc`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const pending = post();
      await received;
      if (code !== "disconnect") {
        const response = await pending;
        assert.equal((await response.json() as { error: { code: string } }).error.code, code);
      }
      socket.close();
      await once(socket, "close");
      await waitForStatus(baseUrl, "none");
      if (code === "disconnect") assert.equal((await pending).status, 503);
      const next = await openEngineSession(baseUrl);
      attachMockEngine(next.socket, (envelope) => {
        forwarded += 1;
        return { type: "response", requestId: envelope.requestId, result: { ok: true } };
      });
      const retried = await post();
      assert.equal(retried.status, 409);
      assert.equal((await retried.json() as { error: string }).error, "duplicate requestId");
      assert.equal(forwarded, 1);
      next.socket.close();
      await once(next.socket, "close");
    });
  }
});

test("failed websocket upgrade does not permanently brick session issuance", async () => {
  const { connect } = await import("node:net");
  await withGateway(async (baseUrl) => {
    await fetch(`${baseUrl}/session-wanted`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wanted: true }),
    });
    const heartbeat = await fetch(`${baseUrl}/heartbeat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device: { id: "engine-1" } }),
    });
    const session = await heartbeat.json() as { endpoint: string; token: string };
    const url = new URL(`${wsBaseUrl(baseUrl)}${session.endpoint}`);

    // Valid token, invalid WebSocket handshake (bad key) — handleUpgrade aborts.
    await new Promise<void>((resolve, reject) => {
      const socket = connect(Number(url.port), url.hostname, () => {
        socket.write(
          `GET /session?token=${session.token} HTTP/1.1\r\n`
            + `Host: ${url.host}\r\n`
            + "Upgrade: websocket\r\n"
            + "Connection: Upgrade\r\n"
            + "Sec-WebSocket-Key: not-valid-base64!!!\r\n"
            + "Sec-WebSocket-Version: 13\r\n\r\n",
        );
      });
      socket.once("data", () => {
        socket.destroy();
        resolve();
      });
      socket.once("error", reject);
      socket.once("close", () => resolve());
    });

    // Without the fix, sessionLive stays true and this heartbeat would omit credentials
    // even after a fresh session-wanted. With the fix, re-request still works.
    await fetch(`${baseUrl}/session-wanted`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wanted: true }),
    });
    const renewed = await fetch(`${baseUrl}/heartbeat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device: { id: "engine-1" } }),
    });
    const payload = await renewed.json() as { token?: string; endpoint?: string; intervalSeconds: number };
    assert.equal(payload.intervalSeconds, SESSION_WANTED_HEARTBEAT_INTERVAL_SECONDS);
    assert.ok(payload.token && payload.endpoint);

    const socket = new WebSocket(`${wsBaseUrl(baseUrl)}${payload.endpoint}?token=${payload.token}`);
    await once(socket, "open");
    socket.close();
    await once(socket, "close");
  });
});

test("duplicate session requestIds are rejected after forward or timeout", async () => {
  await withGateway(async (baseUrl) => {
    const { socket } = await openEngineSession(baseUrl);
    attachMockEngine(socket, async (envelope) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { type: "response", requestId: envelope.requestId, result: { ok: true } };
    });

    const first = await fetch(`${baseUrl}/session/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(rpcBody("same-id", "fs.read", { workspace: "fixture", path: "note.txt" })),
    });
    assert.equal(first.status, 200);

    const duplicate = await fetch(`${baseUrl}/session/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(rpcBody("same-id", "fs.read", { workspace: "fixture", path: "note.txt" })),
    });
    assert.equal(duplicate.status, 409);
    assert.equal((await duplicate.json() as { error: string }).error, "duplicate requestId");

    socket.close();
    await once(socket, "close");
  });
});

test("gateway ignores engine-originated filesystem requests", async () => {
  await withGateway(async (baseUrl) => {
    const { socket, sessionId } = await openEngineSession(baseUrl);
    attachMockEngine(socket);

    socket.send(JSON.stringify({
      type: "request",
      protocol: "reach-rpc",
      version: "1.0",
      sessionId,
      requestId: "engine-originated",
      method: "fs.read",
      params: { workspace: "default", path: "x" },
    }));

    await new Promise((resolve) => setTimeout(resolve, 30));
    const rpc = await fetch(`${baseUrl}/session/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(rpcBody("still-works", "session.complete", {})),
    });
    assert.equal(rpc.status, 200);
    await once(socket, "close");
  });
});

test("session/rpc is gated on Engine readiness", async () => {
  await withGateway(async (baseUrl) => {
    const { socket, sessionId } = await openEngineSession(baseUrl, { ready: false });
    let forwarded = 0;
    attachMockEngine(socket, (envelope) => {
      forwarded += 1;
      return { type: "response", requestId: envelope.requestId, result: { ok: true } };
    });

    const before = await fetch(`${baseUrl}/session/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(rpcBody("pre-ready", "fs.read", { workspace: "fixture", path: "note.txt" })),
    });
    assert.equal(before.status, 409);
    assert.equal((await before.json() as { error: string }).error, "no ready session");
    assert.equal(forwarded, 0);

    // A ready message for the wrong session id must not authorize this session.
    socket.send(JSON.stringify({
      type: "session.ready",
      protocol: "reach-rpc",
      version: "1.0",
      sessionId: "wrong-session",
      engineId: "test-engine",
      workspaces: ["fixture"],
      methods: ["fs.read"],
    }));
    const wrongId = await fetch(`${baseUrl}/session/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(rpcBody("wrong-id", "fs.read", { workspace: "fixture", path: "note.txt" })),
    });
    assert.equal(wrongId.status, 409);
    assert.equal(forwarded, 0);

    socket.send(JSON.stringify({
      type: "session.ready",
      protocol: "reach-rpc",
      version: "1.0",
      sessionId,
      engineId: "test-engine",
      workspaces: ["fixture"],
      methods: ["fs.read"],
    }));
    await waitForStatus(baseUrl, "ready");

    const after = await fetch(`${baseUrl}/session/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(rpcBody("post-ready", "fs.read", { workspace: "fixture", path: "note.txt" })),
    });
    assert.equal(after.status, 200);
    assert.equal(forwarded, 1);

    socket.close();
    await once(socket, "close");
  });
});

async function waitForStatus(baseUrl: string, expected: string, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  for (;;) {
    const status = await (await fetch(`${baseUrl}/session/status`)).json() as { status: string };
    if (status.status === expected) return;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for status ${expected}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("Rust Engine bounds serialized fs.read replies and keeps both Engine sessions usable", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "reach-response-budget-"));
  const controllerToken = "c".repeat(48);
  const engines = [{ engineId: "a", engineToken: "a".repeat(48) }, { engineId: "b", engineToken: "b".repeat(48) }];
  const children: ChildProcess[] = [];
  try {
    await fs.writeFile(join(root, "small.txt"), "small");
    await fs.writeFile(join(root, "long.txt"), "x".repeat(MAX_WEBSOCKET_TEXT_BYTES + 1));
    await fs.writeFile(join(root, "escaped.txt"), "\u0001".repeat(MAX_WEBSOCKET_TEXT_BYTES / 4));
    await fs.writeFile(join(root, "unicode.txt"), "猫".repeat(Math.ceil(MAX_WEBSOCKET_TEXT_BYTES / 3)));
    await withGateway(async baseUrl => {
      const post = (id: string, path: string, body: unknown) => fetch(`${baseUrl}${path}?engineId=${id}`, {
        method: "POST", headers: { authorization: `Bearer ${controllerToken}`, "content-type": "application/json" }, body: JSON.stringify(body),
      });
      for (const engine of engines) {
        await post(engine.engineId, "/session/open", {});
        children.push(await startEngine(baseUrl, { fixture: root }, { REACH_ENGINE_ID: engine.engineId, REACH_ENGINE_TOKEN: engine.engineToken }));
        await waitUntil(async () => (await (await fetch(`${baseUrl}/session/status?engineId=${engine.engineId}`, { headers: { authorization: `Bearer ${controllerToken}` } })).json() as {status: string}).status === "ready", 30000);
      }
      for (const path of ["long.txt", "escaped.txt", "unicode.txt"]) {
        const rejected = await post("a", "/session/rpc", rpcBody(`oversize-${path}`, "fs.read", { workspace: "fixture", path, maxLines: 1 }));
        assert.equal(rejected.status, 200);
        assert.equal((await rejected.json() as {error: {code: string}}).error.code, "RESPONSE_TOO_LARGE");
        for (const engine of engines) {
          const reply = await post(engine.engineId, "/session/rpc", rpcBody(`small-${path}-${engine.engineId}`, "fs.read", { workspace: "fixture", path: "small.txt" }));
          assert.equal(reply.status, 200);
          assert.equal((await reply.json() as {result: {content: string}}).result.content, "small");
        }
      }
      assert.equal((await fetch(`${baseUrl}/healthz`)).status, 200);
      for (const child of children) await stopEngine(child);
      children.length = 0;
    }, { authentication: { controllerToken, ...engines[0]! }, engines: [engines[1]!], logger: () => {} });
  } finally {
    for (const child of children) await stopEngine(child);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("agent renewal relays a bounded lease to the Engine", async () => {
  await withGateway(async (baseUrl) => {
    const { socket, sessionId } = await openEngineSession(baseUrl);
    let renew: { sessionId: string; leaseExpiresAt: string } | undefined;
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString()) as Record<string, unknown>;
      if (message.type === "session.renew") renew = message as { sessionId: string; leaseExpiresAt: string };
    });

    const renewed = await fetch(`${baseUrl}/session/renew`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(renewed.status, 200);
    const payload = await renewed.json() as { sessionId: string; leaseExpiresAt: string };
    assert.equal(payload.sessionId, sessionId);
    const expiry = Date.parse(payload.leaseExpiresAt);
    assert.ok(expiry > Date.now());
    assert.ok(expiry <= Date.now() + 1100, "renewal must not exceed the policy maximum");

    await waitUntil(() => renew?.sessionId === sessionId);
    assert.equal(renew?.leaseExpiresAt, payload.leaseExpiresAt);

    socket.close();
    await once(socket, "close");
  }, { sessionDurationMs: 1000 });
});

test("renew and close controls require a live ready session", async () => {
  await withGateway(async (baseUrl) => {
    const missing = await fetch(`${baseUrl}/session/renew`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(missing.status, 409);

    const missingClose = await fetch(`${baseUrl}/session/close`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(missingClose.status, 409);

    const { socket } = await openEngineSession(baseUrl, { ready: false });
    const renew = await fetch(`${baseUrl}/session/renew`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(renew.status, 409);
    socket.close();
    await once(socket, "close");
  });
});

test("agent close sends session.close, rejects new RPC, and restores the idle heartbeat", async () => {
  await withGateway(async (baseUrl) => {
    const { socket, sessionId } = await openEngineSession(baseUrl);
    let closeReason: string | undefined;
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString()) as Record<string, unknown>;
      if (message.type === "session.close") closeReason = message.reason as string;
    });

    const closed = await fetch(`${baseUrl}/session/close`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(closed.status, 200);
    assert.equal((await closed.json() as { status: string }).status, "closing");
    await waitUntil(() => closeReason === "agent_requested");

    const rejectedRenew = await fetch(`${baseUrl}/session/renew`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(rejectedRenew.status, 409);

    const rpc = await fetch(`${baseUrl}/session/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(rpcBody("after-close", "fs.read", { workspace: "fixture", path: "note.txt" })),
    });
    assert.equal(rpc.status, 409);

    const idleHeartbeat = await fetch(`${baseUrl}/heartbeat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device: { id: "engine-1" } }),
    });
    assert.deepEqual(await idleHeartbeat.json(), { intervalSeconds: DEFAULT_HEARTBEAT_INTERVAL_SECONDS });

    // The Engine completes closure; the Gateway exposes the reason.
    socket.send(JSON.stringify({ type: "session.closed", sessionId, reason: "agent_requested" }));
    socket.close();
    await once(socket, "close");
    // The client's close event can precede the server-side session cleanup.
    await waitForStatus(baseUrl, "none");
    const status = await (await fetch(`${baseUrl}/session/status`)).json() as { status: string; closureReason: string };
    assert.equal(status.status, "none");
    assert.equal(status.closureReason, "agent_requested");
  });
});

test("engine policy closure clears the session and requires a new open request", async () => {
  await withGateway(async (baseUrl) => {
    const { socket, sessionId } = await openEngineSession(baseUrl);
    socket.send(JSON.stringify({ type: "session.closed", sessionId, reason: "lease_expired" }));
    socket.close();
    await once(socket, "close");
    await waitForStatus(baseUrl, "none");

    const status = await (await fetch(`${baseUrl}/session/status`)).json() as { status: string; closureReason: string };
    assert.equal(status.status, "none");
    assert.equal(status.closureReason, "lease_expired");

    // No new credentials are minted until the Agent requests an open again.
    const idleHeartbeat = await fetch(`${baseUrl}/heartbeat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device: { id: "engine-1" } }),
    });
    assert.deepEqual(await idleHeartbeat.json(), { intervalSeconds: DEFAULT_HEARTBEAT_INTERVAL_SECONDS });

    const reopened = await fetch(`${baseUrl}/session/open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(reopened.status, 200);
    const reHeartbeat = await fetch(`${baseUrl}/heartbeat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device: { id: "engine-1" } }),
    });
    const payload = await reHeartbeat.json() as { token?: string; endpoint?: string };
    assert.ok(payload.token && payload.endpoint === "/session");
  });
});

test("open is rejected while another Engine session is live", async () => {
  await withGateway(async (baseUrl) => {
    const { socket } = await openEngineSession(baseUrl);
    const second = await fetch(`${baseUrl}/session/open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(second.status, 409);
    assert.equal((await second.json() as { error: string }).error, "session already active");
    socket.close();
    await once(socket, "close");
  });
});

test("connecting session that never becomes ready is released", async () => {
  await withGateway(async (baseUrl) => {
    const { socket } = await openEngineSession(baseUrl, { ready: false });
    const during = await fetch(`${baseUrl}/session/open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(during.status, 409);
    assert.equal((await during.json() as { error: string }).error, "session already active");
    await once(socket, "close");
    const reopened = await fetch(`${baseUrl}/session/open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(reopened.status, 200);
    assert.equal((await reopened.json() as { status: string }).status, "wanted");
  }, { sessionConnectingMs: 50 });
});

async function waitUntil(condition: () => boolean | Promise<boolean>, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!await condition()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("malformed Upgrade releases the accepted socket even when the client keeps its write side open", async () => {
  const server = createGateway({ logger: () => {} });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const accepted = once(server, "connection");
  const client = connect({ port: address.port, host: "127.0.0.1", allowHalfOpen: true });
  const [socket] = await accepted as [Socket];
  let response = "";
  client.on("data", chunk => { response += chunk; });
  try {
    const ended = once(client, "end", { signal: AbortSignal.timeout(2000) });
    client.write("GET http://[ HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\n\r\n");
    await ended;
    assert.match(response, /^HTTP\/1\.1 400/);
    assert.equal(client.writableEnded, false);
    await waitUntil(() => socket.destroyed, 500);
  } finally {
    client.destroy();
    socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("malformed Engine frames do not create an error loop with a real Rust Engine or disrupt another session", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "reach-error-loop-"));
  const controllerToken = "c".repeat(48);
  const engines = [{ engineId: "a", engineToken: "a".repeat(48) }, { engineId: "b", engineToken: "b".repeat(48) }];
  const children: ChildProcess[] = [];
  try {
    await fs.writeFile(join(root, "note.txt"), "healthy");
    await withGateway(async baseUrl => {
      const post = (id: string, path: string, body: unknown) => fetch(baseUrl + path + "?engineId=" + id, {
        method: "POST", headers: { authorization: "Bearer " + controllerToken, "content-type": "application/json" },
        body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
      });
      const ready = async (id: string) => (await (await post(id, "/session/status", {})).json() as { status: string }).status === "ready";
      await post("b", "/session/open", {});
      children.push(await startEngine(baseUrl, { fixture: root }, { REACH_ENGINE_ID: "b", REACH_ENGINE_TOKEN: engines[1]!.engineToken }));
      await waitUntil(() => ready("b"), 5000);

      // Proxy the real Engine and corrupt its first ready frame. Forward the
      // Gateway's rejection to Rust so both actual protocol handlers run.
      const proxy = createServer((request, response) => {
        void (async () => {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(Buffer.from(chunk));
          const upstream = await fetch(new URL(request.url ?? "/", baseUrl), {
            method: request.method,
            headers: { authorization: request.headers.authorization ?? "", "content-type": "application/json" },
            body: Buffer.concat(chunks),
          });
          const body = Buffer.from(await upstream.arrayBuffer());
          response.writeHead(upstream.status, { "content-type": "application/json", "content-length": body.length });
          response.end(body);
        })().catch(() => response.destroy());
      });
      // Rust half-closes each heartbeat request; keep the proxy response side
      // open while waiting for the additional upstream HTTP round trip.
      Object.assign(proxy, { httpAllowHalfOpen: true });
      const upgrades = new WebSocketServer({ noServer: true });
      const sockets = new Set<Socket>();
      const peers = new Set<WebSocket>();
      let gatewayErrors = 0;
      let engineErrors = 0;
      let enginePeer: WebSocket | undefined;
      let gatewayPeer: WebSocket | undefined;
      proxy.on("connection", socket => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
      });
      proxy.on("upgrade", (request, socket, head) => {
        const upstream = new WebSocket(wsBaseUrl(baseUrl) + request.url);
        peers.add(upstream);
        upstream.on("error", () => socket.destroy());
        upstream.once("open", () => upgrades.handleUpgrade(request, socket, head, downstream => {
          peers.add(downstream);
          enginePeer = downstream;
          gatewayPeer = upstream;
          let originalReady: string | undefined;
          downstream.on("error", () => upstream.terminate());
          downstream.on("message", data => {
            const text = data.toString();
            const message = JSON.parse(text) as { type: string };
            if (message.type === "session.ready") {
              originalReady = text;
              upstream.send("null");
            } else {
              if (message.type === "error") engineErrors++;
              // Bound the failing pre-fix reproduction instead of flooding CI.
              if (engineErrors >= 16) {
                upstream.terminate();
                downstream.terminate();
              } else upstream.send(text);
            }
          });
          upstream.on("message", data => {
            if ((JSON.parse(data.toString()) as { type: string }).type === "error") gatewayErrors++;
            downstream.send(data.toString());
            if (originalReady !== undefined) {
              upstream.send(originalReady);
              originalReady = undefined;
            }
          });
          upstream.on("close", () => downstream.terminate());
          downstream.on("close", () => upstream.terminate());
        }));
      });
      proxy.listen(0, "127.0.0.1");
      await once(proxy, "listening");
      const address = proxy.address();
      assert.ok(address && typeof address === "object");
      try {
        await post("a", "/session/open", {});
        children.push(await startEngine("http://127.0.0.1:" + address.port, { fixture: root }, { REACH_ENGINE_ID: "a", REACH_ENGINE_TOKEN: engines[0]!.engineToken }));
        try {
          await waitUntil(() => gatewayErrors > 0, 5000);
        } catch (cause) {
          const child = children[children.length - 1] as ChildProcess & { reachOutput?: () => string };
          throw new Error("Gateway rejection not observed: " + child.reachOutput?.(), { cause });
        }
        await new Promise(resolve => setTimeout(resolve, 250));
        assert.equal(engineErrors, 0, "Rust Engine answered a Gateway error frame");
        assert.equal(gatewayErrors, 1, "Gateway answered an Engine error frame");
        assert.ok(enginePeer && gatewayPeer);

        // Include legacy malformed errors with empty/missing request ids.
        gatewayPeer.send(JSON.stringify({ type: "error", requestId: "", error: { code: "INVALID_PARAMS" } }));
        gatewayPeer.send(JSON.stringify({ type: "error", error: null }));
        enginePeer.send(JSON.stringify({ type: "error", error: null }));
        enginePeer.send(JSON.stringify({ type: "error", requestId: "", error: { code: "INVALID_PARAMS" } }));
        for (const id of ["a", "b"]) {
          await waitUntil(() => ready(id), 5000);
          const response = await post(id, "/session/rpc", rpcBody("after-error-" + id, "fs.read", { workspace: "fixture", path: "note.txt" }));
          assert.equal(response.status, 200);
          assert.equal((await response.json() as { result: { content: string } }).result.content, "healthy");
        }
        assert.equal(engineErrors, 0);
        assert.equal(gatewayErrors, 1);
        assert.equal((await fetch(baseUrl + "/healthz")).status, 200);
      } finally {
        for (const child of children) await stopEngine(child);
        children.length = 0;
        for (const peer of peers) peer.terminate();
        for (const socket of sockets) socket.destroy();
        upgrades.close();
        await new Promise<void>(resolve => proxy.close(() => resolve()));
      }
    }, { authentication: { controllerToken, ...engines[0]! }, engines: [engines[1]!], logger: () => {} });
  } finally {
    for (const child of children) await stopEngine(child);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("Rust engine lifecycle: open -> ready -> rpc -> renew -> close", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "reach-integration-"));
  await fs.writeFile(join(root, "note.txt"), "hello\nworld\n");
  const events: string[] = [];
  let resolveSessionClosed: () => void = () => {};
  const sessionClosedOnce = new Promise<void>((resolve) => {
    resolveSessionClosed = resolve;
  });
  try {
    await withGateway(async (baseUrl) => {
      await fetch(`${baseUrl}/session/open`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });

      const engine = await startEngine(baseUrl, { fixture: root });
      try {
        await waitForEvent(events, "Reach session ready", 30_000);
        const readyStatus = await (await fetch(`${baseUrl}/session/status`)).json() as { status: string; sessionId?: string };
        assert.equal(readyStatus.status, "ready");

        const read = await fetch(`${baseUrl}/session/rpc`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(rpcBody("read-1", "fs.read", {
            workspace: "fixture",
            path: "note.txt",
            maxLines: 1,
          })),
        });
        assert.equal(read.status, 200);
        const readPayload = await read.json() as { type: string; result: { content: string } };
        assert.equal(readPayload.type, "response");
        assert.equal(readPayload.result.content, "hello");

        const issued = await fetch(`${baseUrl}/grants`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ workspace: "fixture", path: "note.txt", methods: ["fs.write"] }),
        });
        const grant = await issued.json() as { grantId: string };

        const write = await fetch(`${baseUrl}/session/rpc`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(rpcBody("write-1", "fs.write", {
            workspace: "fixture",
            path: "note.txt",
            content: "changed",
            mode: "overwrite",
          }, { grantId: grant.grantId })),
        });
        assert.equal((await write.json() as { type: string }).type, "response");
        assert.equal(await fs.readFile(join(root, "note.txt"), "utf8"), "changed");

        // Single-level tool.call is canonicalized by the engine to a direct method.
        const wrapped = await fetch(`${baseUrl}/session/rpc`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(rpcBody("tool-1", "tool.call", {
            name: "fs.read",
            arguments: { workspace: "fixture", path: "note.txt" },
          })),
        });
        assert.equal((await wrapped.json() as { result: { content: string } }).result.content, "changed");

        const renewed = await fetch(`${baseUrl}/session/renew`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
        assert.equal(renewed.status, 200);
        assert.equal((await renewed.json() as { sessionId: string }).sessionId, readyStatus.sessionId ?? "");

        await fetch(`${baseUrl}/session/close`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
        await sessionClosedOnce;
        const finalStatus = await (await fetch(`${baseUrl}/session/status`)).json() as { status: string; closureReason: string };
        assert.equal(finalStatus.status, "none");
        assert.equal(finalStatus.closureReason, "agent_requested");
        assert.ok(events.includes("Reach session connected"));
        assert.ok(events.includes("Reach session ready"));
        assert.ok(events.includes("Reach session closed"));
      } finally {
        await stopEngine(engine);
      }
    }, {
      logger: (message) => {
        events.push(message);
        if (message === "Reach session closed") resolveSessionClosed();
      },
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("legacy session.complete is translated to a session close by the engine", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "reach-compat-"));
  await fs.writeFile(join(root, "note.txt"), "hi\n");
  const events: string[] = [];
  try {
    await withGateway(async (baseUrl) => {
      await fetch(`${baseUrl}/session-wanted`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ wanted: true }),
      });
      const engine = await startEngine(baseUrl, { fixture: root });
      try {
        await waitForEvent(events, "Reach session ready", 30_000);
        const complete = await fetch(`${baseUrl}/session/rpc`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(rpcBody("done-1", "session.complete", {})),
        });
        assert.equal((await complete.json() as { type: string }).type, "response");
        await new Promise<void>((resolve) => {
          const started = Date.now();
          const poll = () => {
            if (events.includes("Reach session closed")) return resolve();
            if (Date.now() - started > 15_000) return resolve();
            setTimeout(poll, 50);
          };
          poll();
        });
        const status = await (await fetch(`${baseUrl}/session/status`)).json() as { status: string; closureReason: string };
        assert.equal(status.status, "none");
        assert.equal(status.closureReason, "session_complete");
      } finally {
        await stopEngine(engine);
      }
    }, { logger: (message) => events.push(message) });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("abandoned engine lease expires and the session returns to heartbeat", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "reach-lease-"));
  await fs.writeFile(join(root, "note.txt"), "x\n");
  const events: string[] = [];
  try {
    await withGateway(async (baseUrl) => {
      await fetch(`${baseUrl}/session/open`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      // The Gateway issues a 2.5s lease. The Engine enforces the same absolute
      // expiry locally and, because it began counting at mint time (which
      // precedes the upgrade), deterministically wins the expiry race.
      const engine = await startEngine(baseUrl, { fixture: root });
      try {
        await waitForEvent(events, "Reach session ready", 30_000);
        // No renew: the lease expires while the socket stays open.
        await waitForEvent(events, "Reach session closed", 30_000);
        const status = await (await fetch(`${baseUrl}/session/status`)).json() as { status: string; closureReason: string };
        assert.equal(status.status, "none");
        assert.equal(status.closureReason, "lease_expired");
      } finally {
        await stopEngine(engine);
      }
    }, { sessionDurationMs: 2500, logger: (message) => events.push(message) });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("Rust engine enforces its idle timeout and recovers to heartbeat", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "reach-idle-"));
  await fs.writeFile(join(root, "note.txt"), "x\n");
  const events: string[] = [];
  try {
    await withGateway(async (baseUrl) => {
      await fetch(`${baseUrl}/session/open`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const engine = await startEngine(baseUrl, { fixture: root }, { REACH_IDLE_SECS: "1" });
      try {
        await waitForEvent(events, "Reach session ready", 30_000);
        await waitForEvent(events, "Reach session closed", 30_000);
        const status = await (await fetch(`${baseUrl}/session/status`)).json() as { status: string; closureReason: string };
        assert.equal(status.status, "none");
        assert.equal(status.closureReason, "idle_timeout");
        // The engine keeps heartbeating: a fresh open works.
        await fetch(`${baseUrl}/session/open`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
        const heartbeat = await fetch(`${baseUrl}/heartbeat`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ device: { id: "reach-engine" } }),
        });
        const payload = await heartbeat.json() as { endpoint?: string; token?: string };
        assert.ok(payload.token && payload.endpoint === "/session");
      } finally {
        await stopEngine(engine);
      }
    }, { logger: (message) => events.push(message) });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("Rust engine drains a session at its rotation limit", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "reach-rotation-"));
  await fs.writeFile(join(root, "note.txt"), "x\n");
  const events: string[] = [];
  try {
    await withGateway(async (baseUrl) => {
      await fetch(`${baseUrl}/session/open`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const engine = await startEngine(baseUrl, { fixture: root }, { REACH_ROTATION_SECS: "1" });
      try {
        await waitForEvent(events, "Reach session ready", 30_000);
        await waitForEvent(events, "Reach session closed", 30_000);
        const status = await (await fetch(`${baseUrl}/session/status`)).json() as { status: string; closureReason: string };
        assert.equal(status.status, "none");
        assert.equal(status.closureReason, "rotation");
      } finally {
        await stopEngine(engine);
      }
    }, { logger: (message) => events.push(message) });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("engine websocket failure clears the session and a new open recovers", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "reach-ws-failure-"));
  await fs.writeFile(join(root, "note.txt"), "x\n");
  const events: string[] = [];
  try {
    await withGateway(async (baseUrl) => {
      await fetch(`${baseUrl}/session/open`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const engine = await startEngine(baseUrl, { fixture: root });
      try {
        await waitForEvent(events, "Reach session ready", 30_000);
      } finally {
        // Kill the engine: the WebSocket drops without an explicit close.
        await stopEngine(engine);
      }
      await waitForEvent(events, "Reach session closed", 15_000);
      const status = await (await fetch(`${baseUrl}/session/status`)).json() as { status: string; closureReason: string };
      assert.equal(status.status, "none");
      assert.equal(status.closureReason, "disconnected");

      // Clean heartbeat recovery: a new open + fresh engine session works.
      await fetch(`${baseUrl}/session/open`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const engine2 = await startEngine(baseUrl, { fixture: root });
      try {
        await waitForEvent(events, "Reach session closed", 30_000).catch(() => undefined);
        const heartbeat = await fetch(`${baseUrl}/heartbeat`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ device: { id: "reach-engine" } }),
        });
        const payload = await heartbeat.json() as { endpoint?: string; token?: string };
        assert.ok(payload.token && payload.endpoint === "/session");
      } finally {
        await stopEngine(engine2);
      }
    }, { logger: (message) => events.push(message) });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

async function ensureEngineBinary(): Promise<string> {
  const binary = join(repositoryRoot, "target/debug/engine");
  await new Promise<void>((resolve, reject) => {
    const build = spawn("cargo", ["build", "--quiet", "-p", "reach-rpc", "--bin", "engine"], {
      cwd: repositoryRoot,
    });
    let errors = "";
    build.stderr.on("data", (chunk: Buffer) => {
      errors += chunk.toString();
    });
    build.once("error", reject);
    build.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`cargo build --bin engine failed (${code}): ${errors}`));
    });
  });
  return binary;
}

async function startEngine(
  baseUrl: string,
  roots: Record<string, string>,
  extraEnv: Record<string, string> = {},
): Promise<ChildProcess> {
  const binary = await ensureEngineBinary();
  const mapped = Object.entries(roots).map(([name, path]) => `${name}:${path}`).join(",");
  const child = spawn(binary, [baseUrl], {
    cwd: repositoryRoot,
    env: { ...process.env, REACH_WORKSPACE_ROOTS: mapped, ...extraEnv },
  });
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  await new Promise<void>((resolve, reject) => {
    const onExit = (code: number | null) => {
      reject(new Error(`engine exited early (${code}): ${output}`));
    };
    child.once("error", reject);
    child.once("exit", onExit);
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve();
    }, 200);
    // If stdout shows the heartbeat banner, we can proceed immediately.
    child.stdout?.once("data", () => {
      clearTimeout(timer);
      child.off("exit", onExit);
      resolve();
    });
  });
  (child as ChildProcess & { reachOutput?: () => string }).reachOutput = () => output;
  return child;
}

async function stopEngine(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await once(child, "exit").catch(() => undefined);
}

async function waitForEvent(events: string[], target: string, timeoutMs: number): Promise<void> {
  const started = Date.now();
  while (!events.includes(target)) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${target}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test("one Gateway isolates Engine credentials, session tokens, grants and RPC state", async () => {
  const controllerToken = "c".repeat(48);
  const tokens = { mac: "m".repeat(48), router: "r".repeat(48) };
  await withGateway(async (url) => {
    const post = (path: string, body: unknown, token = controllerToken) => fetch(`${url}${path}`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const status = (engineId?: string) => post(`/session/status${engineId ? `?engineId=${engineId}` : ""}`, {}).then(r => r.json()) as Promise<{status: string; engineVersion: string}>;
    assert.equal((await post("/session/open?engineId=missing", {})).status, 404);
    assert.equal((await post("/session/open?engineId=router", {}, tokens.router)).status, 401);
    assert.equal((await post("/heartbeat", { device: { id: "router" } }, tokens.mac)).status, 403);
    assert.equal((await post("/heartbeat?engineId=router", { device: { id: "mac" } }, tokens.mac)).status, 401);
    const sockets: WebSocket[] = [];
    try {
      for (const [engineId, token] of Object.entries(tokens)) {
        assert.equal((await post(`/session/open?engineId=${engineId}`, { sessionId: "same-session-id" })).status, 200);
        const lease = await (await post("/heartbeat", { device: { id: engineId, engineVersion: engineId === "mac" ? "1.0.0" : "2.0.0" } }, token)).json() as {endpoint: string; token: string; sessionId: string};
        assert.equal(lease.endpoint, `/session?engineId=${engineId}`);
        const other = engineId === "mac" ? "router" : "mac";
        const wrong = new WebSocket(`${wsBaseUrl(url)}/session?engineId=${other}&token=${lease.token}`);
        await assert.rejects(once(wrong, "open"), /401/);
        const socket = new WebSocket(`${wsBaseUrl(url)}${lease.endpoint}&token=${lease.token}`);
        sockets.push(socket);
        await once(socket, "open");
        attachMockEngine(socket, (request) => ({ type: "response", requestId: request.requestId, result: { content: engineId } }));
        socket.send(JSON.stringify({ type: "session.ready", protocol: "reach-rpc", version: "1.0", sessionId: lease.sessionId, engineId, engineVersion: engineId === "mac" ? "1.0.0" : "2.0.0", workspaces: ["fixture"], methods: ["fs.read", "fs.write"] }));
        for (let i = 0; i < 20 && (await status(engineId)).status !== "ready"; i++) await new Promise(r => setTimeout(r, 10));
        assert.equal((await status(engineId)).status, "ready");
      }
      assert.equal((await status()).engineVersion, "1.0.0");
      assert.equal((await status("router")).engineVersion, "2.0.0");
      for (const engineId of Object.keys(tokens)) {
        const rpc = await post(`/session/rpc?engineId=${engineId}`, rpcBody("same-request-id", "fs.read", { workspace: "fixture", path: "same.txt" }));
        const reply = await rpc.json() as {result: {content: string}};
        assert.equal(reply.result.content, engineId);
      }
      const grant = await (await post("/grants?engineId=mac", { workspace: "fixture", path: "same.txt", methods: ["fs.write"] })).json() as {grantId: string};
      const cross = await (await post("/session/rpc?engineId=router", rpcBody("cross-grant", "fs.write", { workspace: "fixture", path: "same.txt", content: "x", mode: "create" }, grant))).json() as {type: string};
      assert.equal(cross.type, "error");
      await post("/session/close?engineId=router", {});
      assert.equal((await status("mac")).status, "ready");
    } finally {
      for (const socket of sockets) {
        if (socket.readyState === WebSocket.CLOSED) continue;
        const closed = once(socket, "close");
        socket.close();
        await closed;
      }
    }
  }, { authentication: { controllerToken, engineId: "mac", engineToken: tokens.mac }, engines: [{ engineId: "router", engineToken: tokens.router }] });
});

test("multiple Engines require distinct credentials and identities", () => {
  const authentication = {controllerToken: "c".repeat(48), engineId: "mac", engineToken: "m".repeat(48)};
  assert.throws(() => createGateway({ engines: [{engineId: "router", engineToken: "r".repeat(48)}] }), /authentication/);
  assert.throws(() => createGateway({ authentication, engines: [{engineId: "mac", engineToken: "r".repeat(48)}] }), /unique/);
  assert.throws(() => createGateway({ authentication, engines: [{engineId: "router", engineToken: authentication.engineToken}] }), /unique/);
  assert.throws(() => createGateway({ authentication, engines: [{engineId: "router", engineToken: authentication.controllerToken}] }), /distinct/);
});

test("two real Rust Engines share one Gateway and keep their workspaces separate", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "reach-two-engines-"));
  const controllerToken = "c".repeat(48);
  const engines = [{ engineId: "mac", engineToken: "m".repeat(48) }, { engineId: "router", engineToken: "r".repeat(48) }];
  try {
    for (const { engineId } of engines) {
      await fs.mkdir(join(root, engineId));
      await fs.writeFile(join(root, engineId, "identity.txt"), engineId);
    }
    await withGateway(async (url) => {
      const children: ChildProcess[] = [];
      const post = (path: string, engineId: string, body: unknown = {}) => fetch(`${url}${path}?engineId=${engineId}`, {
        method: "POST", headers: { authorization: `Bearer ${controllerToken}`, "content-type": "application/json" }, body: JSON.stringify(body),
      });
      try {
        for (const { engineId, engineToken } of engines) {
          assert.equal((await post("/session/open", engineId)).status, 200);
          children.push(await startEngine(url, { fixture: join(root, engineId) }, { REACH_ENGINE_ID: engineId, REACH_ENGINE_TOKEN: engineToken }));
        }
        for (const { engineId } of engines) {
          const deadline = Date.now() + 10000;
          while ((await (await post("/session/status", engineId)).json() as {status: string}).status !== "ready") {
            if (Date.now() > deadline) throw new Error(`${engineId} never became ready`);
            await new Promise(r => setTimeout(r, 20));
          }
          const reply = await (await post("/session/rpc", engineId, rpcBody("shared-request", "fs.read", {workspace: "fixture", path: "identity.txt"}))).json() as {result: {content: string}};
          assert.equal(reply.result.content, engineId);
        }
        await post("/session/close", "router");
        assert.equal((await (await post("/session/status", "mac")).json() as {status: string}).status, "ready");
      } finally {
        for (const child of children) await stopEngine(child);
      }
    }, { authentication: {controllerToken, ...engines[0]!}, engines: [engines[1]!] });
  } finally {
    await fs.rm(root, {recursive: true, force: true});
  }
});


test("ready refresh revokes affected grants, preserves pending RPCs and rejects mismatched bindings", async () => {
  await withGateway(async url => {
    const { socket, sessionId } = await openEngineSession(url, { ready: false });
    const base = { type: "session.ready", protocol: "reach-rpc", version: "1.0", sessionId, engineId: "test-engine", workspaces: ["default", "docs", "scripts"], processWorkspaces: ["scripts"], workspaceGenerations: { default: "d1", docs: "a1", scripts: "s1" }, methods: ["fs.read", "fs.write", "process.run"] };
    const status = async () => (await (await fetch(`${url}/session/status`)).json()) as { workspaces?: string[]; processWorkspaces?: string[]; methods?: string[] };
    const post = async (path: string, body: unknown) => (await (await fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json()) as any;
    let count = 0;
    let pending: (() => void) | undefined;
    attachMockEngine(socket, async message => {
      count++;
      if (message.requestId === "pending") await new Promise<void>(resolve => { pending = resolve; });
      return { type: "response", requestId: message.requestId, result: { ok: true } };
    });
    socket.send(JSON.stringify(base)); await waitUntil(async () => (await status()).workspaces?.length === 3);
    const mutation = async (workspace: string) => post("/grants", { workspace, path: "file", methods: ["fs.write"] });
    const docs = await mutation("docs"); const stable = await mutation("default"); const scripts = await mutation("scripts");
    const params = { workspace: "scripts", script: "main.cjs", launchId: "launch" };
    const execute = await post("/grants", { kind: "execute", sessionId, ...params });
    const flight = post("/session/rpc", rpcBody("pending", "fs.read", { workspace: "default", path: "file" }));
    await waitUntil(() => pending !== undefined);
    const refreshed = { ...base, workspaces: [...base.workspaces, "added"], processWorkspaces: [], workspaceGenerations: { ...base.workspaceGenerations, docs: "a2", added: "new" }, methods: [...base.methods, "fs.stat"] };
    socket.send(JSON.stringify(refreshed)); await waitUntil(async () => (await status()).workspaces?.includes("added") === true);
    pending!(); assert.equal((await flight).result.ok, true);
    const write = (id: string, workspace: string, grantId: string) => post("/session/rpc", rpcBody(id, "fs.write", { workspace, path: "file", content: "x", mode: "create" }, { grantId }));
    const before = count;
    assert.equal((await write("repoint", "docs", docs.grantId)).error.code, "PERMISSION_DENIED");
    assert.equal((await post("/session/rpc", rpcBody("disabled", "process.run", params, { grantId: execute.grantId }))).error.code, "PERMISSION_DENIED");
    assert.equal(count, before);
    assert.equal((await write("stable", "default", stable.grantId)).result.ok, true);
    assert.equal((await write("scripts", "scripts", scripts.grantId)).result.ok, true);
    assert.deepEqual((await status()).methods, refreshed.methods);
    for (const mismatch of [{ ...refreshed, sessionId: "other" }, { ...refreshed, engineId: "other" }]) {
      const error = once(socket, "message");
      socket.send(JSON.stringify({ ...mismatch, workspaces: ["wrong"] }));
      assert.equal(JSON.parse((await error)[0].toString()).error.code, "INVALID_PARAMS");
      assert.deepEqual((await status()).workspaces, refreshed.workspaces);
    }
    const removed = await mutation("docs");
    socket.send(JSON.stringify({ ...refreshed, workspaces: ["default", "scripts"] }));
    await waitUntil(async () => (await status()).workspaces?.length === 2);
    assert.equal((await write("removed", "docs", removed.grantId)).error.code, "PERMISSION_DENIED");
    // When either side omits generations, unchanged names retain grants.
    const legacy = await mutation("default");
    socket.send(JSON.stringify({ ...base, workspaceGenerations: undefined, workspaces: ["default", "legacy"], processWorkspaces: [] }));
    await waitUntil(async () => (await status()).workspaces?.includes("legacy") === true);
    assert.equal((await write("legacy", "default", legacy.grantId)).result.ok, true);
    socket.send(JSON.stringify({ ...base, workspaces: ["default", "new-engine"], processWorkspaces: [], workspaceGenerations: { default: "changed", "new-engine": "token" } }));
    await waitUntil(async () => (await status()).workspaces?.includes("new-engine") === true);
    assert.equal((await write("legacy-upgrade", "default", legacy.grantId)).result.ok, true);
    socket.close(); await once(socket, "close");
  }, { logger: () => {} });
});

test("grant revocation compares readiness across sessions because mutation grants outlive them", async () => {
  await withGateway(async url => {
    const status = async () => (await (await fetch(`${url}/session/status`)).json()) as { status: string; workspaces?: string[] };
    const post = async (path: string, body: unknown) => (await (await fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json()) as any;
    const ready = (sessionId: string, docs: string) => ({ type: "session.ready", protocol: "reach-rpc", version: "1.0", sessionId, engineId: "test-engine", workspaces: ["default", "docs"], workspaceGenerations: { default: "d1", docs }, methods: ["fs.write"] });
    const first = await openEngineSession(url, { ready: false });
    first.socket.send(JSON.stringify(ready(first.sessionId, "a1")));
    await waitUntil(async () => (await status()).status === "ready");
    const docs = await post("/grants", { workspace: "docs", path: "file", methods: ["fs.write"] });
    const stable = await post("/grants", { workspace: "default", path: "file", methods: ["fs.write"] });
    first.socket.close(); await once(first.socket, "close");
    await waitUntil(async () => (await status()).status !== "ready");
    // The Engine repointed docs while no session was live.
    const second = await openEngineSession(url, { ready: false });
    attachMockEngine(second.socket);
    second.socket.send(JSON.stringify(ready(second.sessionId, "a2")));
    await waitUntil(async () => (await status()).status === "ready");
    const write = (id: string, workspace: string, grantId: string) => post("/session/rpc", rpcBody(id, "fs.write", { workspace, path: "file", content: "x", mode: "create" }, { grantId }));
    assert.equal((await write("repointed", "docs", docs.grantId)).error.code, "PERMISSION_DENIED");
    assert.equal((await write("stable", "default", stable.grantId)).result.ok, true);
    second.socket.close(); await once(second.socket, "close");
  }, { logger: () => {} });
});
