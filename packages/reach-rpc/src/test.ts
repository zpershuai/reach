import { processRunSchema, processStatusSchema } from "./process.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { GATEWAY_VERSION } from "./version.js";
import { GrantStore, GRANT_TTL_MS, normalizeWorkspacePath } from "./grants.js";
import {
  ContractError,
  INVALID_PARAMS,
  parseFsReadRequest,
  parseFsReadResult,
  parseRequestEnvelope,
  parseFsEditParams,
  parseFsGlobParams,
  parseFsGrepParams,
  parseFsListParams,
  parseFsStatParams,
  parseFsWriteParams,
  parseSessionMessage,
  serializeRequest,
  serializeResult,
  serializeSessionMessage,
  type SessionReady,
  PROTOCOL,
  VERSION,
} from "./index.js";

const validRequest = {
  type: "request",
  protocol: "reach-rpc",
  version: "1.0",
  sessionId: "session-1",
  requestId: "request-1",
  method: "fs.read",
  params: { workspace: "repo", path: "README.md" },
};

test("grant paths preserve filesystem identities across shared Engine path fixtures", () => {
  const cases = JSON.parse(readFileSync(new URL("../../../fixtures/workspace-paths.json", import.meta.url), "utf8")) as { input: string; normalized: string; script?: boolean }[];
  const grants = new GrantStore(Date.now);
  for (const entry of cases) {
    assert.equal(normalizeWorkspacePath(entry.input), entry.normalized);
    const grant = grants.issue("fixture", entry.normalized, ["fs.write"]);
    assert.equal(grants.matches(grant.grantId, "fs.write", "fixture", entry.input), true);
    for (const other of cases.filter(other => other.normalized !== entry.normalized)) {
      assert.equal(grants.matches(grant.grantId, "fs.write", "fixture", other.input), false);
    }
    if (entry.script) {
      const params = { workspace: "fixture", script: entry.input, launchId: "launch" };
      const grant = grants.issueProcess({ kind: "execute", sessionId: "s", ...params });
      assert.equal(grants.matchesProcess(grant.grantId, "s", "process.run", params), "execute");
      assert.equal(grants.matchesProcess(grant.grantId, "s", "process.run", { ...params, script: entry.input.trim() }), entry.input === entry.input.trim() ? "execute" : undefined);
    }
  }
  for (const path of ["", ".", "../safe/file.txt", "safe/../file.txt", "/safe/file.txt", "safe/\0file.txt"]) {
    assert.ok(!normalizeWorkspacePath(path));
    assert.throws(() => grants.issue("fixture", path, ["fs.write"]));
  }
});

test("defaults line parameters and serializes camelCase", () => {
  const request = parseFsReadRequest(validRequest);
  assert.equal(request.params.startLine, 1);
  assert.equal(request.params.maxLines, 200);
  assert.deepEqual(JSON.parse(serializeRequest(request)), {
    ...validRequest,
    params: { workspace: "repo", path: "README.md", startLine: 1, maxLines: 200 },
  });
});

test("shared absolute deadline survives typed and generic parsing", () => {
  const fixture = JSON.parse(readFileSync(new URL("../../../fixtures/fs.read.deadline.request.json", import.meta.url), "utf8"));
  assert.equal(parseRequestEnvelope(fixture).deadlineAt, fixture.deadlineAt);
  assert.equal(JSON.parse(serializeRequest(parseFsReadRequest(fixture))).deadlineAt, fixture.deadlineAt);
  for (const deadlineAt of [null, "not-a-time", 123]) {
    assert.throws(() => parseRequestEnvelope({ ...fixture, deadlineAt }), ContractError);
    assert.throws(() => parseFsReadRequest({ ...fixture, deadlineAt }), ContractError);
  }
});

test("strips unknown fields", () => {
  const request = parseFsReadRequest({
    ...validRequest,
    future: true,
    params: { ...validRequest.params, future: true },
  });
  assert.equal(serializeRequest(request).includes("future"), false);
});

test("maps invalid data to INVALID_PARAMS", () => {
  assert.throws(
    () => parseFsReadRequest({ ...validRequest, protocol: "jsonrpc" }),
    (error: unknown) => error instanceof ContractError && error.code === INVALID_PARAMS,
  );
  assert.throws(
    () => parseFsReadRequest({ ...validRequest, params: { ...validRequest.params, startLine: 0 } }),
    (error: unknown) => error instanceof ContractError && error.code === INVALID_PARAMS,
  );
});

