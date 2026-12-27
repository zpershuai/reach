import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { createGateway } from "../gateway.js";
import { totp } from "./credentials.js";

const origin = "https://gateway.example.com";
const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
const password = "a long owner password";
const username = "owner";
const mcpHeaders = { "content-type": "application/json", accept: "application/json, text/event-stream" };
const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "openai-mcp", version: "1.0.0" } } };

async function fixture(options: { idleMs?: number; maxSessions?: number; totp?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "reach-oauth-"));
  let now = Date.now();
  const create = () => createGateway({ logger: () => {}, now: () => now, heartbeatIntervalSeconds: 1,
    authentication: { controllerToken: "c".repeat(48), engineToken: "e".repeat(48), engineId: "engine-a" },
    engines: [{ engineId: "engine-b", engineToken: "f".repeat(48) }],
    mcp: { sessionIdleMs: options.idleMs, maxSessions: options.maxSessions },
    console: { dataDir: directory, publicOrigin: origin, setupToken: "setup-token", trustedProxies: [], retentionDays: 30 },
  });
  let gateway = create();
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const address = gateway.address();
  assert.ok(address && typeof address === "object");
  let base = `http://127.0.0.1:${address.port}`;

  // Console setup and a signed-in session for the console API.
  const cookies = new Map<string, string>();
  let csrf = "";
  const consoleCall = async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
    const response = await fetch(`${base}/api/console/${path}`, { method, headers: { origin, "content-type": "application/json", "x-csrf-token": csrf,
      cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join("; ") }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    for (const value of response.headers.getSetCookie()) { const pair = value.split(";")[0]; const at = pair.indexOf("="); cookies.set(pair.slice(0, at), pair.slice(at + 1)); }
    const data = await response.json() as Record<string, any>;
    if (data.csrfToken) csrf = data.csrfToken;
    return { response, data };
  };
  await consoleCall("me");
  assert.equal((await consoleCall("setup", { token: "setup-token", username, password })).response.status, 200);
  // Most flows run with the owner's authenticator enabled; setup itself no longer enrols one.
  let secret = "";
  let recoveryCode = "";
  if (options.totp !== false) {
    secret = (await consoleCall("account/totp/begin", {})).data.secret as string;
    const enrolled = await consoleCall("account/totp/confirm", { code: totp(secret, now) });
    assert.equal(enrolled.response.status, 200);
    recoveryCode = enrolled.data.recoveryCodes[0];
  }

  const form = (path: string, values: Record<string, string>, headers: Record<string, string> = {}) => fetch(`${base}${path}`, {
    method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(values).toString(),
  });
  const register = async (metadata: Record<string, unknown> = {}) => {
    const response = await fetch(`${base}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "ChatGPT", redirect_uris: [redirectUri], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none", ...metadata }) });
    assert.equal(response.status, 201);
    return response.json() as Promise<Record<string, any>>;
  };
  /** Runs the browser part of the flow and returns the redirect back to the client. */
  const approve = async (clientId: string, verifier: string, decision = "approve", fields: Record<string, string> = {}) => {
    const query = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, state: "state-1",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", resource: `${origin}/mcp`, scope: "reach" });
    const page = await fetch(`${base}/oauth/authorize?${query}`);
    assert.equal(page.status, 200);
    // no-referrer would make browsers send `Origin: null` on the form post.
    assert.equal(page.headers.get("referrer-policy"), "same-origin");
    assert.match(page.headers.get("content-security-policy")!, /form-action 'self' https:\/\/chatgpt\.com/);
    const html = await page.text();
    assert.match(html, /wants to use this Gateway/);
    assert.doesNotMatch(html, /permission\.|checkbox|name="username"/);
    assert.equal(html.includes('name="code"'), !!secret);
    assert.match(html, /default workspace on all current and future devices/);
    assert.match(html, /Approving again replaces previous permissions/);
    const request = /name="request" value="([^"]+)"/.exec(html)![1];
    if (secret) now += 30_000; // A fresh TOTP step; the setup code was consumed.
    return form("/oauth/authorize", { request, password, ...(secret ? { code: totp(secret, now) } : {}), decision, ...fields }, { origin });
  };
  /** Completes authorization for a public client and returns its tokens. */
  const grant = async (clientId: string) => {
    const verifier = randomBytes(32).toString("base64url");
    const code = new URL((await approve(clientId, verifier, "approve")).headers.get("location")!).searchParams.get("code")!;
    const response = await form("/oauth/token", { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: redirectUri, code_verifier: verifier });
    assert.equal(response.status, 200);
    return response.json() as Promise<Record<string, any>>;
  };
  const sockets: WebSocket[] = [];
  const ownerStatus = async (engineId = "engine-a") => (await fetch(`${base}/session/status?engineId=${engineId}`, { headers: { authorization: `Bearer ${"c".repeat(48)}` } })).json() as Promise<Record<string, any>>;
  const waitFor = async (check: () => Promise<boolean>) => { for (let n = 0; n < 500; n++) { if (await check()) return; await delay(5); } assert.fail("OAuth fixture did not converge"); };
  const engine = async (engineId = "engine-a", failFirstClose = false, token = (engineId === "engine-a" ? "e" : "f").repeat(48)) => {
    const calls: string[] = [];
    const files = new Map<string, string>();
    const lease = await (await fetch(`${base}/heartbeat`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ device: { id: engineId } }) })).json() as any;
    const socket = new WebSocket(`${base.replace("http:", "ws:")}${lease.endpoint}&token=${lease.token}`);
    sockets.push(socket); await once(socket, "open");
    let closes = 0;
    socket.on("message", data => {
      const message = JSON.parse(data.toString());
      if (message.type === "session.close") {
        closes++;
        if (failFirstClose && closes === 1) return;
        socket.send(JSON.stringify({ type: "session.closed", sessionId: lease.sessionId, reason: "agent_requested" })); socket.close();
      }
      if (message.type === "request") {
        calls.push(message.method);
        const { path, content, launchId } = message.params;
        if (message.method === "fs.write") files.set(path, content);
        const result = message.method === "process.run" ? { processId: "process-a", launchId, state: "running" }
          : { content: files.get(path) ?? "fixture", revision: "a".repeat(64) };
        socket.send(JSON.stringify({ type: "response", requestId: message.requestId, result }));
      }
    });
    socket.send(JSON.stringify({ type: "session.ready", protocol: "reach-rpc", version: "1.0", sessionId: lease.sessionId, engineId, workspaces: ["docs", "default"], processWorkspaces: ["default", "docs"], methods: ["fs.read", "fs.write", "process.run"] }));
    await waitFor(async () => (await ownerStatus(engineId)).status === "ready");
    return { socket, calls, closes: () => closes };
  };
  const mcp = async (token: string) => {
    const headers = { ...mcpHeaders, authorization: `Bearer ${token}` };
    const initialized = await fetch(`${base}/mcp`, { method: "POST", headers, body: JSON.stringify(initialize) });
    assert.equal(initialized.status, 200);
    const sessionHeaders = { ...headers, "mcp-session-id": initialized.headers.get("mcp-session-id")!, "mcp-protocol-version": "2025-06-18" };
    await fetch(`${base}/mcp`, { method: "POST", headers: sessionHeaders, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
    const call = (body: unknown) => fetch(`${base}/mcp`, { method: "POST", headers: sessionHeaders, body: JSON.stringify(body) });
    const notifications = () => fetch(`${base}/mcp`, { headers: sessionHeaders });
    return { call, notifications, tool: (name: string, deviceId = "engine-a") => call({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: { deviceId } } }) };
  };
  const restart = async () => {
    await new Promise<void>(resolve => gateway.close(() => resolve()));
    gateway = create();
    gateway.listen(0, "127.0.0.1");
    await once(gateway, "listening");
    const address = gateway.address();
    assert.ok(address && typeof address === "object");
    base = `http://127.0.0.1:${address.port}`;
  };
  return { directory, get base() { return base; }, get gateway() { return gateway; }, restart, recoveryCode, consoleCall, form, register, approve, grant, engine, ownerStatus, waitFor, mcp, advance: (ms: number) => { now += ms; },
    close: async () => { for (const socket of sockets) socket.terminate(); await new Promise<void>(resolve => gateway.close(() => resolve())); rmSync(directory, { recursive: true, force: true }); } };
}

test("a full OAuth pool recycles idle transports and leaves room for a different client", async () => {
  const f = await fixture({ totp: false, maxSessions: 2 });
  try {
    const token = (await f.grant((await f.register()).client_id)).access_token;
    const other = (await f.grant((await f.register()).client_id)).access_token;
    const first = await f.mcp(token);
    await first.tool("pick_device");
    await f.engine();
    const second = await f.mcp(token);
    const third = await f.mcp(token);
    const ping = { jsonrpc: "2.0", id: 3, method: "ping" };
    assert.equal((await first.call(ping)).status, 404);
    const newcomer = await f.mcp(other);
    assert.equal((await second.call(ping)).status, 404);
    assert.equal((await third.call(ping)).status, 200);
    assert.equal((await newcomer.call(ping)).status, 200);
    assert.equal((await f.ownerStatus()).status, "ready");
  } finally { await f.close(); }
});

test("capacity pressure leaves an attached OAuth notification stream usable", async () => {
  const f = await fixture({ totp: false, maxSessions: 1 });
  try {
    const token = (await f.grant((await f.register()).client_id)).access_token;
    const session = await f.mcp(token);
    const stream = await session.notifications();
    assert.equal(stream.status, 200);
    try {
      const response = await fetch(`${f.base}/mcp`, { method: "POST",
        headers: { ...mcpHeaders, authorization: `Bearer ${token}` }, body: JSON.stringify(initialize) });
      assert.equal(response.status, 503);
      assert.equal((await session.call({ jsonrpc: "2.0", id: 3, method: "ping" })).status, 200);
    } finally { await stream.body?.cancel(); }
  } finally { await f.close(); }
});

test("OAuth accepts long state through approval and rejects oversized forms before consent", async () => {
  const f = await fixture({ totp: false });
  try {
    const { client_id } = await f.register();
    const authorize = (state: string) => {
      const query = new URLSearchParams({ response_type: "code", client_id, redirect_uri: redirectUri, state,
        code_challenge: "a".repeat(43), code_challenge_method: "S256" });
      return fetch(`${f.base}/oauth/authorize?${query}`, { redirect: "manual" });
    };
    const state = "s".repeat(3000);
    const page = await authorize(state);
    const request = /name="request" value="([^"]+)"/.exec(await page.text())![1];
    const approved = await f.form("/oauth/authorize", { request, password, decision: "approve" }, { origin });
    const callback = new URL(approved.headers.get("location")!);
    assert.ok(callback.searchParams.get("code"));
    assert.equal(callback.searchParams.get("state"), state);
    const oversized = await authorize("s".repeat(13000));
    assert.equal(oversized.status, 400);
    assert.equal((await oversized.json() as { error: string }).error, "invalid_request");
    const malformed = await f.form("/oauth/token", { grant_type: "authorization_code" },
      { authorization: "Basic " + Buffer.from("client:%").toString("base64") });
    assert.equal(malformed.status, 401);
    assert.equal((await malformed.json() as { error: string }).error, "invalid_client");
  } finally { await f.close(); }
});

