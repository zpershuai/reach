import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { credentialCommand, credentialResult } from "../credential-contract.js";
import { credentialMethods, negotiateCredentials } from "../credential-contract.js";

test("credential command and response fixtures match the Rust contract", () => {
  const cases = JSON.parse(
    readFileSync(new URL("../../../../fixtures/credential-contract.json", import.meta.url), "utf8"),
  );
  for (const c of cases) {
    const parse = () =>
      c.command ? credentialCommand(c.method).parse(c.command) : credentialResult(c.method, c.id, c.result);
    if (c.valid) assert.deepEqual(parse(), c.command ?? c.result, c.name);
    else assert.throws(parse, String(c.name));
  }
});

test("credential negotiation preserves legacy methods and requires full opt-in", () => {
  const base = ["fs.read", "process.run"];
  const all = [...base, ...credentialMethods];
  assert.deepEqual(negotiateCredentials(base, true), base);
  assert.deepEqual(negotiateCredentials(all, false), base);
  assert.deepEqual(negotiateCredentials(all.slice(0, -1), true), base);
  assert.deepEqual(negotiateCredentials([...all, "credential.other"], true), all);
});

test("both MCP formatters reject malformed receipts and upstream error text", async () => {
  const { credentialReply } = await import("../mcp/credential.js");
  const authorizationId = "ab".repeat(32);
  const result = { authorizationId, state: "consumed", outcome: "success", retention: "none", expiresAt: 100 };
  for (const invalid of [
    { ...result, cookie: "secret" },
    { ...result, authorizationId: "cd".repeat(32) },
    { error: "secret" },
  ]) {
    const reply = credentialReply("status", { authorizationId }, invalid);
    assert.equal(reply.isError, true);
    assert.doesNotMatch(JSON.stringify(reply), /secret/);
  }
});