test("validates read result metadata", () => {
  const result = parseFsReadResult({
    content: "hello",
    startLine: 1,
    endLine: 1,
    totalLines: 1,
    truncated: false,
    revision: "a".repeat(64),
  });
  assert.deepEqual(JSON.parse(serializeResult(result)), result);
});

test("round-trips the shared fixture with normalized defaults", () => {
  const fixture = JSON.parse(
    readFileSync(new URL("../../../fixtures/fs.read.request.json", import.meta.url), "utf8"),
  );
  const normalized = JSON.parse(serializeRequest(parseFsReadRequest(fixture)));
  assert.equal(normalized.params.startLine, 1);
  assert.equal(normalized.params.maxLines, 200);
  assert.equal("futureEnvelope" in normalized, false);
  assert.equal("futureParameter" in normalized.params, false);
  assert.equal("futurePermission" in normalized.permission, false);
});

test("defaults and strips unknown Round 4 filesystem parameters", () => {
  assert.deepEqual(parseFsEditParams({ workspace: "repo", path: "a", oldString: "x", newString: "y", future: true }), {
    workspace: "repo", path: "a", oldString: "x", newString: "y", replaceAll: false,
  });
  assert.deepEqual(parseFsListParams({ workspace: "repo" }), {
    workspace: "repo", path: ".", maxEntries: 200,
  });
  assert.deepEqual(parseFsGlobParams({ workspace: "repo", pattern: "**/*.ts" }), {
    workspace: "repo", pattern: "**/*.ts", path: ".", maxResults: 200, respectGitignore: true,
  });
  assert.deepEqual(parseFsGrepParams({ workspace: "repo", pattern: "needle" }), {
    workspace: "repo", pattern: "needle", path: ".", include: [], maxMatches: 100,
  });
  assert.deepEqual(parseFsStatParams({ workspace: "repo", path: "a", future: true }), {
    workspace: "repo", path: "a",
  });
  assert.deepEqual(parseFsWriteParams({ workspace: "repo", path: "a", content: "x", mode: "create" }), {
    workspace: "repo", path: "a", content: "x", mode: "create",
  });
});

test("rejects invalid Round 4 filesystem parameters", () => {
  for (const input of [
    () => parseFsWriteParams({ workspace: "repo", path: "a", content: "x", mode: "append" }),
    () => parseFsEditParams({ workspace: "repo", path: "a", oldString: "x", newString: "y", replaceAll: "yes" }),
    () => parseFsListParams({ workspace: "repo", maxEntries: 0 }),
    () => parseFsGlobParams({ workspace: "repo", pattern: "x", respectGitignore: "yes" }),
    () => parseFsGrepParams({ workspace: "repo", pattern: "x", maxMatches: 10_001 }),
  ]) {
    assert.throws(input, (error: unknown) => error instanceof ContractError && error.code === INVALID_PARAMS);
  }
});

test("parses the shared session control fixtures", () => {
  const ready = parseSessionMessage(JSON.parse(
    readFileSync(new URL("../../../fixtures/session.ready.json", import.meta.url), "utf8"),
  ));
  assert.equal(ready.type, "session.ready");
  assert.equal("engineId" in ready && ready.engineId, "reach-engine");
  assert.ok(Array.isArray("methods" in ready && ready.methods) && ready.methods.includes("fs.read"));
  // Unknown fields are stripped, matching the data-plane contract.
  assert.equal("futureField" in ready, false);

  const renew = parseSessionMessage(JSON.parse(
    readFileSync(new URL("../../../fixtures/session.renew.json", import.meta.url), "utf8"),
  ));
  assert.equal(renew.type, "session.renew");
  assert.equal("leaseExpiresAt" in renew && renew.leaseExpiresAt, "2026-09-03T12:00:00Z");

  const close = parseSessionMessage(JSON.parse(
    readFileSync(new URL("../../../fixtures/session.close.json", import.meta.url), "utf8"),
  ));
  assert.equal(close.type, "session.close");
  assert.equal("reason" in close && close.reason, "agent_requested");

  const closed = parseSessionMessage(JSON.parse(
    readFileSync(new URL("../../../fixtures/session.closed.json", import.meta.url), "utf8"),
  ));
  assert.equal(closed.type, "session.closed");
  assert.equal("reason" in closed && closed.reason, "lease_expired");
});

