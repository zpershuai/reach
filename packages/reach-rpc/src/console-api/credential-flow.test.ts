import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { CredentialCoordinator, type CredentialRoute } from "../credential-coordinator.js";
import { binding } from "../credential-signing.js";
import { CredentialFailure, credentialCommand, type Scope } from "../credential-contract.js";
import type { CredentialPolicy } from "./credential-policy.js";
import { navigation } from "../mcp/elicitation.js";
import { currentAttempt } from "../mcp/rpc-diagnostics.js";
import { VaultAudit } from "./vault-audit.js";
import { GatewayEvents } from "./events.js";
import { ActivityLog } from "./activity.js";
import { AuditWriter } from "./audit.js";
import { ConsoleStore } from "./store.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import type { ServerResponse } from "node:http";

const request = { consumerId: "synthetic", operation: "login", target: "https://login.example.test/" };
export function scenario(events?: GatewayEvents, desktopTestEngine?: string, registration = request, elicit = false, origin = "https://gateway.example.test") {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const recipient = "11".repeat(32);
  const record = {
    ...registration,
    id: 1,
    principalId: elicit ? "oauth:example-client" : "controller",
    engineId: "engine-a",
    revision: "ab".repeat(32),
    keyId: createHash("sha256").update(Buffer.from(recipient, "hex")).digest("hex"),
    approverId: 1,
  };
  let active = true,
    assigned = true,
    now = Date.now();
  const policy = {
    find: () => (assigned ? record : undefined),
    list: () => [record],
  } as unknown as CredentialPolicy;
  const vault = new CredentialCoordinator(policy, privateKey, origin, () => now, events, desktopTestEngine);
  const forwarded: string[] = [];
  const route: CredentialRoute = {
    grant: elicit ? { family: "fixture", subject: 1, active: () => true } : undefined,
    principalId: record.principalId,
    engineId: record.engineId,
    policyRevision: 1,
    lease: now + 300000,
    sessionId: "session-a",
    current: () => active,
    caller: { type: "controller", verified: false, label: "fixture" },
    async forward(method, params) {
      const { scope, payload, signature } = credentialCommand(method).parse(params);
      const digest = createHash("sha256").update(payload).digest("hex");
      assert.ok(
        verify(
          null,
          Buffer.from(JSON.stringify([method, binding(scope as Scope), digest])),
          publicKey,
          Buffer.from(signature, "hex"),
        ),
      );
      forwarded.push(method);
      const { authorizationId } = scope;
      if (method === "credential.prepare" && !payload) return { authorizationId, epoch: "33".repeat(32) };
      if (method === "credential.prepare")
        return { authorizationId, recipient, challenge: "22".repeat(32), canSave: false, record: "" };
      return {
        authorizationId,
        state: method === "credential.revoke" ? "cancelled" : "granted",
        outcome: "none",
        retention: "none",
      };
    },
  };
  return {
    route,
    vault,
    forwarded,
    advance: (ms: number) => {
      now += ms;
    },
    expire: () => {
      now += 300001;
    },
    rotate: () => {
      active = false;
    },
    remove: () => {
      assigned = false;
    },
  };
}

const desktop = { consumerId: "desktop", operation: "unlock", target: "desktop-lab" };

function readyReview(vault: CredentialCoordinator, locator: string | undefined, audit?: VaultAudit) {
  assert.ok(locator);
  const review = vault.review({ locator }, 1, audit);
  assert.ok(review?.scope);
  return review;
}

