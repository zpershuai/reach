import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ConsoleStore } from "../../packages/reach-rpc/dist/console-api/store.js";
import { legacyActivity } from "../../packages/reach-rpc/dist/console-api/legacy-activity.test-helper.js";

test("rehearse v7 with live WAL and preserve a restorable backup", t => {
  const root = mkdtempSync(join(tmpdir(), "reach-migration-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new ConsoleStore(root);
  t.after(() => store.close());
  const currentVersion = store.db.prepare("PRAGMA user_version").get().user_version;
  store.db.exec(`${legacyActivity}
    DROP TRIGGER credential_admin_invalid;
    DROP TRIGGER credential_client_removed;
    DROP TRIGGER credential_client_revoked;
    DROP TABLE credential_assignments;
    PRAGMA user_version=7;
    CREATE TABLE probe(value INTEGER);
    INSERT INTO probe VALUES(42);`);
  const check = name => spawnSync(process.execPath, [
    fileURLToPath(new URL("./check-migration.mjs", import.meta.url)), store.path, join(root, name)
  ], { encoding: "utf8" });
  const result = check("backup");
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), `Verified snapshot and trial migration, schema 7 -> ${currentVersion}`);
  assert.equal(existsSync(join(root, "backup/trial")), false);
  assert.equal(store.db.prepare("PRAGMA user_version").get().user_version, 7);
  store.db.exec("DELETE FROM probe");
  assert.notEqual(check("backup").status, 0);
  const restored = new DatabaseSync(join(root, "backup/reach.db"), { readOnly: true });
  t.after(() => restored.close());
  assert.equal(restored.prepare("PRAGMA user_version").get().user_version, 7);
  assert.equal(restored.prepare("SELECT value FROM probe").get().value, 42);
  store.db.exec("PRAGMA user_version=999");
  assert.notEqual(check("future").status, 0);
});
