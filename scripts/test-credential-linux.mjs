// This fixture runs only inside the disposable, network-isolated test container.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, randomBytes } from "node:crypto";
import {
  statSync,
  readdirSync,
  copyFileSync,
  chmodSync,
  chownSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { startRelay } from "./test-credential-relay.mjs";
import { WebSocketServer } from "ws";
import { binding, signCommand } from "./credential-signing.ts";
import { sealCredential } from "./credential-envelope.ts";

assert.equal(process.cwd(), "/test");
assert.ok(existsSync("/.dockerenv"));
const engineUid = 12001,
  vaultUid = 12002,
  uid = 12003;
const registry = "/test/registry.json",
  socket = "/run/reach-test/vault.sock";
for (const [path, owner, mode] of [
  ["/run/reach-test", vaultUid, 0o750],
  ["/private", uid, 0o700],
  ["/workspace", engineUid, 0o700],
]) {
  mkdirSync(path);
  chownSync(path, owner, vaultUid);
  chmodSync(path, mode);
}
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const token = () => randomBytes(32).toString("hex");
const secretMarker = token(),
  cookieMarker = token(),
  pageMarker = token();
function checkRedaction(data) {
  for (const marker of [secretMarker, cookieMarker, pageMarker]) {
    assert.ok(!data.includes(marker), "sensitive fixture marker disclosed");
  }
}
function scan(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = dir + "/" + entry.name;
    if (entry.isDirectory()) scan(path);
    else if (entry.isFile()) checkRedaction(readFileSync(path));
  }
}
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const options = { uid, gid: vaultUid };
const enroll = spawnSync("./reach-synthetic", ["--generate", "/private/keys"], options);
assert.equal(enroll.status, 0);
const keys = JSON.parse(enroll.stdout);
const scope = {
  engineId: "engine-a",
  sessionId: randomUUID(),
  principalId: "controller",
  policyRevision: 0,
  approverId: 1,
  authorizationId: token(),
  consumerId: "synthetic",
  revision: hash(readFileSync("./reach-synthetic")),
  keyId: hash(Buffer.from(keys.recipient, "hex")),
  operation: "login",
  target: "https://login.example.test/",
  expiresAt: Date.now() + 120000,
  challenge: "",
  mode: "pending",
  useUntil: 0,
  retainUntil: 0,
};
const { engineId, consumerId, revision, operation, target, sessionId } = scope;
writeFileSync(
  registry,
  JSON.stringify({
    version: 1,
    engineId,
    engineUid,
    vaultUid,
    socket,
    gatewayKey: publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"),
    consumers: [{ consumerId, uid, executable: "/test/reach-synthetic", revision, ...keys, operation, target }],
  }),
);
const children = [];
let adapter,
  site,
  registration,
  visits = 0,
  posts = 0,
  unexpected = 0,
  chrome;
