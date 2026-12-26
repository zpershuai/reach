// Build reach-rpc and the Engine first. An optional second checkout supplies
// the previous binaries for mixed-version checks. All traffic stays on loopback.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import * as ws from "ws";
import { startRelay } from "../../scripts/test-credential-relay.mjs";

const current = fileURLToPath(new URL("../../", import.meta.url));
const dist = (root) => join(root, "packages/reach-rpc/dist");
const deviceId = "local-engine";
const sentinel = "private-write-test-marker";

async function exercise(transport, mode, gw = current, engine = current, client = current) {
  const { createGateway } = await import(pathToFileURL(join(dist(gw), "gateway.js")));
  const logs = [];
  const gateway = createGateway({
    heartbeatIntervalSeconds: 1,
    logger: (line) => logs.push(line),
    sessionRpcTimeoutMs: mode === "unsent" ? 0 : 900,
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const url = "http://127.0.0.1:" + gateway.address().port;
  const relay = await startRelay(gateway, url, ws);
  relay.control.mode = mode;
  const root = mkdtempSync(join(tmpdir(), "reach-diagnostic-"));
  const daemon = spawn(join(engine, "target/debug/engine"), [relay.url], {
    cwd: root,
    env: { REACH_WORKSPACE_ROOTS: "docs:" + root, REACH_ENGINE_ID: deviceId },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const errors = [];
  daemon.stderr.on("data", (chunk) => errors.push(chunk.toString()));
  const headers = { accept: "application/json, text/event-stream", "content-type": "application/json" };
  let stdio,
    lines,
    seq = 0;
  async function call(method, params) {
    const request = { jsonrpc: "2.0", id: method.startsWith("notifications") ? undefined : ++seq, method, params };
    if (stdio) {
      stdio.stdin.write(JSON.stringify(request) + "\n");
      if (!request.id) return;
      while (true) {
        const timeout = setTimeout(() => stdio.kill(), 10_000);
        const { value, done } = await lines.next().finally(() => clearTimeout(timeout));
        assert.ok(!done);
        const reply = JSON.parse(value);
        if (reply.id === seq) return reply.result;
      }
    }
    const response = await fetch(url + "/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(5000),
    });
    if (method === "initialize") headers["mcp-session-id"] = response.headers.get("mcp-session-id");
    if (!request.id) return;
    assert.equal(response.status, 200);
    return (await response.json()).result;
  }
  const tool = (name, args = {}) => call("tools/call", { name, arguments: { deviceId, ...args } });
  try {
    if (transport === "stdio") {
      stdio = spawn(process.execPath, [join(dist(client), "mcp/stdio.js")], {
        cwd: root,
        env: {
          REACH_MCP_DEVICES: JSON.stringify([{ id: deviceId, gatewayUrl: url }]),
          REACH_MCP_TOOL_MODE: "static",
          REACH_MCP_READY_POLL_MS: "25",
          REACH_MCP_READY_TIMEOUT_MS: "5000",
        },
      });
      stdio.stderr.on("data", (chunk) => errors.push(chunk.toString()));
      lines = createInterface({ input: stdio.stdout })[Symbol.asyncIterator]();
    }
    await call("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "fixture", version: "1" },
    });
    await call("notifications/initialized");
    const end = Date.now() + 6000;
    while (true) {
      const selected = await tool("pick_device");
      assert.ok(!selected.isError, JSON.stringify(selected));
      if (JSON.parse(selected.content[0].text).status === "ready") break;
      assert.ok(Date.now() < end, "session readiness deadline");
      await sleep(40);
    }
    const reply = await tool(stdio ? "fs.write" : "fs_write", {
      workspace: "docs",
      path: "note",
      mode: "create",
      content: sentinel,
    });
    assert.equal(relay.control.writes, mode === "unsent" ? 0 : 1);
    const written = ["normal", "lost-write"].includes(mode);
    assert.equal(existsSync(join(root, "note")), written);
    if (written) assert.equal(readFileSync(join(root, "note"), "utf8"), sentinel);
    assert.equal(!!reply.isError, mode !== "normal");
    if (mode !== "normal" && client === current) {
      const d = reply._meta["reach/diagnostic"];
      assert.equal(d.execution, mode === "unsent" ? "not_sent" : "unknown");
      if (mode !== "unsent") assert.equal(d.nextAction, "reread");
      if (gw === current) {
        assert.equal(d.stage, { "engine-expiry": "engine", "lost-write": "reply", unsent: "dispatch" }[mode]);
        const trace = logs
          .filter((l) => l.startsWith("{"))
          .map((l) => JSON.parse(l))
          .filter((e) => e.diagnosticId === d.diagnosticId);
        assert.equal(trace.filter((e) => e.event === "terminal").length, 1);
        const send = trace.find((e) => e.event === "dispatch");
        assert.equal(!!send, mode !== "unsent");
        if (send && engine === current) {
          const evidence = errors
            .join("")
            .split("\n")
            .filter((l) => l.includes(send.hopRef));
          assert.ok(evidence.some((l) => l.includes(mode === "lost-write" ? '"succeeded"' : '"deadline_exceeded"')));
        }
      }
    }
    assert.ok(!JSON.stringify([logs, errors, reply]).includes(sentinel));
    console.log(
      transport,
      mode,
      [gw, engine, client].map((p) => (p === current ? "current" : "previous")).join("/"),
      "passed",
    );
  } finally {
    stdio?.kill();
    daemon.kill();
    relay.close();
    gateway.close();
    rmSync(root, { recursive: true, force: true });
  }
}

for (const transport of ["http", "stdio"])
  for (const mode of ["unsent", "engine-expiry", "lost-write"]) await exercise(transport, mode);
if (process.argv[2]) {
  const old = resolve(process.argv[2]);
  for (const [gw, engine, client] of [
    [old, current, current],
    [current, old, current],
    [current, current, old],
  ]) {
    await exercise("stdio", "normal", gw, engine, client);
    await exercise("stdio", "engine-expiry", gw, engine, client);
  }
}
