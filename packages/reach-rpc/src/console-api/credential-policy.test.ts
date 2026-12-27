import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ConsoleStore } from "./store.js";
import { ClientAccess } from "./client-access.js";
import { CredentialPolicy, desktopDelivery, signingKey } from "./credential-policy.js";
import { createGateway } from "../gateway.js";

test("desktop approval policy is opt-in, unambiguous and restricted to OAuth principals", () => {
  assert.equal(desktopDelivery().size, 0);
  assert.equal(desktopDelivery('[["oauth:example-client","required"]]').get("oauth:example-client"), "required");
  for (const invalid of ["", "{}", '[["client:x","required"]]', '[["oauth:x","allow"]]',
      '[["oauth:x","required"],["oauth:x","legacy"]]', '[["oauth:x","prefer",1]]'])
    assert.throws(() => desktopDelivery(invalid), /REACH_DESKTOP_APPROVAL/);
});

test("vault starts disabled and refuses readable signing keys", () => {
  const dir = mkdtempSync(join(tmpdir(), "reach-key-"));
  try {
    const file = join(dir, "signing.pem");
    assert.equal(signingKey(undefined), undefined);
    writeFileSync(file, generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }), {
      mode: 0o600,
    });
    assert.equal(signingKey(file)?.asymmetricKeyType, "ed25519");
    chmodSync(file, 0o644);
    assert.throws(() => signingKey(file));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("identity-specific assignments survive restart and never follow demotion or anonymous trials", () => {
  const dir = mkdtempSync(join(tmpdir(), "reach-policy-"));
  const input = {
    principalId: "controller",
    engineId: "engine-a",
    consumerId: "synthetic",
    operation: "login",
    target: "https://login.example.test/",
    revision: "ab".repeat(32),
    keyId: "cd".repeat(32),
    approverId: 1,
  };
  try {
    for (const first of [true, false]) {
      const store = new ConsoleStore(dir);
      const clients = new ClientAccess(store);
      const p = new CredentialPolicy(store, clients);
      try {
        if (first) {
          store.db
            .exec(`INSERT INTO engines(id,display_name,origin,created_at) VALUES('engine-a','Example','seed',1);
            INSERT INTO users(username,username_key,password_hash,role,created_at,password_changed_at) VALUES('admin','admin','fixture','admin',1,1);
            INSERT INTO oauth_clients(id,name,redirect_uris,auth_method,created_at) VALUES('legacy','legacy','[]','none',1);
            INSERT INTO client_principals(id,kind,display_name,created_at,legacy_global,oauth_client_id) VALUES('oauth:legacy','oauth','legacy',1,1,'legacy')`);
          assert.equal(p.find(input), undefined);
          const app = { ...input, principalId: "oauth:legacy" };
          assert.equal(p.find(app), undefined);
          clients.approveOAuth("legacy", "legacy");
          assert.equal(p.find(app), undefined);
          p.assign(app);
          assert.ok(p.find(app));
          clients.approveOAuth("legacy", "legacy");
          assert.equal(p.find(app), undefined);
          p.assign(app);
          clients.setPolicy(app.principalId, []);
          assert.equal(p.find(app), undefined);
          assert.equal(p.list().length, 0);
          assert.throws(() => p.assign({ ...input, principalId: "loopback" }));
          const permissions = [
            { engineId: input.engineId, workspace: "docs", read: true, write: false, execute: false },
          ];
          const { client } = clients.create("Test", Date.now() + 60000, permissions);
          const delegated = { ...input, principalId: client.id };
          p.assign(delegated);
          assert.ok(p.find(delegated));
          clients.setPolicy(client.id, []);
          clients.setPolicy(client.id, permissions);
          assert.equal(p.find(delegated), undefined);
          p.assign(input);
        }
        const old = p.find(input)!;
        assert.ok(old);
        p.assign(input);
        assert.notEqual(old.id, p.find(input)?.id);
        assert.throws(() => p.assign({ ...input, engineId: "missing" }));
        if (!first) {
          store.db.exec("UPDATE users SET role='user'");
          assert.equal(p.list().length, 0);
          assert.throws(() => p.assign(input));
        }
      } finally {
        clients.close();
        store.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("credential tools require an HTTPS console", () => {
  const options = {
    credentialSigningKey: generateKeyPairSync("ed25519").privateKey,
    authentication: { controllerToken: "c".repeat(48), engineToken: "e".repeat(48), engineId: "engine-a" },
  };
  assert.throws(() => createGateway(options), /HTTPS/);
  assert.throws(
    () =>
      createGateway({
        ...options,
        console: { dataDir: "unused", publicOrigin: "http://127.0.0.1", trustedProxies: [], retentionDays: 30 },
      }),
    /HTTPS/,
  );
});
