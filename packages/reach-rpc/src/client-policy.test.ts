import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { allowsOperation, coversEngine, operationClass, parseClientPermissions, permits, visibleWorkspaces } from "./client-policy.js";

interface PolicyFixture {
  name: string;
  permissions: unknown;
  requests: Array<{ engineId: string; workspace: string; method: string; allowed: boolean }>;
  visible: Record<string, string[]>;
}

const fixtures = JSON.parse(readFileSync(new URL("../../../fixtures/client-access-policy.json", import.meta.url), "utf8")) as { cases: PolicyFixture[] };

for (const fixture of fixtures.cases) {
  test(`client policy: ${fixture.name}`, () => {
    const policy = { permissions: parseClientPermissions(fixture.permissions), allEnginesDefault: false };
    for (const request of fixture.requests) assert.equal(permits(policy, request.engineId, request.workspace, request.method), request.allowed, JSON.stringify(request));
    for (const [engine, expected] of Object.entries(fixture.visible)) assert.deepEqual(visibleWorkspaces(policy, engine), expected);
  });
}

test("permissions reject malformed values, wildcards, duplicate resources and typo fields", () => {
  const valid = { engineId: "engine-a", workspace: "docs", read: true, write: false, execute: false };
  for (const invalid of [null, {}, [null], [{ ...valid, engineId: "*" }], [{ ...valid, workspace: "*" }], [{ ...valid, read: "true" }], [{ ...valid, extra: true }], [valid, valid]]) {
    assert.throws(() => parseClientPermissions(invalid));
  }
  assert.equal(operationClass("__proto__"), undefined);
  assert.equal(operationClass("toString"), undefined);
  assert.equal(permits({ permissions: [valid], allEnginesDefault: false }, "engine-a", "docs ", "fs.read"), false);
});

test("automatic OAuth permissions match only the literal default workspace and known operations", () => {
  const policy = { permissions: [], allEnginesDefault: true };
  const empty = { permissions: [], allEnginesDefault: false };
  for (const id of ["engine-a", "later"]) {
    assert.ok(coversEngine(policy, id));
    assert.ok(!coversEngine(empty, id));
    assert.deepEqual(visibleWorkspaces(policy, id), ["default"]);
    for (const method of ["fs.read", "fs.write", "process.run", "process.stop"]) {
      assert.ok(allowsOperation(policy, operationClass(method)!, id));
      assert.ok(permits(policy, id, "default", method));
      assert.ok(!permits(empty, id, "default", method));
      for (const name of ["Default", "default ", "docs", "*"]) assert.ok(!permits(policy, id, name, method));
    }
    for (const method of ["fs.unknown", "toString", "skill.get", "credential.request"]) {
      assert.ok(!permits(policy, id, "default", method));
    }
  }
});