const browser = existsSync("/opt/google/chrome/chrome");
function launch(binary, args, user, env = {}) {
  const child = spawn(binary, args, { uid: user, gid: vaultUid, env, stdio: ["ignore", "ignore", "inherit"] });
  children.push(child);
  return child;
}
const busEnv = {
  HOME: "/private",
  XDG_RUNTIME_DIR: "/private",
  XDG_DATA_HOME: "/private/data",
  DBUS_SESSION_BUS_ADDRESS: "unix:path=/private/bus",
};
async function keyring() {
  writeFileSync(
    "bus.conf",
    `<busconfig><type>session</type><listen>unix:path=/private/bus</listen>
    <policy context="default"><allow send_destination="*"/><allow receive_sender="*"/><allow own="*"/></policy></busconfig>`,
  );
  launch("/usr/bin/dbus-daemon", ["--nofork", "--config-file=/test/bus.conf"], uid, busEnv);
  await sleep(150);
  const keyring = spawn("/usr/bin/gnome-keyring-daemon", ["--unlock", "--foreground", "--components=secrets"], {
    ...options,
    env: busEnv,
    stdio: ["pipe", "ignore", "inherit"],
  });
  children.push(keyring);
  keyring.stdin.end(token());
  await sleep(400);
  const check = [
    "call",
    "--session",
    "--dest",
    "org.freedesktop.secrets",
    "--object-path",
    "/org/freedesktop/secrets/aliases/default",
    "--method",
    "org.freedesktop.DBus.Properties.Get",
    "org.freedesktop.Secret.Collection",
    "Locked",
  ];
  const probe = (user) =>
    spawnSync("/usr/bin/gdbus", check, { uid: user, gid: vaultUid, env: busEnv, timeout: 2000 });
  assert.equal(probe(uid).stdout.toString().trim(), "(<false>,)");
  assert.notEqual(probe(engineUid).status, 0);
}
const server = createServer((_, res) =>
  res.end(
    JSON.stringify({
      intervalSeconds: 5,
      endpoint: "/session",
      token: randomUUID(),
      sessionId,
      leaseExpiresAt: new Date(Date.now() + 240000).toISOString(),
    }),
  ),
);
const wss = new WebSocketServer({ server });
const timer = setTimeout(() => {
  console.error("Credential test timeout");
  process.exit(1);
}, 125000);
try {
  await keyring();
  registration = enrollBrowser();
  if (browser) copyFileSync("/etc/reach/browser.json", registry);
  // Simulate an unclean shutdown before the first client connects.
  const vaultOptions = { uid: vaultUid, gid: vaultUid, timeout: 2000 };
  const stale = spawnSync(
    "./node",
    ["-e", 'require("node:net").createServer().listen(process.argv[1], () => process.exit(0))', socket],
    vaultOptions,
  );
  assert.equal(stale.status, 0);
  assert.ok(existsSync(socket));
  const previous = statSync(socket);
  launch("./reach-vault", [registry], vaultUid);
  for (let i = 0; i < 50; i++) {
    const next = statSync(socket, { throwIfNoEntry: false });
    if (next && next.ctimeMs !== previous.ctimeMs) break;
    await sleep(20);
  }
  for (let i = 0; i < 50 && !existsSync(socket); i++) await sleep(20);
  assert.ok(existsSync(socket));
  assert.equal(statSync(socket + ".lock").mode & 0o777, 0o600);
  assert.equal(statSync(socket).mode & 0o777, 0o660);
  assert.equal(spawnSync("./reach-vault", [registry], vaultOptions).status, 1);
  if (browser) {
    await startBrowser();
    await integration();
  } else {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const connection = once(wss, "connection");
    launch("./engine", ["http://127.0.0.1:" + server.address().port], engineUid, {
      REACH_ENGINE_ID: engineId,
      REACH_VAULT_REGISTRY: registry,
      REACH_WORKSPACE_ROOTS: "docs:/workspace",
    });
    const [ws] = await connection;
    const ready = JSON.parse((await once(ws, "message"))[0]);
    assert.ok(ready.methods.includes("credential.prepare"));
    async function call(verb, payload = "") {
      const method = "credential." + verb,
        requestId = randomUUID();
      const params = signCommand(privateKey, method, scope, payload);
      ws.send(
        JSON.stringify({
          type: "request",
          protocol: "reach-rpc",
          version: "1.0",
          sessionId,
          requestId,
          method,
          params,
        }),
      );
      const reply = JSON.parse((await once(ws, "message"))[0]);
      assert.equal(reply.requestId, requestId);
      return reply;
    }
    const { epoch } = (await call("prepare")).result;
    assert.ok((await call("prepare", token())).error);
    const prepared = (await call("prepare", epoch)).result;
    assert.equal(prepared.recipient, keys.recipient);
    Object.assign(scope, { challenge: prepared.challenge, mode: "once", useUntil: Date.now() + 30000 });
    const sealed = await sealCredential(keys.recipient, binding(scope), "synthetic");
    assert.equal((await call("deposit", sealed)).result.state, "granted");
    assert.equal((await call("invoke")).result.state, "granted");
    // A workspace process knows the request selector but cannot use the Consumer channel.
    const impersonation = spawnSync(
      "./node",
      [
        "--input-type=module",
        "-e",
        `
    import {connect} from "node:net";
    const socket=connect(process.argv[1]);
    const claim=Buffer.from(JSON.stringify({type:"claim",consumerId:"synthetic",authorizationId:process.argv[2]}));
    const size=Buffer.alloc(4);
    size.writeUInt32BE(claim.length);
    socket.on("connect",()=>socket.end(Buffer.concat([size,claim])));
    socket.on("data",()=>process.exit(2));
    socket.on("error",err=>{if(err.code!=="ECONNRESET") process.exit(3)});
  `,
        socket,
        scope.authorizationId,
      ],
      { uid: engineUid, gid: vaultUid, timeout: 2000 },
    );
    assert.equal(impersonation.status, 0);
    const impostor = spawnSync("./reach-synthetic", [registry, "/private/keys"], {
      uid: engineUid,
      gid: vaultUid,
      timeout: 2000,
    });
    assert.equal(impostor.status, 1);
    assert.equal((await call("status")).result.state, "granted");
    adapter = launch("./reach-synthetic", [registry, "/private/keys"], uid, busEnv);
    let receipt;
    for (let i = 0; i < 60; i++) {
      await sleep(50);
      receipt = (await call("status")).result;
      if (receipt.state === "consumed") break;
    }
    assert.deepEqual(receipt, {
      authorizationId: scope.authorizationId,
      state: "consumed",
      outcome: "success",
      retention: "none",
    });
    assert.ok((await call("invoke")).error);
    console.log("Synthetic Consumer passed with isolated identities, receipt and replay refusal");
    await integration();
  }
} finally {
  if (chrome && chrome.exitCode === null) {
    chrome.kill();
    await Promise.race([once(chrome, "exit"), sleep(2000)]);
  }
  site?.close();
  clearTimeout(timer);
  for (const ws of wss.clients) ws.terminate();
  server.close();
  for (const child of children) child.kill();
}