test("ordinary desktop waits renew without polling and never move the approval deadline", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { route, vault, advance } = scenario(undefined, undefined, desktop, true);
  t.after(() => vault.close());
  const start = route.lease - 300000;
  const deadline = start + 1800000;
  let elapsed = 0;
  const renewals: number[] = [];
  route.caller.mcpSessionId = "original";
  route.renewLease = limit => {
    assert.equal(limit, deadline);
    renewals.push(elapsed);
    return Math.min(start + elapsed + 300000, limit);
  };
  const receipt = await vault.call(route, "request", desktop);
  assert.equal(receipt.expiresAt, deadline);
  assert.equal(receipt.approvalsUrl, "https://gateway.example.test/console/approvals");
  assert.ok(vault.pendingDesktop(route.principalId, "original"));
  assert.equal(vault.pendingDesktop(route.principalId, "other"), false);
  for (let i = 0; i < 7; i++) {
    elapsed += 240000;
    advance(240000);
    t.mock.timers.tick(1000);
    assert.ok(route.lease > start + elapsed);
  }
  assert.equal(renewals.length, 8);
  assert.equal(route.lease, deadline);
  const [{ locator }] = vault.inbox(1);
  const { scope, revision } = readyReview(vault, locator);
  assert.equal(scope.useUntil, deadline);
  advance(119000);
  const decision = await vault.decide({ locator, revision, action: "approve", payload: "11".repeat(49) }, 1);
  assert.equal(decision?.state, "granted");
  advance(1000);
  assert.deepEqual(vault.inbox(1), []);
  const status = await vault.call(route, "status", { authorizationId: receipt.authorizationId });
  assert.equal(status.state, "expired");
  assert.equal(status.handle, undefined);
  assert.equal(renewals.length, 8);
});

test("desktop renewal stops on revoked authority, cancellation and renewal failure", async () => {
  for (const stop of ["remove", "rotate", "cancel", "fail"]) {
    const { route, vault, advance, remove, rotate } = scenario(undefined, undefined, desktop);
    try {
      let count = 0;
      route.renewLease = () => ++count === 1 ? route.lease : NaN;
      const { authorizationId } = await vault.call(route, "request", desktop);
      if (stop === "remove") remove();
      if (stop === "rotate") rotate();
      if (stop === "cancel") await vault.call(route, "cancel", { authorizationId });
      advance(250000);
      assert.deepEqual(vault.inbox(1), []);
      assert.equal(vault.pendingDesktop(route.principalId), false);
      assert.equal(count, stop === "fail" ? 2 : 1);
    } finally { vault.close(); }
  }
});

test("desktop approval and one late invocation share the original deadline across renewals", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { route, vault, forwarded, advance } = scenario(undefined, undefined, desktop);
  try {
    const deadline = route.lease + 1500000;
    let renewals = 0;
    route.renewLease = limit => ++renewals === 1 ? route.lease : limit;
    const { approvalDelivery, authorizationId, expiresAt } = await vault.call(route, "request", desktop);
    assert.equal(approvalDelivery, "console");
    assert.equal(expiresAt, deadline);
    const [{ locator }] = vault.inbox(1);
    assert.deepEqual(vault.inbox(2), []);
    assert.equal(vault.review({ locator, mode: "save" }, 1), undefined);
    const { scope, revision } = readyReview(vault, locator);
    assert.equal(scope.useUntil, expiresAt);
    assert.equal(vault.pendingDesktop("other"), false);
    advance(190000);
    const approve = { locator, revision, action: "approve", payload: "11".repeat(49) };
    assert.equal((await vault.decide(approve, 1))?.state, "granted");
    advance(50000);
    t.mock.timers.tick(1000);
    assert.equal(route.lease, deadline);
    advance(1500000);
    assert.ok(vault.pendingDesktop(route.principalId));
    const status = await vault.call(route, "status", { authorizationId });
    assert.equal(status.expiresAt, deadline);
    const { handle } = status;
    assert.ok(handle);
    await vault.call(route, "invoke", { authorizationId, handle });
    await vault.call(route, "invoke", { authorizationId, handle });
    assert.equal(forwarded.filter((m) => m === "credential.invoke").length, 1);
    assert.equal(renewals, 2);
    advance(60000);
    assert.equal(vault.pendingDesktop(route.principalId), false);
    assert.equal((await vault.call(route, "status", { authorizationId })).handle, undefined);
  } finally {
    vault.close();
  }
});

test("desktop without renewal respects a shorter lease and leaves other apps unchanged", async () => {
  for (const [engine, app, limit] of [
    [undefined, desktop, 300000], ["engine-b", desktop, 300000], ["engine-a", request, 55000],
    ["engine-a", desktop, 300000],
  ] as const) {
    const { route, vault } = scenario(undefined, engine, app);
    try {
      const start = route.lease - 300000;
      const { approvalUrl } = await vault.call(route, "request", app);
      const locator = app === desktop ? vault.inbox(1)[0].locator : String(approvalUrl).split("/").pop();
      assert.equal(readyReview(vault, locator).scope.useUntil, start + limit);
    } finally {
      vault.close();
    }
  }
});