test("rejects malformed session control messages", () => {
  const throws = (input: unknown) => assert.throws(
    () => parseSessionMessage(input),
    (error: unknown) => error instanceof ContractError && error.code === INVALID_PARAMS,
  );
  throws({ type: "session.renew", sessionId: "s", leaseExpiresAt: "yesterday" });
  throws({ type: "session.renew", sessionId: "s" });
  throws({ type: "session.close", sessionId: "s", reason: "" });
  throws({ type: "session.closed", sessionId: "s", reason: "" });
  throws({ type: "session.frobnicate", sessionId: "s" });
  throws({ type: "request", protocol: "reach-rpc", version: "1.0", sessionId: "s", requestId: "r", method: "fs.read", params: {} });
});

test("Gateway CLI reports its package version before validating startup configuration", () => {
  const output = execFileSync(process.execPath, [fileURLToPath(new URL("./gateway-main.js", import.meta.url)), "--version"], {
    env: { ...process.env, GATEWAY_PORT: "invalid" }, encoding: "utf8", timeout: 5000,
  });
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  assert.equal(output.trim(), manifest.version);
  assert.equal(GATEWAY_VERSION, manifest.version);
});

test("session control messages round-trip with a discriminated type", () => {
  const ready: SessionReady = {
    type: "session.ready",
    protocol: PROTOCOL,
    version: VERSION,
    sessionId: "s",
    engineId: "engine",
    engineVersion: "2.3.4",
    workspaces: ["default"],
    methods: ["fs.read"],
  };
  const text = serializeSessionMessage(ready);
  assert.ok(text.includes('"type":"session.ready"'));
  assert.ok(text.includes('"sessionId":"s"'));
  const parsed = parseSessionMessage(JSON.parse(text));
  assert.equal(parsed.type, "session.ready");
  assert.equal("engineVersion" in parsed && parsed.engineVersion, "2.3.4");
});

test("write grants stay bounded and expired slots can be used again", () => {
  let now = 0;
  const grants = new GrantStore(() => now);
  for (let i = 0; i < 4096; i++) grants.issue("fixture", "notes", ["fs.write"]);
  assert.throws(() => grants.issue("fixture", "notes", ["fs.write"]), /write grant limit/);
  now += GRANT_TTL_MS;
  assert.ok(grants.issue("fixture", "notes", ["fs.write"]).grantId);
});

test("grant issuance and expiry use the same injected clock", () => {
  let now = 1_000;
  const grants = new GrantStore(() => now);
  const grant = grants.issue("fixture", "notes", ["fs.write"]);
  assert.equal(Date.parse(grant.expiresAt), now + GRANT_TTL_MS);
  assert.equal(grants.matches(grant.grantId, "fs.write", "fixture", "notes/a.txt"), true);
  assert.equal(grants.matches(grant.grantId, "fs.edit", "fixture", "notes/a.txt"), false);
  now += GRANT_TTL_MS;
  assert.equal(grants.matches(grant.grantId, "fs.write", "fixture", "notes/a.txt"), false);
});

test("grant storage normalizes paths and owns its method list", () => {
  const grants = new GrantStore(() => 1_000);
  const methods: Array<"fs.write" | "fs.edit"> = ["fs.write"];
  const grant = grants.issue("fixture", "./notes//", methods);
  methods.push("fs.edit");
  assert.equal(grants.matches(grant.grantId, "fs.write", "fixture", "notes/a.txt"), true);
  assert.equal(grants.matches(grant.grantId, "fs.edit", "fixture", "notes/a.txt"), false);
  assert.throws(() => grants.issue("fixture", "../outside", ["fs.write"]), /invalid grant path/);
});

