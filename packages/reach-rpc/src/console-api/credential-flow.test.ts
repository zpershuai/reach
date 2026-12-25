import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { CredentialCoordinator, type CredentialRoute } from "../credential-coordinator.js";
import { binding } from "../credential-signing.js";
import { credentialCommand, type Scope } from "../credential-contract.js";
import type { CredentialPolicy } from "./credential-policy.js";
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
export function scenario(events?: GatewayEvents) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const recipient = "11".repeat(32);
  const record = {
    ...request,
    id: 1,
    principalId: "controller",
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
  const vault = new CredentialCoordinator(policy, privateKey, "https://gateway.example.test", () => now, events);
  const forwarded: string[] = [];
  const route: CredentialRoute = {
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
    for (const value of [authorizationId, approvalUrl, request.target, sentinel])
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
      const old = vault.review({ locator }, 1)!;
      const current = vault.review({ locator }, 1)!;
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
    const { revision } = vault.review({ locator }, 1)!;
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
    const { revision } = vault.review({ locator }, 1)!;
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
        const { revision } = vault.review({ locator }, 1)!;
        const decision = await vault.decide({ locator, revision, action: "approve", payload: "11".repeat(49) }, 1);
        assert.equal(decision?.state, "unknown");
      }
      assert.equal(forwarded.at(-1), "credential.revoke");
    } finally {
      vault.close();
    }
  }
});