test("credential coordinator rechecks ownership and never adopts another session", async () => {
  const { route, vault, forwarded, remove } = scenario();
  try {
    const { authorizationId } = await vault.call(route, "request", request);
    assert.ok(authorizationId);
    for (const override of [
      { sessionId: "another" },
      { principalId: "other" },
      { engineId: "engine-b" },
      { policyRevision: 2 },
    ]) {
      assert.equal(
        (await vault.call({ ...route, ...override }, "cancel", { authorizationId })).error,
        "CREDENTIAL_NOT_FOUND",
      );
    }
    const queued = Promise.resolve().then(() =>
      vault.call(route, "invoke", { authorizationId, handle: "cc".repeat(32) }),
    );
    remove();
    assert.equal((await queued).error, "CREDENTIAL_NOT_FOUND");
    assert.deepEqual(forwarded, ["credential.prepare", "credential.prepare", "credential.revoke"]);
  } finally {
    vault.close();
  }
});

test("credential coordinator bounds outstanding work and invalidates rotated identities", async () => {
  const { route, vault, forwarded, rotate } = scenario();
  try {
    for (let n = 0; n < 8; n++) assert.ok((await vault.call(route, "request", request)).authorizationId);
    assert.equal((await vault.call(route, "request", request)).error, "CREDENTIAL_LIMIT");
    rotate();
    assert.equal((await vault.call(route, "request", request)).error, "PERMISSION_DENIED");
    assert.equal(forwarded.length, 16);
  } finally {
    vault.close();
  }
});