test("process grants bind exact entries, identities, sessions and per-Engine stores", () => {
  let now = 1000;
  const store = new GrantStore(() => now);
  const params = { workspace: "repo", script: "scripts/job.cjs", launchId: "launch-1" };
  const grant = store.issueProcess({ kind: "execute", sessionId: "session-1", ...params });
  assert.equal(store.matchesProcess(grant.grantId, "session-1", "process.run", params), "execute");
  for (const wrong of [{ ...params, launchId: "other" }, { ...params, script: "scripts/job.cjs/child" }, { ...params, workspace: "other" }]) assert.equal(store.matchesProcess(grant.grantId, "session-1", "process.run", wrong), undefined);
  assert.equal(store.matchesProcess(grant.grantId, "session-2", "process.run", params), undefined);
  assert.equal(new GrantStore(() => now).matchesProcess(grant.grantId, "session-1", "process.run", params), undefined);
  assert.equal(store.matchesProcess("fabricated", "session-1", "process.run", params), undefined);
  assert.equal(store.matches(grant.grantId, "fs.write", "repo", "scripts/job.cjs"), false);
  const file = store.issue("repo", "scripts", ["fs.write"]);
  assert.equal(store.matchesProcess(file.grantId, "session-1", "process.run", params), undefined);
  const control = store.issueProcess({ kind: "control", sessionId: "session-1", processId: "task-1" });
  assert.equal(store.matchesProcess(control.grantId, "session-1", "process.stop", { processId: "task-1" }), "control");
  assert.equal(store.matchesProcess(control.grantId, "session-1", "process.stop", { processId: "task-2" }), undefined);
  now += GRANT_TTL_MS;
  assert.equal(store.matchesProcess(grant.grantId, "session-1", "process.run", params), undefined);
});

test("process schema requires launch identity and rejects runtime overrides", () => {
  const params = { workspace: "repo", script: "main.mjs", launchId: "launch" };
  assert.equal(processRunSchema.parse(params).timeoutMs, 60000);
  for (const wrong of [{ ...params, executable: "sh" }, { ...params, env: {} }, { ...params, script: "../escape.js" }, { ...params, launchId: "" }, { ...params, args: ["\0"] }]) assert.equal(processRunSchema.safeParse(wrong).success, false);
  assert.equal(processStatusSchema.safeParse({ processId: "a", launchId: "b" }).success, false);
});


test("ready generations are additive and round-trip", () => {
  const fixture = JSON.parse(readFileSync(new URL("../../../fixtures/session.ready.json", import.meta.url), "utf8"));
  const ready = parseSessionMessage(fixture) as SessionReady;
  assert.deepEqual(ready.workspaceGenerations, { default: "generation-default", fixture: "generation-fixture" });
  assert.deepEqual(parseSessionMessage(JSON.parse(serializeSessionMessage(ready))), ready);
  delete fixture.workspaceGenerations;
  assert.equal((parseSessionMessage(fixture) as SessionReady).workspaceGenerations, undefined);
  for (const generations of [{ "": "value" }, { default: "" }]) {
    assert.throws(() => parseSessionMessage({ ...fixture, workspaceGenerations: generations }));
  }
});


test("workspace revocation preserves unrelated grants and process control scopes", () => {
  const grants = new GrantStore(() => 1000);
  const mutation = grants.issue("docs", "file", ["fs.write"]);
  const stable = grants.issue("default", "file", ["fs.write"]);
  const params = { workspace: "docs", script: "main.cjs", launchId: "launch" };
  const execute = grants.issueProcess({ kind: "execute", sessionId: "s", ...params });
  const other = grants.issueProcess({ kind: "execute", sessionId: "s", ...params, workspace: "default" });
  const control = grants.issueProcess({ kind: "control", sessionId: "s", processId: "task" });
  grants.revokeWorkspace("docs", { processOnly: true });
  assert.equal(grants.matchesProcess(execute.grantId, "s", "process.run", params), undefined);
  assert.equal(grants.matches(mutation.grantId, "fs.write", "docs", "file"), true);
  grants.revokeWorkspace("docs");
  assert.equal(grants.matches(mutation.grantId, "fs.write", "docs", "file"), false);
  assert.equal(grants.matches(stable.grantId, "fs.write", "default", "file"), true);
  assert.equal(grants.matchesProcess(other.grantId, "s", "process.run", { ...params, workspace: "default" }), "execute");
  assert.equal(grants.matchesProcess(control.grantId, "s", "process.stop", { processId: "task" }), "control");
});