async function integration() {
  const { createGateway } = await import("./dist/gateway.js");
  const { createInterface } = await import("node:readline");
  const controllerToken = token(),
    engineToken = token(),
    origin = "https://gateway.example.test";
  const logs = [];
  const gateway = createGateway({
    credentialSigningKey: privateKey,
    liveness: { intervalMs: 2000, pongMs: 3500, closeMs: 1200 },
    authentication: { controllerToken, engineToken, engineId },
    logger: (l) => logs.push(l),
    heartbeatIntervalSeconds: 1,
    console: {
      publicOrigin: origin,
      setupToken: "fixture-setup",
      dataDir: "/data",
      trustedProxies: [],
      retentionDays: 30,
    },
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const url = "http://127.0.0.1:" + gateway.address().port;
  let csrf = "",
    cookie = "";
  async function admin(path, body) {
    const res = await fetch(url + "/api/console/" + path, {
      method: body ? "POST" : "GET",
      headers: { origin, cookie, "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify(body),
    });
    if (res.headers.getSetCookie().length)
      cookie = res.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; ");
    const data = await res.json();
    assert.equal(res.status, 200, data.code);
    csrf = data.csrfToken ?? csrf;
    return data;
  }
  await admin("me");
  await admin("setup", { username: "owner", password: "a long fixture password", token: "fixture-setup" });
  const login = { consumerId: browser ? "browser" : consumerId, target, operation };
  await admin("vault/assignments", {
    ...login,
    revision: browser ? registration.revision : revision,
    engineId,
    principalId: "controller",
    approverId: 1,
    keyId: browser ? hash(Buffer.from(registration.recipient, "hex")) : scope.keyId,
  });
  const relay = await startRelay(gateway, url);
  const fault = relay.control;
  writeFileSync("/workspace/control.txt", "ready", {mode: 0o644});
  const engine = launch("./engine", [relay.url], engineUid, {
    REACH_ENGINE_ID: engineId,
    REACH_ENGINE_TOKEN: engineToken,
    REACH_VAULT_REGISTRY: registry,
    REACH_WORKSPACE_ROOTS: "docs:/workspace",
  });
  let id = 0;
  const headers = {
    authorization: "Bearer " + controllerToken,
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
  };
  const send = async (method, params) =>
    fetch(url + "/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        method,
        params,
        id: method.startsWith("notifications") ? undefined : ++id,
      }),
    });
  const init = await send("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "fixture", version: "1" },
  });
  assert.equal(init.status, 200);
  headers["mcp-session-id"] = init.headers.get("mcp-session-id");
  headers["mcp-protocol-version"] = "2025-06-18";
  assert.equal((await send("notifications/initialized")).status, 202);
  const http = async (name, args) =>
    (await (await send("tools/call", { name, arguments: { deviceId: engineId, ...args } })).json()).result
      .content[0].text;
  const stdio = spawn("./node", ["dist/mcp/stdio.js"], {
    stdio: ["pipe", "pipe", "inherit"],
    env: {
      REACH_MCP_DEVICES: JSON.stringify([{ id: engineId, engineId, gatewayUrl: url, controllerToken }]),
      REACH_MCP_TOOL_MODE: "static",
      REACH_MCP_READY_POLL_MS: "50",
      REACH_MCP_READY_TIMEOUT_MS: "5000",
    },
  });
  children.push(stdio);
  const requests = new Map();
  createInterface({ input: stdio.stdout }).on("line", (line) => {
    checkRedaction(line);
    const msg = JSON.parse(line);
    requests.get(msg.id)?.(msg.result);
    requests.delete(msg.id);
  });
  function rpc(method, params) {
    const seq = ++id;
    return new Promise((resolve) => {
      requests.set(seq, resolve);
      stdio.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: seq, method, params }) + "\n");
    });
  }
  async function local(name, args) {
    const result = await rpc("tools/call", { name, arguments: { deviceId: engineId, ...args } });
    return result.content[0].text;
  }
  async function exercise(tool, prefix, mode = "once", failSave = false, badPassword = false) {
    const call = async (action, args) => {
      const text = await tool(prefix + action, args);
      checkRedaction(text);
      return text;
    };
    let request;
    for (let i = 0; i < 60; i++) {
      request = JSON.parse(await call("request", login));
      if (request.authorizationId) break;
      await sleep(100);
    }
    const { authorizationId, approvalUrl } = request;
    assert.ok(authorizationId);
    const locator = approvalUrl.split("/").pop();
    const status = async () => JSON.parse(await call("status", { authorizationId }));
    assert.equal((await status()).handle, undefined);
    const review = await admin("vault/lookup", {
      locator,
      mode: ["deny", "cancel"].includes(mode) ? "once" : mode,
    });

    assert.equal(review.context, binding(review.scope));
    if (!process.argv.includes("--compat")) {
      const reviewed = gateway.events.replay(0).findLast(event => event.action === "vault.review");
      assert.equal(reviewed?.engineId, engineId);
    }
    if (mode === "cancel") {
      assert.equal(JSON.parse(await call("cancel", { authorizationId })).state, "cancelled");
      return;
    }
    if (mode === "deny") {
      await admin("vault/decision", { locator, revision: review.revision, action: "deny" });
      assert.equal((await status()).state, "denied");
      return;
    }
    const payload =
      mode === "reuse"
        ? undefined
        : await sealCredential(
            review.recipient,
            review.context,
            badPassword === "redirect"
              ? "redirect"
              : badPassword
                ? "invalid"
                : browser
                  ? secretMarker
                  : "synthetic",
          );
    const before = { ...fault };
    const decision = await admin("vault/decision", { locator, revision: review.revision, action: "approve", payload });
    assert.equal(fault.deposits - before.deposits, 1);
    if (fault.mode !== "normal") {
      assert.equal(fault.dropped - before.dropped, 1);
      assert.equal(fault.confirms - before.confirms, 1);
      const records = gateway.events.replay(0);
      const deposit = records.findLast(event => event.action === "vault.deposit");
      assert.equal(deposit.code, "VAULT_ACK_TIMEOUT");
      assert.ok(deposit.operationRef && deposit.hopRef);
      assert.ok(records.some(event => event.method === "credential.request" && event.operationRef === deposit.operationRef));
      assert.ok(records.some(event => event.action === "vault.confirm" && event.operationRef === deposit.operationRef && event.hopRef !== deposit.hopRef));
      assert.equal(fault.invokes, before.invokes);
      if (["one-way", "two-way"].includes(fault.mode)) {
        assert.equal(decision.state, "unknown");
        await until(() => fault.disconnected > before.disconnected && engineStatus().status === "none", 28000);
        assert.equal(fault.invokes, before.invokes);
        assert.equal(fault.deposits - before.deposits, 1);
        assert.equal(await call("status", {authorizationId}), "CREDENTIAL_NOT_FOUND");
        return;
      }
      if (fault.mode === "delay") await sleep(450);
    }
    assert.equal(decision.state, "granted");
    const { handle } = await status();
    assert.ok(handle);
    if (mode === "reuse" && badPassword === "revoked") {
      const dir = browser ? "/private/.config/reach" : "/private";
      assert.equal(spawnSync("./reach-credential-remove", [dir], { ...options, env: busEnv }).status, 0);
      assert.deepEqual(JSON.parse(readFileSync(dir + "/generations.json")), []);
    }
    if (failSave) {
      const lock = spawnSync(
        "/usr/bin/gdbus",
        [
          "call",
          "--session",
          "--dest",
          "org.freedesktop.secrets",
          "--object-path",
          "/org/freedesktop/secrets",
          "--method",
          "org.freedesktop.Secret.Service.Lock",
          "['/org/freedesktop/secrets/aliases/default']",
        ],
        { ...options, env: busEnv },
      );
      assert.equal(lock.status, 0);
    }
    const invoke = () => call("invoke", { authorizationId, handle });
    const attempts = await Promise.all([invoke(), invoke()]);
    assert.equal(attempts.filter((t) => t === "PERMISSION_DENIED").length, 1);
    let r;
    for (let i = 0; i < 160; i++) {
      r = await status();
      if (r.state === "consumed" || r.state === "cancelled") break;
      await sleep(50);
    }
    if (badPassword === "revoked") {
      assert.equal(r.state, "cancelled");
      assert.equal(await invoke(), "PERMISSION_DENIED");
      console.log("Local removal blocked an already approved reuse");
      return;
    }
    assert.equal(fault.invokes - before.invokes, 1);
    assert.equal(r.outcome, failSave || badPassword ? "failure" : "success");
    assert.equal(r.retention, failSave ? "failed" : mode === "save" ? "saved" : "none");
    assert.equal(await invoke(), "PERMISSION_DENIED");
    const activity = JSON.stringify([gateway.events.replay(0), logs]);
    checkRedaction(activity);
    for (const value of [payload, authorizationId, handle, target, locator].filter(Boolean))
      assert.ok(!activity.includes(value));
    console.log(
      prefix + mode + (browser ? " browser" : " synthetic") + " approval and concurrent invocation passed",
    );
    if (browser && !failSave && badPassword !== "redirect") await waitPage();
  }
  const engineStatus = () => gateway.registry.engines.get(engineId).api.status();
  async function until(check, timeout) {
    const deadline = Date.now() + timeout;
    while (!(await check())) {
      assert.ok(Date.now() < deadline, "fixture did not recover within deadline");
      await sleep(50);
    }
  }
  async function controlRead() {
    await until(async () => {
      const result = JSON.parse(await http("list_workspaces", {}));
      if (["connecting", "pending", "wanted"].includes(result.status)) return false;
      assert.ok(result.workspaces.includes("docs"));
      return true;
    }, 8000);
    assert.equal(JSON.parse(await http("fs_read", {workspace:"docs",path:"control.txt"})).content, "ready");
  }
  try {
    await controlRead();
    if (process.argv.includes("--compat")) {
      await sleep(17000);
      assert.ok(fault.probes > 0);
      await controlRead();
      await http("session_close", {});
      await controlRead();
      console.log("Mixed peers passed probes and reads across a fresh open");
    } else if (!browser) {
      for (const mode of ["delay","lost","one-way","two-way"]) {
        fault.mode = mode;
        const prior = engineStatus().sessionId;
        await exercise(http,"credential_");
        fault.mode = "normal";
        await controlRead();
        assert.equal(engineStatus().sessionId === prior, ["delay","lost"].includes(mode));
        console.log(mode, "deposit fault and control read passed");
      }
      const prior = fault.dropped;
      fault.mode = "missing-close";
      await http("session_close", {});
      assert.equal(fault.dropped, prior + 1);
      assert.equal(engineStatus().status, "none");
      assert.ok(logs.includes("SESSION_CLOSE_TIMEOUT"));
      fault.mode = "normal";
      await controlRead();
      console.log("Missing close and fresh session passed");
    }
    await exercise(http, "credential_", "cancel");
    await exercise(http, "credential_", "deny");
    await exercise(http, "credential_");
    await exercise(http, "credential_", "save");
    if (!browser) {
      adapter.kill();
      await once(adapter, "exit");
      adapter = launch("./reach-synthetic", [registry, "/private/keys"], uid, busEnv);
    }
    await http("session_close", {});
    await rpc("initialize");
    await local("pick_device", {});
    if (!browser && !process.argv.includes("--compat")) {
      fault.mode = "lost";
      await exercise(local, "credential.");
      fault.mode = "normal";
      console.log("stdio lost deposit reply confirmed without replay");
    }
    await exercise(local, "credential.", "cancel");
    await exercise(local, "credential.");
    await exercise(local, "credential.", "reuse");
    if (browser) await exercise(local, "credential.", "once", false, true);
    const before = posts;
    await exercise(local, "credential.", "reuse", false, "revoked");
    await exercise(local, "credential.", "save", true);
    assert.equal(posts, before);
    if (browser) {
      await exercise(local, "credential.", "once", false, "redirect");
      await sleep(300);
      assert.equal(unexpected, 0);
      assert.equal(posts, before + 1);
    }
    stdio.stdin.end();
    assert.equal((await once(stdio, "exit"))[0], 0);
    scan("/workspace");
    scan("/data");
    scan("/private/.config/reach");
  } finally {
    engine.kill();
    relay.close();
    gateway.close();
  }
}
function enrollBrowser() {
  const profile = "/private/.config/reach-chrome";
  const root = "/etc/reach/extension",
    binary = "/opt/reach/reach-browser";
  for (const path of ["/opt/reach", "/etc/reach"]) mkdirSync(path, { recursive: true });
  copyFileSync("./reach-browser", binary);
  chmodSync(binary, 0o755);
  assert.equal(spawnSync(binary, ["--package", root]).status, 0);
  const manifest = JSON.parse(readFileSync(root + "/manifest.json"));
  const id = hash(Buffer.from(manifest.key, "base64"))
    .slice(0, 32)
    .replace(/./g, (d) => "abcdefghijklmnop"[parseInt(d, 16)]);
  const host = "org.reach.private_login.json";
  const native = JSON.parse(readFileSync(root + "/" + host));
  assert.deepEqual(native.allowed_origins, ["chrome-extension://" + id + "/"]);
  for (const path of [
    "/private/.config",
    "/private/.config/reach",
    profile,
    profile + "/Default",
    profile + "/NativeMessagingHosts",
  ]) {
    mkdirSync(path, { mode: 0o700 });
    chownSync(path, uid, vaultUid);
  }
  function write(path, body) {
    writeFileSync(path, JSON.stringify(body), { mode: 0o600 });
    chownSync(path, uid, vaultUid);
  }
  const nativePath = profile + "/NativeMessagingHosts/" + host;
  write(nativePath, native);
  const prefs = profile + "/Default/Preferences";
  write(prefs, { credentials_enable_service: false, profile: { password_manager_enabled: false } });
  const keyPath = "/private/.config/reach/keys";
  const pub = JSON.parse(spawnSync(binary, ["--generate", keyPath], options).stdout);
  const config = JSON.parse(readFileSync(registry));
  const registration = {
    consumerId: "browser",
    uid,
    executable: binary,
    revision: hash(readFileSync(binary)),
    ...pub,
    operation,
    target,
  };
  config.consumers = [registration];
  writeFileSync("/etc/reach/browser.json", JSON.stringify(config));
  const check = (arg = "--check") => spawnSync(binary, [arg], { ...options, env: busEnv, timeout: 3000 }).status;
  assert.equal(check(), 0);
  assert.equal(check("chrome-extension://" + "a".repeat(32) + "/"), 1);
  assert.equal(check(native.allowed_origins[0]), 1);
  write(nativePath, { ...native, allowed_origins: ["*"] });
  assert.equal(check(), 1);
  write(nativePath, native);
  chmodSync(profile, 0o755);
  assert.equal(check(), 1);
  chmodSync(profile, 0o700);
  chmodSync(keyPath, 0o644);
  assert.equal(check(), 1);
  chmodSync(keyPath, 0o600);
  write(prefs, { credentials_enable_service: true, profile: { password_manager_enabled: true } });
  assert.equal(check(), 1);
  write(prefs, { credentials_enable_service: false, profile: { password_manager_enabled: false } });
  console.log("Browser packaging, extension identity, profile and key checks passed");
  return registration;
}