test("OAuth binds fresh consent and refresh to the verified account without inferring legacy identities", async () => {
  const f = await fixture({ totp: false });
  const db = new DatabaseSync(join(f.directory, "reach.db"));
  try {
    const app = await f.register();
    const client_id = app.client_id;
    const tokens = await f.grant(client_id);
    const rows = () => db.prepare("SELECT DISTINCT family,subject_id FROM oauth_tokens WHERE used_at IS NULL").all();
    const family = rows()[0].family;
    assert.equal(rows()[0].subject_id, 1);
    const refresh = async (refresh_token: string) => {
      const result = await f.form("/oauth/token", { grant_type: "refresh_token", client_id, refresh_token });
      assert.equal(result.status, 200);
      return await result.json() as Record<string, string>;
    };
    const next = await refresh(tokens.refresh_token);
    assert.deepEqual(rows().map(r => ({ ...r })), [{ family, subject_id: 1 }]);
    for (const response of [tokens, next])
      assert.deepEqual(Object.keys(response).sort(), ["access_token", "expires_in", "refresh_token", "scope", "token_type"]);
    db.exec("UPDATE oauth_tokens SET subject_id=NULL");
    const legacy = await refresh(next.refresh_token);
    assert.equal(rows()[0].subject_id, null);
    assert.equal((await (await f.mcp(legacy.access_token)).tool("list_devices")).status, 200);

    db.prepare(`INSERT INTO credential_assignments(principal_id,engine_id,consumer_id,operation,target,revision,key_id,approver_id)
      VALUES (?, 'engine-a','desktop','unlock','lab','fixture','fixture',1)`).run("oauth:" + client_id);
    await f.grant(client_id);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM credential_assignments").get()!.n, 0);
  } finally { db.close(); await f.close(); }
});