test("credential diagnostics reject extra receipt fields and redact all sinks", async () => {
  const directory = mkdtempSync(join(tmpdir(), "reach-redaction-"));
  const logs: string[] = [];
  const events = new GatewayEvents(Date.now, (line) => logs.push(line));
  const { vault, route } = scenario(events);
  const store = new ConsoleStore(directory);
  const writer = new AuditWriter(store, events);
  const log = new ActivityLog(store, () => 30);
  try {
    const sentinel = "never-log-cookie";
    const other = scenario(events, undefined, desktop, true);
    let locator = "";
    try {
      const reply = await navigation.run(async url => {
        locator = url.split("/").pop()!;
        throw new Error(sentinel);
      }, () => other.vault.call(other.route, "request", desktop));
      assert.ok(locator);
      assert.equal(reply.error, "CREDENTIAL_UNAVAILABLE");
    } finally { other.vault.close(); }
    const { authorizationId, approvalUrl } = await vault.call(route, "request", request);
    const original = route.forward;
    route.forward = async (m, p) => ({ ...((await original(m, p)) as object), extra: sentinel });
    const result = await vault.call(route, "cancel", { authorizationId });
    assert.equal(result.state, "unknown");
    route.forward = async () => {
      throw new Error(sentinel);
    };
    const failure = await vault.call(route, "request", request);
    assert.deepEqual(failure, { error: "CREDENTIAL_UNAVAILABLE" });
    assert.ok(!JSON.stringify([failure, result]).includes(sentinel));
    writer.flush();
    const rows = store.db.prepare("SELECT * FROM activity").all();
    assert.ok(rows.length >= 3);
    for (const format of ["jsonl", "csv"] as const) {
      const sink = Object.assign(
        new Writable({
          write(chunk, _encoding, next) {
            logs.push(chunk.toString());
            next();
          },
        }),
        { writeHead() {} },
      );
      await log.export(sink as unknown as ServerResponse, format, {}, events, "admin");
    }
    const all = JSON.stringify([logs, rows, events.replay(0)]);
    assert.match(all, /credential.cancel/);
    for (const value of [authorizationId, approvalUrl, request.target, sentinel, locator])
      assert.ok(!all.includes(String(value)));
  } finally {
    vault.close();
    writer.close();
    log.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("approval is private, revision-bound and terminal after deny, cancellation or expiry", async () => {
  for (const action of ["deny", "cancel", "expire"]) {
    const { route, vault, expire, forwarded } = scenario();
    try {
      const { authorizationId, approvalUrl } = await vault.call(route, "request", request);
      const locator = String(approvalUrl).split("/").pop();
      assert.equal(vault.review({ locator }, 2), undefined);
      const old = readyReview(vault, locator);
      const current = readyReview(vault, locator);
      const input = { locator, revision: current.revision, action: "deny" };
      assert.equal(await vault.decide({ ...input, revision: old.revision }, 1), undefined);
      assert.equal(await vault.decide(input, 2), undefined);
      await assert.rejects(vault.decide({ ...input, scope: current.scope }, 1));
      if (action === "expire") expire();
      if (action === "cancel") await vault.call(route, "cancel", { authorizationId });
      if (action === "deny") assert.deepEqual(await vault.decide(input, 1), { state: "denied" });
      assert.equal(await vault.decide(input, 1), undefined);
      assert.equal(vault.review({ locator }, 1), undefined);
      assert.ok(!forwarded.includes("credential.deposit"));
    } finally {
      vault.close();
    }
  }
});

test("no early handle or repeated approval on a dropped acknowledgment", async () => {
  const { route, vault, expire } = scenario();
  try {
    const { authorizationId, approvalUrl } = await vault.call(route, "request", request);
    const locator = String(approvalUrl).split("/").pop();
    const { revision } = readyReview(vault, locator);
    const input = { locator, revision, action: "approve", payload: "aa".repeat(49) };
    let reject!: (error: Error) => void;
    const pending = new Promise<unknown>((_, fail) => {
      reject = fail;
    });
    route.forward = async () => pending;
    const approval = vault.decide(input, 1);
    assert.equal((await vault.call(route, "status", { authorizationId })).handle, undefined);
    assert.equal(await vault.decide(input, 1), undefined);
    reject(new Error("lost acknowledgment"));
    assert.equal((await approval)?.state, "unknown");
    assert.equal((await vault.call(route, "status", { authorizationId })).handle, undefined);
    expire();
    assert.equal((await vault.call(route, "status", { authorizationId })).state, "expired");
  } finally {
    vault.close();
  }
});

test("a disabled or restarted coordinator cannot adopt a grant, even with unchanged policy", async () => {
  const { route, vault } = scenario();
  try {
    const { approvalUrl, authorizationId } = await vault.call(route, "request", request);
    const locator = String(approvalUrl).split("/").pop();
    const { revision } = readyReview(vault, locator);
    assert.equal(
      (await vault.decide({ locator, revision, action: "approve", payload: "11".repeat(49) }, 1))?.state,
      "granted",
    );
    const { handle } = await vault.call(route, "status", { authorizationId });
    assert.ok(handle);
    vault.close();
    const restarted = new CredentialCoordinator(
      vault.policy,
      generateKeyPairSync("ed25519").privateKey,
      "https://gateway.example.test",
    );
    try {
      assert.equal(restarted.review({ locator }, 1), undefined);
      assert.equal(
        (await restarted.call(route, "invoke", { authorizationId, handle })).error,
        "CREDENTIAL_NOT_FOUND",
      );
    } finally {
      restarted.close();
    }
  } finally {
    vault.close();
  }
});

test("cancelled requests are rate limited per principal without exhausting live capacity", async () => {
  const { route, vault, advance } = scenario();
  try {
    for (let i = 0; i < 32; i++) {
      const { authorizationId } = await vault.call(route, "request", request);
      assert.ok(authorizationId);
      assert.equal((await vault.call(route, "cancel", { authorizationId })).state, "cancelled");
    }
    assert.equal((await vault.call(route, "request", request)).error, "CREDENTIAL_LIMIT");
    assert.ok((await vault.call({ ...route, principalId: "other" }, "request", request)).authorizationId);
    advance(60000);
    assert.ok((await vault.call(route, "request", request)).authorizationId);
  } finally {
    vault.close();
  }
});

test("a rejected recipient and a deposit expiring in flight both trigger revocation", async () => {
  for (const stage of ["prepare", "deposit"]) {
    const { route, vault, forwarded, advance } = scenario();
    try {
      const original = route.forward;
      route.forward = async (method, params) => {
        const result = (await original(method, params)) as Record<string, unknown>;
        if (stage === "prepare" && result.recipient) result.recipient = "99".repeat(32);
        if (method === "credential.deposit") {
          advance(56000);
          // Force an expiry sweep before the deposit response reaches decide().
          vault.review({ locator: "ff".repeat(32) }, 1);
        }
        return result;
      };
      const reply = await vault.call(route, "request", request);
      if (stage === "prepare") assert.equal(reply.error, "CREDENTIAL_UNAVAILABLE");
      else {
        const locator = String(reply.approvalUrl).split("/").pop();
        const { revision } = readyReview(vault, locator);
        const decision = await vault.decide({ locator, revision, action: "approve", payload: "11".repeat(49) }, 1);
        assert.equal(decision?.state, "unknown");
      }
      assert.equal(forwarded.at(-1), "credential.revoke");
    } finally {
      vault.close();
    }
  }
});

test("a lost route before deposit is audited without sending or recording a second decision", async () => {
  const { vault, route, forwarded } = scenario();
  const events = new GatewayEvents(Date.now, () => {});
  const audit = new VaultAudit(events);
  try {
    const { approvalUrl } = await vault.call(route, "request", request);
    const locator = String(approvalUrl).split("/").pop();
    const { revision } = readyReview(vault, locator);
    // The route passes the pending lookup, then expires at the send boundary.
    let checks = 0;
    route.current = () => ++checks === 1;
    const result = await vault.decide({ action: "approve", locator, revision, payload: "11".repeat(49) }, 1, audit);
    assert.equal(result?.state, "unknown");
    assert.ok(!forwarded.includes("credential.deposit"));
    audit.record("rejected", "VAULT_NOT_SENT"); // An HTTP response write failed after the decision.
    assert.deepEqual(events.replay(0).map(e => [e.action, e.code]), [
      ["vault.deposit", "VAULT_AUTHORITY_LOST"],
      ["vault.unknown", "VAULT_AUTHORITY_LOST"],
      ["vault.revoke", "VAULT_NOT_SENT"],
    ]);
  } finally {
    vault.close();
  }
});

async function pendingDeposit(audit?: VaultAudit) {
  const fixture = scenario();
  const { route, vault, forwarded } = fixture;
  const { authorizationId, approvalUrl } = await vault.call(route, "request", request);
  const locator = String(approvalUrl).split("/").pop();
  const { revision, scope } = readyReview(vault, locator);
  const original = route.forward;
  const deadline = scope.useUntil - 50000;
  function signal() {
    let resolve!: () => void, reject!: (reason: Error) => void;
    const promise = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
    return { promise, resolve, reject };
  }
  const checking = signal();
  const finish = signal();
  route.forward = async (method, command, cutoff) => {
    const result = await original(method, command);
    if (method === "credential.deposit") {
      assert.equal(cutoff, scope.useUntil);
      fixture.advance(5000);
      throw new CredentialFailure("VAULT_ACK_TIMEOUT", deadline);
    }
    if (method === "credential.status") {
      checking.resolve();
      assert.equal(cutoff, deadline + 2000);
      assert.deepEqual(credentialCommand(method).parse(command).scope, scope);
      assert.equal(credentialCommand(method).parse(command).payload, "");
      await finish.promise;
    }
    return result;
  };
  const decision = vault.decide({ action:"approve", locator, revision, payload:"11".repeat(49) }, 1, audit);
  await checking.promise;
  const status = () => vault.call(route, "status", {authorizationId});
  assert.equal((await status()).state,"depositing");
  assert.equal((await status()).handle,undefined);
  assert.deepEqual(forwarded.slice(2),["credential.deposit","credential.status"]);
  return {...fixture, finish, decision, status, authorizationId};
}

test("one signed status read recovers a lost reply within the original authority", async () => {
  const f = await pendingDeposit();
  try {
    f.finish.resolve();
    assert.equal((await f.decision)?.state, "granted");
    const granted = await f.status();
    assert.ok(granted.handle);
    assert.equal((await f.status()).handle, granted.handle);
    assert.equal((await f.vault.call({...f.route,sessionId:"other"},"status",{authorizationId:f.authorizationId})).handle,undefined);
    assert.deepEqual(f.forwarded.slice(2), ["credential.deposit","credential.status"]);
  } finally { f.vault.close(); }
});

test("a late confirmation cannot beat cancellation, expiry, policy or session loss", async () => {
  for (const race of ["cancel","late","expired","removed","disconnect","policy","missing"]) {
    const f = await pendingDeposit();
    try {
      if (race==="cancel") await f.vault.call(f.route,"cancel",{authorizationId:f.authorizationId});
      if (race==="late") f.advance(2000);
      if (race==="expired") f.expire();
      if (race==="removed") f.remove();
      if (race==="disconnect") f.rotate();
      if (race==="policy") f.route.policyRevision++;
      if (race==="missing") f.finish.reject(new CredentialFailure("VAULT_ACK_TIMEOUT"));
      else f.finish.resolve();
      assert.equal((await f.decision)?.state, "unknown",race);
      const result = await f.status();
      assert.equal(result.handle, undefined);
      if (race==="cancel") assert.equal(result.state,"cancelled");
      assert.deepEqual(f.forwarded.filter(m=>m!=="credential.revoke").slice(2),["credential.deposit","credential.status"]);
    } finally { f.vault.close(); }
  }
});

test("invalid or inconclusive receipts and explicit errors cannot grant authority", async () => {
  for (const mode of ["rejected","invalid","wrong-id","cancelled","extra","unknown","no-time"]) {
    const {vault,route,forwarded,advance} = scenario();
    try {
      const {authorizationId,approvalUrl} = await vault.call(route,"request",request);
      const locator=String(approvalUrl).split("/").pop();
      const {revision,scope}=readyReview(vault, locator);
      const original=route.forward;
      route.forward=async (method,command)=>{
        const r=await original(method,command) as object;
        if (method==="credential.deposit") {
          if (mode==="rejected") throw new CredentialFailure("VAULT_DEVICE_REJECTED");
          if (mode==="invalid") return {...r, extra:"bad"};
          if (mode==="no-time") advance(55000);
          throw new CredentialFailure("VAULT_ACK_TIMEOUT",scope.useUntil-50000);
        }
        if (mode==="wrong-id") return {...r,authorizationId:"cc".repeat(32)};
        if (mode==="extra") return {...r,extra:"bad"};
        return {...r,state:mode,outcome:mode==="unknown"?"unknown":"none"};
      };
      const decision=await vault.decide({locator,revision,action:"approve",payload:"11".repeat(49)},1);
      assert.equal(decision?.state,"unknown");
      assert.equal((await vault.call(route,"status",{authorizationId})).handle, undefined);
      assert.equal(forwarded.filter(m=>m==="credential.status").length,["rejected","invalid","no-time"].includes(mode)?0:1);
      assert.equal(forwarded.at(-1),"credential.revoke");
    } finally {vault.close();}
  }
});

test("approval stages correlate without exposing authority or depending on audit availability", async () => {
  const dir = mkdtempSync(join(tmpdir(),"reach-approval-"));
  const store = new ConsoleStore(dir);
  const logs: string[] = [];
  const events = new GatewayEvents(Date.now, msg=>logs.push(msg));
  const audit = new AuditWriter(store, events);
  const broken = new AuditWriter(store, events, msg=>logs.push(msg), ()=>{throw Error("private-marker");});
  const activity = new ActivityLog(store,()=>30);
  const attempt = new VaultAudit(events);
  attempt.caller = { type:"console",label:"operator",verified:true };
  const f = await pendingDeposit(attempt);
  try {
    broken.flush();
    assert.equal(broken.storageHealth,false);
    f.finish.resolve();
    assert.equal((await f.decision)?.state,"granted");
    const {handle}=await f.status();
    assert.ok(handle);
    audit.flush();
    const rows=store.db.prepare("SELECT * FROM activity ORDER BY id").all();
    assert.ok(rows.every(r=>r.operation_ref && r.operation_ref === rows[0].operation_ref));
    assert.deepEqual(rows.map(r=>r.method),["vault.deposit","vault.confirm","vault.granted"]);
    assert.deepEqual(rows.map(r=>r.code),["VAULT_ACK_TIMEOUT","VAULT_CONFIRMED",null]);
    assert.ok(rows.every(r=>r.request_id && r.request_id===rows[0].request_id && r.event_type==="admin.action" &&
      typeof r.latency_ms==="number" && r.latency_ms>=0 && r.client_label==="operator"));
    for (const code of ["VAULT_NOT_SENT","VAULT_DEVICE_REJECTED","VAULT_TRANSPORT_LOST","VAULT_INVALID_RECEIPT"] as const) {
      const denied = new VaultAudit(events);
      await assert.rejects(denied.measure("deposit",async()=>{throw new CredentialFailure(code);}));
    }
    await assert.rejects(attempt.measure("revoke",async()=>{throw Error("private-marker");}));
    audit.flush();
    const errors = store.db.prepare("SELECT code FROM activity WHERE id>3 ORDER BY id").all();
    assert.deepEqual(errors.map(r=>r.code),["VAULT_NOT_SENT","VAULT_DEVICE_REJECTED","VAULT_TRANSPORT_LOST","VAULT_INVALID_RECEIPT","VAULT_UNCONFIRMED"]);
    for (const format of ["csv","jsonl"] as const) {
      const sink=Object.assign(new Writable({write(data,_,cb){logs.push(data.toString());cb();}}),{writeHead(){}});
      await activity.export(sink as unknown as ServerResponse,format,{},events,"operator");
    }
    const all = JSON.stringify([logs,events.replay(0),store.db.prepare("SELECT * FROM activity").all()]);
    for (const value of [handle,f.authorizationId,request.target,"11".repeat(49),"private-marker","https://gateway.example.test/console/"])
      assert.ok(!all.includes(String(value)));
  } finally {
    f.vault.close(); broken.close(); audit.close(); activity.close(); store.close();
    rmSync(dir,{recursive:true,force:true});
  }
});

test("credential observations retain operation outcome and private correlation",async()=>{
  for(const outcome of ["unknown","success","failure","lost","invalid"]){
    const events=new GatewayEvents();
    const {route,vault}=scenario(events);
    try {
      const {approvalUrl,authorizationId}=await vault.call(route,"request",request);
      const locator=String(approvalUrl).split("/").pop();
      const review=new VaultAudit(events);
      const {revision}=readyReview(vault, locator, review);
      review.record("review");
      await vault.decide({action:"approve",locator,revision,payload:"11".repeat(49)},1,new VaultAudit(events));
      const {handle}=await vault.call(route,"status",{authorizationId});
      assert.equal(events.replay(0).at(-1)?.execution, "pending");
      route.forward=async method=>{
        if(method==="credential.invoke")return {authorizationId,state:"claimed",outcome:"none",retention:"none"};
        if(outcome==="lost") throw new CredentialFailure("VAULT_TRANSPORT_LOST");
        return {authorizationId,state:"consumed",outcome,retention:"none"};
      };
      await vault.call(route,"invoke",{authorizationId,handle});
      assert.equal(events.replay(0).at(-1)?.execution,"pending");
      await vault.call(route,"status",{authorizationId});
      const rows=events.replay(0).filter(e=>e.type!=="rpc.started");
      const last=rows.at(-1)!;
      assert.ok(last.operationRef && rows.every(r=>r.operationRef===last.operationRef));
      assert.equal(last.observation,["lost","invalid"].includes(outcome)?"error":"ok");
      assert.equal(last.execution,outcome==="success"?"succeeded":outcome==="failure"?"failed":"unknown");
      assert.equal(last.outcome,outcome==="success"?"ok":"error");
      await vault.call({...route,principalId:"other"},"status",{authorizationId});
      assert.equal(events.replay(0).at(-1)?.operationRef,undefined);
    } finally { vault.close(); }
  }
});

test("expired and cancelled credentials do not report successful use", async () => {
  for (const cancel of [true, false]) {
    const events = new GatewayEvents();
    const { route, vault, expire } = scenario(events);
    try {
      const { authorizationId } = await vault.call(route, "request", request);
      if (cancel) {
        await vault.call(route, "cancel", { authorizationId });
        assert.equal(events.replay(0).at(-1)?.execution, "succeeded");
      } else expire();
      const result = await vault.call(route, "status", { authorizationId });
      assert.equal(result.state, cancel ? "cancelled" : "expired");
      const observation = events.replay(0).at(-1)!;
      assert.equal(observation.observation, "ok");
      assert.equal(observation.execution, "rejected");
    } finally { vault.close(); }
  }
});

test("Vault sends use the Gateway logger and unsent steps cannot inherit a deposit hop", async () => {
  const logs: string[] = [];
  const events = new GatewayEvents(Date.now, line => logs.push(line));
  const audit = new VaultAudit(events);
  await audit.measure("deposit", async () => {
    const step = currentAttempt()!;
    step.hopRef = "b".repeat(32);
    step.log("dispatch");
  });
  await assert.rejects(audit.measure("confirm", async () => { throw new CredentialFailure("VAULT_NOT_SENT"); }));
  audit.record("revoke", "VAULT_NOT_SENT");
  assert.equal(JSON.parse(logs[0]).diagnosticId, audit.attempt.id);
  assert.deepEqual(events.replay(0).map(e => e.hopRef), ["b".repeat(32), undefined, undefined]);
});

test("elicited desktop approval rejects mismatched identity, early review, reuse and stale decisions", async t => {
  const { vault, route, forwarded } = scenario(undefined, undefined, desktop, true);
  t.after(() => vault.close());
  const request = (r: CredentialRoute) => vault.call(r, "request", desktop);
  const mismatch = { ...route, grant: { ...route.grant!, subject: 2 } };
  const forbidden = await navigation.run(async () => true, () => request(mismatch));
  assert.equal(forbidden.error, "CREDENTIAL_UNAVAILABLE");
  assert.equal(forwarded.length, 0);
  let locator = "";
  const receipt = await navigation.run(async url => {
    locator = url.split("/").pop()!;
    assert.equal(vault.review({ locator }, 2), undefined);
    assert.deepEqual(vault.review({ locator }, 1), { state: "awaiting_navigation" });
    assert.equal(await vault.decide({ locator, revision: "ff".repeat(32), action: "deny" }, 1), undefined);
    return true;
  }, () => request(route));
  assert.equal(receipt.state, "requested");
  assert.equal(vault.review({ locator }, 2), undefined);
  for (const mode of ["save", "reuse"]) assert.equal(vault.review({ locator, mode }, 1), undefined);
  const first = readyReview(vault, locator);
  const next = readyReview(vault, locator);
  assert.equal(next.scope.mode, "once");
  assert.equal(await vault.decide({ locator, revision: first.revision, action: "approve", payload: "11".repeat(49) }, 1), undefined);
  assert.equal((await vault.decide({ locator, revision: next.revision, action: "deny" }, 1))!.state, "denied");
  assert.equal((await vault.call(route, "status", { authorizationId: receipt.authorizationId })).state, "denied");
  assert.ok(!forwarded.includes("credential.deposit"));
});

test("late navigation acceptance cannot win against cancellation, revocation or expiry", async () => {
  for (const interrupt of ["cancel", "expire", "revoke"]) {
    const { vault, route, forwarded, expire } = scenario(undefined, undefined, desktop, true);
    try {
      let authorizationId: string | undefined;
      const forward = route.forward;
      route.forward = (m, p) => {
        authorizationId = credentialCommand(m).parse(p).scope.authorizationId;
        return forward(m, p);
      };
      let locator = "";
      const reply = await navigation.run(async url => {
        locator = url.split("/").pop()!;
        if (interrupt === "cancel") await vault.call(route, "cancel", { authorizationId });
        if (interrupt === "expire") expire();
        if (interrupt === "revoke") route.grant!.active = () => false;
        return true;
      }, () => vault.call(route, "request", desktop));
      assert.equal(reply.error, "CREDENTIAL_UNAVAILABLE");
      assert.equal(vault.review({ locator }, 1), undefined);
      assert.deepEqual(forwarded, ["credential.prepare", "credential.prepare", "credential.revoke"]);
    } finally { vault.close(); }
  }
});

test("invalid console destinations never reach the navigation channel", async () => {
  for (const origin of ["http://example.test", "https://user@example.test", "https://example.test/path", "https://example.test?query"]) {
    const { vault, route } = scenario(undefined, undefined, desktop, true, origin);
    let prompted = false;
    try {
      const reply = await navigation.run(async () => { prompted = true; return true; }, () => vault.call(route, "request", desktop));
      assert.deepEqual(reply, { error: "CREDENTIAL_UNAVAILABLE" });
      assert.equal(prompted, false);
    } finally { vault.close(); }
  }
});