async function startBrowser() {
  const { createServer } = await import("node:https");
  const { X509Certificate } = await import("node:crypto");
  const cert = spawnSync(
    "/usr/bin/openssl",
    [
      "req",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-x509",
      "-days",
      "1",
      "-subj",
      "/CN=login.example.test",
      "-keyout",
      "/test/site.key",
      "-out",
      "/test/site.pem",
    ],
    { env: { OPENSSL_CONF: "/dev/null" } },
  );
  assert.equal(cert.status, 0);
  const pem = readFileSync("site.pem");
  const pin = createHash("sha256")
    .update(new X509Certificate(pem).publicKey.export({ format: "der", type: "spki" }))
    .digest("base64");
  const fixture = createServer({ cert: pem, key: readFileSync("site.key") }, (req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.setHeader("Cache-Control", "no-store");
    if (req.url === "/" && req.method === "GET") {
      visits++;
      res.end(
        '<form id="reach-login" method="post" action="/session" autocomplete="off"><input name="password" type="password" autocomplete="off"></form>',
      );
    } else if (req.url === "/session" && req.method === "POST") {
      let data = "";
      req.on("data", (chunk) => {
        data += chunk;
      });
      req.on("end", () => {
        posts++;
        if (data === "password=redirect") {
          res.writeHead(307, { location: "/unexpected" });
          res.end();
          return;
        }
        res.setHeader("Set-Cookie", "fixture=" + cookieMarker + "; Secure; HttpOnly");
        const marker =
          data === "password=" + secretMarker ? '<meta name="reach-login" content="authenticated">' : "";
        res.end(marker + pageMarker + '<script>setTimeout(()=>location.replace("/"),350)</script>');
      });
    } else {
      if (req.url === "/unexpected") unexpected++;
      res.statusCode = 404;
      res.end();
    }
  });
  fixture.listen(443, "127.0.0.1");
  await once(fixture, "listening");
  site = fixture;
  // Synthetic input only. Chrome runs as an unprivileged UID inside the offline disposable container.
  chrome = launch(
    "/opt/google/chrome/chrome",
    [
      "--log-level=3",
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-background-networking",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-dev-shm-usage",
      "--host-resolver-rules=MAP login.example.test 127.0.0.1",
      "--ignore-certificate-errors-spki-list=" + pin,
      "--user-data-dir=/private/.config/reach-chrome",
      "--load-extension=/etc/reach/extension",
      "--disable-extensions-except=/etc/reach/extension",
      target,
    ],
    uid,
    busEnv,
  );
  await waitPage();
}
async function waitPage() {
  for (let i = 0; i < 50 && visits <= posts; i++) await sleep(100);
  assert.ok(visits > posts, "missing controlled login page");
  await sleep(850);
}