test("ChatGPT-style OAuth flow discovers, registers, approves and calls MCP with rotating tokens", async () => {
  const f = await fixture();
  try {
    const challenge = await fetch(`${f.base}/mcp`, { method: "POST", headers: mcpHeaders, body: JSON.stringify(initialize) });
    assert.equal(challenge.status, 401);
    assert.equal(challenge.headers.get("www-authenticate"), `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`);
    const resource = await (await fetch(`${f.base}/.well-known/oauth-protected-resource/mcp`)).json() as Record<string, any>;
    assert.deepEqual([resource.resource, resource.authorization_servers], [`${origin}/mcp`, [origin]]);
    const metadata = await (await fetch(`${f.base}/.well-known/oauth-authorization-server`)).json() as Record<string, any>;
    assert.equal(metadata.registration_endpoint, `${origin}/oauth/register`);
    assert.deepEqual(metadata.code_challenge_methods_supported, ["S256"]);

    const client = await f.register();
    const verifier = randomBytes(32).toString("base64url");
    const approved = await f.approve(client.client_id, verifier);
    assert.equal(approved.status, 302);
    const callback = new URL(approved.headers.get("location")!);
    assert.equal(`${callback.origin}${callback.pathname}`, redirectUri);
    assert.equal(callback.searchParams.get("state"), "state-1");
    assert.equal(callback.searchParams.get("iss"), origin);
    const code = callback.searchParams.get("code")!;

    const wrongVerifier = await f.form("/oauth/token", { grant_type: "authorization_code", code, client_id: client.client_id, redirect_uri: redirectUri, code_verifier: "x".repeat(43) });
    assert.equal(wrongVerifier.status, 400);
    // A failed exchange consumes the code.
    const consumed = await f.form("/oauth/token", { grant_type: "authorization_code", code, client_id: client.client_id, redirect_uri: redirectUri, code_verifier: verifier });
    assert.equal(((await consumed.json()) as Record<string, any>).error, "invalid_grant");

    const second = new URL((await f.approve(client.client_id, verifier)).headers.get("location")!).searchParams.get("code")!;
    const exchanged = await f.form("/oauth/token", { grant_type: "authorization_code", code: second, client_id: client.client_id, redirect_uri: redirectUri, code_verifier: verifier, resource: `${origin}/mcp` });
    assert.equal(exchanged.status, 200);
    const tokens = await exchanged.json() as Record<string, any>;
    assert.equal(tokens.token_type, "Bearer");

    const initialized = await fetch(`${f.base}/mcp`, { method: "POST", headers: { ...mcpHeaders, authorization: `Bearer ${tokens.access_token}` }, body: JSON.stringify(initialize) });
    assert.equal(initialized.status, 200);
    assert.ok(initialized.headers.get("mcp-session-id"));

    const refreshed = await f.form("/oauth/token", { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id });
    assert.equal(refreshed.status, 200);
    const next = await refreshed.json() as Record<string, any>;
    const stale = await fetch(`${f.base}/mcp`, { method: "POST", headers: { ...mcpHeaders, authorization: `Bearer ${tokens.access_token}` }, body: JSON.stringify(initialize) });
    assert.equal(stale.status, 401);
    assert.match(stale.headers.get("www-authenticate")!, /error="invalid_token"/);

    // Replaying a rotated refresh token revokes the grant.
    assert.equal((await f.form("/oauth/token", { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id })).status, 400);
    assert.equal((await fetch(`${f.base}/mcp`, { method: "POST", headers: { ...mcpHeaders, authorization: `Bearer ${next.access_token}` }, body: JSON.stringify(initialize) })).status, 401);
  } finally { await f.close(); }
});

test("OAuth approval requires the owner's second factor, honours denial and console revocation", async () => {
  const f = await fixture();
  try {
    const client = await f.register({ token_endpoint_auth_method: "client_secret_post" });
    assert.ok(client.client_secret);
    const verifier = randomBytes(32).toString("base64url");

    const query = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: redirectUri, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" });
    const request = /name="request" value="([^"]+)"/.exec(await (await fetch(`${f.base}/oauth/authorize?${query}`)).text())![1];
    const forged = await f.form("/oauth/authorize", { request, username, password, code: "000000", decision: "approve" }, { origin: "https://evil.example" });
    assert.equal(forged.status, 403);
    const wrong = await f.form("/oauth/authorize", { request, username, password, code: "000000", decision: "approve" }, { origin });
    assert.equal(wrong.status, 401);

    const denied = await f.approve(client.client_id, verifier, "deny");
    assert.equal(new URL(denied.headers.get("location")!).searchParams.get("error"), "access_denied");

    const code = new URL((await f.approve(client.client_id, verifier)).headers.get("location")!).searchParams.get("code")!;
    const noSecret = await f.form("/oauth/token", { grant_type: "authorization_code", code, client_id: client.client_id, code_verifier: verifier });
    assert.equal(noSecret.status, 401);
    const code2 = new URL((await f.approve(client.client_id, verifier)).headers.get("location")!).searchParams.get("code")!;
    const tokens = await (await f.form("/oauth/token", { grant_type: "authorization_code", code: code2, client_id: client.client_id, client_secret: client.client_secret, code_verifier: verifier })).json() as Record<string, any>;
    assert.ok(tokens.access_token);

    const listed = await f.consoleCall("oauth");
    assert.deepEqual(listed.data.clients.map((entry: Record<string, unknown>) => entry.name), ["ChatGPT"]);
    // Revocation is a sensitive action: the console re-authenticated at setup within the last 10 minutes.
    assert.equal((await f.consoleCall(`oauth/${client.client_id}`, undefined, "DELETE")).response.status, 200);
    assert.equal((await fetch(`${f.base}/mcp`, { method: "POST", headers: { ...mcpHeaders, authorization: `Bearer ${tokens.access_token}` }, body: JSON.stringify(initialize) })).status, 401);
    assert.equal((await f.consoleCall("oauth")).data.clients.length, 0);
  } finally { await f.close(); }
});

test("OAuth registration rejects unsafe redirect URIs and authorization requires PKCE", async () => {
  const f = await fixture();
  try {
    for (const uris of [["http://example.com/cb"], ["https://example.com/cb#frag"], [], "https://example.com"]) {
      const response = await fetch(`${f.base}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: uris }) });
      assert.equal(response.status, 400);
    }
    const client = await f.register();
    const missingPkce = await fetch(`${f.base}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: redirectUri, state: "s" })}`, { redirect: "manual" });
    assert.equal(missingPkce.status, 302);
    assert.equal(new URL(missingPkce.headers.get("location")!).searchParams.get("error"), "invalid_request");
    const foreign = await fetch(`${f.base}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: "https://evil.example/cb" })}`, { redirect: "manual" });
    assert.equal(foreign.status, 400);
  } finally { await f.close(); }
});

test("OAuth rejects old selections and persists automatic access until explicitly restricted", async () => {
  const f = await fixture();
  try {
    const client = await f.register();
    const verifier = randomBytes(32).toString("base64url");
    const obsolete = await f.approve(client.client_id, verifier, "approve", {
      "permission.0.engineId": "engine-a", "permission.0.workspace": "docs", "permission.0.read": "on",
    });
    assert.equal(obsolete.status, 400);
    assert.deepEqual((await f.consoleCall("access-clients")).data.clients, []);
    const tokens = await f.grant(client.client_id);
    const clients = (await f.consoleCall("access-clients")).data.clients;
    assert.equal(clients.length, 1);
    assert.equal(clients[0].allEnginesDefault, true);
    assert.deepEqual(clients[0].permissions, []);
    const path = `access-clients/${encodeURIComponent(clients[0].id)}/policy`;
    const permissions = [{ engineId: "engine-a", workspace: "docs", read: true, write: false, execute: false }];
    const restricted = await f.consoleCall(path, { permissions }, "PATCH");
    assert.equal(restricted.data.client.allEnginesDefault, false);
    assert.deepEqual(restricted.data.client.permissions, permissions);
    assert.equal((await f.consoleCall(path, { permissions, allEnginesDefault: true }, "PATCH")).response.status, 400);
    assert.equal(clients[0].id, `oauth:${client.client_id}`);
    assert.equal(clients[0].legacyGlobal, false); assert.equal(clients[0].reviewRequired, false);
    const headers = { ...mcpHeaders, authorization: `Bearer ${tokens.access_token}` };
    const initialized = await fetch(`${f.base}/mcp`, { method: "POST", headers, body: JSON.stringify(initialize) });
    const sessionHeaders = { ...headers, "mcp-session-id": initialized.headers.get("mcp-session-id")!, "mcp-protocol-version": "2025-06-18" };
    assert.equal((await fetch(`${f.base}/mcp`, { method: "POST", headers: sessionHeaders, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) })).status, 202);
    const list = await (await fetch(`${f.base}/mcp`, { method: "POST", headers: sessionHeaders, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) })).json() as any;
    assert.ok(list.result.tools.some((tool: any) => tool.name === "fs_read"));
    assert.ok(!list.result.tools.some((tool: any) => ["fs_write", "fs_edit", "process_run"].includes(tool.name)));
    const write = await fetch(`${f.base}/grants`, { method: "POST", headers, body: JSON.stringify({ workspace: "docs", path: "x.txt", methods: ["fs.write"] }) });
    assert.equal(write.status, 403);
  } finally { await f.close(); }
});

test("MCP sessions stay bound to the OAuth client that created them across token refresh", async () => {
  const f = await fixture();
  try {
    const a = await f.register();
    const b = await f.register({ client_name: "Other" });
    const tokensA = await f.grant(a.client_id);
    const tokensB = await f.grant(b.client_id);
    const call = (token: string, body: unknown, sessionId?: string, method = "POST") => fetch(`${f.base}/mcp`, { method,
      headers: { ...mcpHeaders, authorization: `Bearer ${token}`, ...(sessionId ? { "mcp-session-id": sessionId, "mcp-protocol-version": "2025-06-18" } : {}) },
      ...(method === "POST" ? { body: JSON.stringify(body) } : {}) });
    const sessionId = (await call(tokensA.access_token, initialize)).headers.get("mcp-session-id")!;
    assert.equal((await call(tokensA.access_token, { jsonrpc: "2.0", method: "notifications/initialized" }, sessionId)).status, 202);
    const ping = { jsonrpc: "2.0", id: 2, method: "ping" };
    assert.equal((await call(tokensB.access_token, ping, sessionId)).status, 404);
    assert.equal((await call(tokensB.access_token, undefined, sessionId, "DELETE")).status, 404);
    assert.equal((await call("c".repeat(48), ping, sessionId)).status, 404, "the controller token is a different principal");
    assert.equal((await call(tokensA.access_token, ping, sessionId)).status, 200);
    const refreshed = await (await f.form("/oauth/token", { grant_type: "refresh_token", refresh_token: tokensA.refresh_token, client_id: a.client_id })).json() as Record<string, any>;
    assert.equal((await call(refreshed.access_token, ping, sessionId)).status, 200);
    const listed = await (await call(refreshed.access_token, { jsonrpc: "2.0", id: 3, method: "tools/list" }, sessionId)).json() as any;
    for (const name of ["fs_write", "process_run"]) assert.ok(listed.result.tools.some((tool: any) => tool.name === name));
  } finally { await f.close(); }
});

test("OAuth policy reduction drains the idle ownership pool and refresh retains the reduced policy", async () => {
  const f = await fixture({ idleMs: 400 });
  try {
    const app = await f.register(); const tokens = await f.grant(app.client_id);
    const client = await f.mcp(tokens.access_token);
    assert.equal((await client.tool("pick_device")).status, 200); await f.engine();
    await delay(550);
    assert.equal((await f.ownerStatus()).status, "ready", "pool retains ownership during grace");
    const id = encodeURIComponent(`oauth:${app.client_id}`);
    assert.equal((await f.consoleCall(`access-clients/${id}/policy`, { permissions: [] }, "PATCH")).response.status, 200);
    await f.waitFor(async () => (await f.ownerStatus()).status === "none");
    const refreshed = await (await f.form("/oauth/token", { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: app.client_id })).json() as any;
    assert.ok(refreshed.access_token);
    const next = await f.mcp(refreshed.access_token);
    assert.equal((await next.tool("pick_device")).status, 404);
    const tools = await (await next.call({ jsonrpc: "2.0", id: 4, method: "tools/list" })).json() as any;
    assert.ok(!tools.result.tools.some((tool: any) => tool.name === "fs_read"));
    assert.equal((await f.ownerStatus()).status, "none");
  } finally { await f.close(); }
});

for (const action of ["console-revoke", "token-revoke", "refresh-replay"] as const) {
  test(`OAuth ${action} invalidates tokens and drains only its client's pool`, async () => {
    const f = await fixture();
    try {
      const app = await f.register(); const other = await f.register({ client_name: "Other fixture" });
      const tokens = await f.grant(app.client_id);
      const otherTokens = await f.grant(other.client_id);
      const client = await f.mcp(tokens.access_token); const otherClient = await f.mcp(otherTokens.access_token);
      await client.tool("pick_device"); const engine = await f.engine("engine-a", action === "refresh-replay");
      await otherClient.tool("pick_device", "engine-b"); await f.engine("engine-b");
      let invalidatedToken = tokens.access_token;
      if (action === "console-revoke") assert.equal((await f.consoleCall(`oauth/${app.client_id}`, undefined, "DELETE")).response.status, 200);
      if (action === "token-revoke") assert.equal((await f.form("/oauth/revoke", { client_id: app.client_id, token: tokens.access_token })).status, 200);
      if (action === "refresh-replay") {
        const refreshed = await (await f.form("/oauth/token", { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: app.client_id })).json() as any;
        invalidatedToken = refreshed.access_token;
        assert.equal((await f.form("/oauth/token", { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: app.client_id })).status, 400);
      }
      assert.equal((await fetch(`${f.base}/mcp`, { method: "POST", headers: { ...mcpHeaders, authorization: `Bearer ${invalidatedToken}` }, body: JSON.stringify(initialize) })).status, 401);
      await f.waitFor(async () => (await f.ownerStatus()).status === "none");
      if (action === "refresh-replay") assert.ok(engine.closes() >= 2, "cleanup retries after the first close is unacknowledged");
      assert.equal((await f.ownerStatus("engine-b")).status, "ready");
      assert.equal((await otherClient.call({ jsonrpc: "2.0", id: 9, method: "ping" })).status, 200);
      assert.equal((await f.form("/oauth/token", { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: app.client_id })).status >= 400, true);
    } finally { await f.close(); }
  });
}

test("anonymous OAuth traffic cannot crowd out an approval in progress", async () => {
  const f = await fixture();
  try {
    const client = await f.register();
    const verifier = randomBytes(32).toString("base64url");
    const query = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: redirectUri,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" });
    const request = /name="request" value="([^"]+)"/.exec(await (await fetch(`${f.base}/oauth/authorize?${query}`)).text())![1];
    for (let index = 0; index < 300; index++) assert.equal((await fetch(`${f.base}/oauth/authorize?${query}`)).status, 200);
    let limited = 0;
    for (let index = 0; index < 40; index++) {
      const response = await fetch(`${f.base}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [redirectUri] }) });
      if (response.status === 429) limited++;
    }
    assert.ok(limited > 0, "anonymous registration is rate limited per peer");
    assert.equal((await fetch(`${f.base}/oauth/authorize?${query}`)).status, 200, "the in-progress registration survives");
    // Browsers that still send Origin: null are accepted only with Sec-Fetch-Site: same-origin.
    const denied = await f.form("/oauth/authorize", { request, decision: "deny" }, { origin: "null", "sec-fetch-site": "same-origin" });
    assert.equal(new URL(denied.headers.get("location")!).searchParams.get("error"), "access_denied");
    assert.equal((await f.form("/oauth/authorize", { request, decision: "deny" }, { origin: "null" })).status, 403);
    assert.equal((await f.form("/oauth/authorize", { request: `${request.slice(0, -2)}xx`, decision: "deny" }, { origin })).status, 400, "tampered requests are rejected");
    f.advance(11 * 60_000);
    assert.equal((await f.form("/oauth/authorize", { request, decision: "deny" }, { origin })).status, 400, "requests still expire");
  } finally { await f.close(); }
});

test("approval pages follow the console cookie or browser language, including failed and rate-limited approvals", async () => {
  const f = await fixture();
  try {
    const client = await f.register();
    const query = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: redirectUri,
      code_challenge: createHash("sha256").update("v".repeat(43)).digest("base64url"), code_challenge_method: "S256" });
    const url = `${f.base}/oauth/authorize?${query}`;
    const chinese = await fetch(url, { headers: { "accept-language": "zh-CN,zh;q=0.9" } });
    assert.equal(chinese.headers.get("vary"), "Accept-Language, Cookie");
    const html = await chinese.text();
    assert.match(html, /<html lang="zh-CN">/);
    assert.doesNotMatch(html, /name="username"|permission\.|checkbox/);
    for (const text of ["未来新增设备的 default 工作区", "重新批准会替换", "密码", "身份验证码或恢复码", "批准", "拒绝"]) assert.ok(html.includes(text));
    const english = await fetch(url, { headers: { cookie: "reach_lang=en", "accept-language": "zh-CN" } });
    assert.match(await english.text(), /<html lang="en">/);
    const tampered = await fetch(url, { headers: { cookie: "reach_lang=<script>", "accept-language": "zh-CN" } });
    const safe = await tampered.text();
    assert.match(safe, /<html lang="zh-CN">/);
    assert.ok(!safe.includes("<script>"));
    const request = /name="request" value="([^"]+)"/.exec(html)![1];
    const values = { request, username, password, code: "wrong", decision: "approve" };
    const headers = { origin, cookie: "reach_lang=zh-CN", "accept-language": "en" };
    const wrong = await f.form("/oauth/authorize", values, headers);
    assert.equal(wrong.status, 401);
    assert.match(await wrong.text(), /密码或身份验证码错误/);
    let limited = wrong;
    for (let i = 0; i < 5; i++) limited = await f.form("/oauth/authorize", values, headers);
    assert.equal(limited.status, 429);
    const limitedHtml = await limited.text();
    assert.match(limitedHtml, /<html lang="zh-CN">/);
    assert.match(limitedHtml, /尝试次数过多/);
    assert.ok(limited.headers.get("retry-after"));
  } finally { await f.close(); }
});

test("non-OAuth requests do not inspect language headers", async () => {
  const { OAuthServer } = await import("./oauth.js");
  const handler = Object.create(OAuthServer.prototype) as InstanceType<typeof OAuthServer>;
  const request = { get headers(): import("node:http").IncomingHttpHeaders { throw new Error("Language headers must not be read"); } } as import("node:http").IncomingMessage;
  for (const path of ["/mcp", "/api/console/snapshot", "/heartbeat"]) {
    assert.equal(await handler.handle(new URL(path, origin), request, {} as import("node:http").ServerResponse), false);
  }
});

test("approval needs an enabled admin account; TOTP is asked only when that account enabled it", async () => {
  const f = await fixture({ totp: false });
  try {
    const client = await f.register();
    const verifier = randomBytes(32).toString("base64url");
    const approved = await f.approve(client.client_id, verifier);
    assert.equal(approved.status, 302);
    assert.ok(new URL(approved.headers.get("location")!).searchParams.get("code"), "the sole admin without TOTP approves with only a password");
    const actions = f.gateway.events!.replay(0).filter(event => event.type === "admin.action" && event.action === "oauth.authorize:ChatGPT");
    assert.equal(actions.at(-1)?.caller?.label, username);

    assert.equal((await f.consoleCall("users", { username: "viewer", password: "a long viewer password", role: "user" })).response.status, 201);
    const query = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: redirectUri, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" });
    const request = /name="request" value="([^"]+)"/.exec(await (await fetch(`${f.base}/oauth/authorize?${query}`)).text())![1];
    const failuresBefore = f.gateway.events!.replay(0).filter(event => event.type === "auth.failed").length;
    const viewer = await f.form("/oauth/authorize", { request, username: "viewer", password: "a long viewer password", decision: "approve" }, { origin });
    assert.equal(viewer.status, 401);
    assert.equal(viewer.headers.get("location"), null, "no code is issued to a read-only account");
    assert.match(await viewer.text(), /cannot approve applications/);
    assert.ok(f.gateway.events!.replay(0).filter(event => event.type === "auth.failed").length > failuresBefore, "the refused approval is audited");
  } finally { await f.close(); }
});

test("an admin with TOTP who omits the code is asked for it and no code is issued", async () => {
  const f = await fixture();
  try {
    const client = await f.register();
    const verifier = randomBytes(32).toString("base64url");
    const query = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: redirectUri, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" });
    const request = /name="request" value="([^"]+)"/.exec(await (await fetch(`${f.base}/oauth/authorize?${query}`)).text())![1];
    const missing = await f.form("/oauth/authorize", { request, password, decision: "approve" }, { origin });
    assert.equal(missing.headers.get("location"), null);
    assert.match(await missing.text(), /uses an authenticator/);
  } finally { await f.close(); }
});

test("approval binds the enabled admin mode and rejects stale forms", async () => {
  const f = await fixture({ totp: false });
  try {
    const client = await f.register();
    const query = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: redirectUri,
      code_challenge: createHash("sha256").update("v".repeat(43)).digest("base64url"), code_challenge_method: "S256" });
    const page = async (multiple: boolean) => {
      const html = await (await fetch(`${f.base}/oauth/authorize?${query}`)).text();
      assert.equal(html.includes('name="username"'), multiple);
      assert.doesNotMatch(html, /permission\.|engine-a|engine-b/);
      return /name="request" value="([^"]+)"/.exec(html)![1];
    };
    const submit = (request: string, fields: Record<string, string> = {}) =>
      f.form("/oauth/authorize", { request, password, decision: "approve", ...fields }, { origin });
    const first = await page(false);
    const second = await f.consoleCall("users", { username: "another", password, role: "admin" });
    assert.equal(second.response.status, 201);
    assert.equal((await submit(first)).status, 400);
    const named = await page(true);
    assert.equal((await submit(named)).status, 401);
    assert.equal((await submit(named, { username: "another" })).status, 302);
    assert.equal(f.gateway.events!.replay(0).filter(e => e.action === "oauth.authorize:ChatGPT").at(-1)?.caller?.label, "another");
    assert.equal((await f.consoleCall(`users/${second.data.user.id}`, { disabled: true }, "PATCH")).response.status, 200);
    assert.equal((await submit(named, { username })).status, 400);
    const sole = await page(false);
    assert.equal((await submit(sole, { username: "another" })).status, 401);
    assert.equal((await submit(sole)).status, 302);
  } finally { await f.close(); }
});

test("sole admin can supply a recovery code exactly once", async () => {
  const f = await fixture();
  try {
    const app = await f.register();
    const verifier = randomBytes(32).toString("base64url");
    for (const status of [302, 401]) {
      assert.equal((await f.approve(app.client_id, verifier, "approve", { code: f.recoveryCode })).status, status);
    }
  } finally { await f.close(); }
});

test("the consent form works unchanged with zero devices and beyond the old row cap", async () => {
  const f = await fixture({ totp: false });
  try {
    f.gateway.registry.retainSeeds(new Set());
    assert.equal(f.gateway.registry.apis.size, 0);
    const app = await f.register();
    const verifier = randomBytes(32).toString("base64url");
    assert.equal((await f.approve(app.client_id, verifier)).status, 302);
    for (let i = 0; i < 130; i++) f.gateway.registry.add(`device-${i}`, "Example");
    assert.equal((await f.approve(app.client_id, verifier)).status, 302);
    const [client] = (await f.consoleCall("access-clients")).data.clients;
    assert.equal(client.allEnginesDefault, true);
    assert.deepEqual(client.permissions, []);
  } finally { await f.close(); }
});

test("the same MCP session reaches default on existing and later devices and loses removed devices", async () => {
  const f = await fixture({ totp: false });
  try {
    const app = await f.register();
    const tokens = await f.grant(app.client_id);
    const client = await f.mcp(tokens.access_token);
    const call = async (name: string, args: Record<string, string> = {}) => {
      const response = await client.call({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: args } });
      assert.equal(response.status, 200);
      return (await response.json() as any).result;
    };
    const value = async (name: string, args?: Record<string, string>) => {
      const result = await call(name, args);
      assert.ok(!result.isError, result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    const ids = async () => (await value("list_devices")).devices.map((device: { id: string }) => device.id).sort();
    assert.deepEqual(await ids(), ["engine-a", "engine-b"]);
    for (const deviceId of ["engine-a", "later"]) {
      const token = deviceId === "later" ? f.gateway.registry.add(deviceId, "Later").token : undefined;
      if (token) assert.deepEqual(await ids(), ["engine-a", "engine-b", "later"]);
      await client.tool("pick_device", deviceId);
      const engine = await f.engine(deviceId, false, token);
      const workspaces = await value("list_workspaces", { deviceId });
      assert.deepEqual(workspaces.workspaces, ["default"]);
      assert.deepEqual(workspaces.processWorkspaces, ["default"]);
      const file = { deviceId, workspace: "default", path: "example.txt" };
      await value("fs_write", { ...file, content: deviceId, mode: "create" });
      assert.equal((await value("fs_read", file)).content, deviceId);
      const run = { deviceId, workspace: "default", script: "example.mjs", launchId: "job-1" };
      assert.equal((await value("process_run", run)).state, "running");
      for (const name of ["fs_read", "fs_write", "process_run"]) {
        const result = await call(name, { ...(name === "process_run" ? run : file), workspace: "docs" });
        assert.equal(result.isError, true);
        assert.match(result.content[0].text, /PERMISSION_DENIED/);
      }
      assert.deepEqual(engine.calls, ["fs.write", "fs.read", "process.run"]);
    }
    f.gateway.registry.remove("later");
    assert.deepEqual(await ids(), ["engine-a", "engine-b"]);
    assert.equal((await client.tool("list_workspaces", "later")).status, 404);
  } finally { await f.close(); }
});

test("restrictions persist across refresh and restart until explicit approval and retire old authority", async () => {
  const f = await fixture({ totp: false });
  try {
    const app = await f.register();
    const other = await f.grant((await f.register()).client_id);
    const tokens = await f.grant(app.client_id);
    const verifier = randomBytes(32).toString("base64url");
    const pending = await f.approve(app.client_id, verifier);
    const code = new URL(pending.headers.get("location")!).searchParams.get("code")!;
    const client = await f.mcp(tokens.access_token);
    await client.tool("pick_device");
    await f.engine();
    const post = (token: string, path: string, body: unknown) => fetch(f.base + path, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body),
    });
    const grant = await (await post(tokens.access_token, "/grants", { workspace: "default", path: "x", methods: ["fs.write"] })).json() as any;
    assert.ok(grant.grantId);
    const path = `access-clients/${encodeURIComponent("oauth:" + app.client_id)}`;
    const permissions = [{ engineId: "engine-a", workspace: "docs", read: true, write: false, execute: false }];
    assert.equal((await f.consoleCall(path + "/policy", { permissions }, "PATCH")).response.status, 200);
    await f.waitFor(async () => (await f.ownerStatus()).status === "none");
    const stale = await f.form("/oauth/token", { grant_type: "authorization_code", code, client_id: app.client_id, redirect_uri: redirectUri, code_verifier: verifier });
    assert.equal((await stale.json() as any).error, "invalid_grant");
    const rotated = await (await f.form("/oauth/token", { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: app.client_id })).json() as any;
    assert.ok(rotated.access_token);
    await f.restart();
    const limited = await f.mcp(rotated.access_token);
    assert.equal((await limited.tool("pick_device", "engine-b")).status, 404);
    assert.deepEqual((await f.consoleCall(path)).data.client.permissions, permissions);
    const renewed = await f.grant(app.client_id);
    const restored = await f.mcp(renewed.access_token);
    await restored.tool("pick_device");
    const engine = await f.engine();
    const write = await post(renewed.access_token, "/session/rpc", { requestId: "old-grant", method: "fs.write",
      params: { workspace: "default", path: "x", mode: "create", content: "sample" }, permission: grant });
    assert.equal((await write.json() as any).error.code, "PERMISSION_DENIED");
    assert.deepEqual(engine.calls, []);
    assert.equal((await f.consoleCall(path)).data.client.allEnginesDefault, true);
    assert.equal((await f.consoleCall(path, undefined, "DELETE")).response.status, 200);
    assert.equal((await restored.tool("list_workspaces")).status, 401);
    assert.equal((await (await f.mcp(other.access_token)).tool("list_devices")).status, 200);
  } finally { await f.close(); }
});
