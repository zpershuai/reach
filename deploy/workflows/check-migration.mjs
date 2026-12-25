// Run against a private SQLite database. Only the disposable copy is migrated.
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { backup, DatabaseSync } from "node:sqlite";

const [source, destination, dist] = process.argv.slice(2);
if (!source || !destination || process.argv.length > 5) {
  throw Error("Usage: node check-migration.mjs SOURCE_DB NEW_BACKUP_DIR [GATEWAY_DIST]");
}
const moduleURL = dist ? pathToFileURL(resolve(dist, "console-api/store.js"))
  : new URL("../../packages/reach-rpc/dist/console-api/store.js", import.meta.url);
const { ConsoleStore } = await import(moduleURL);
function verify(db) {
  if (db.prepare("PRAGMA integrity_check").get().integrity_check !== "ok" ||
      db.prepare("PRAGMA foreign_key_check").get()) throw Error("Database check failed");
  return db.prepare("PRAGMA user_version").get().user_version;
}

process.umask(0o077);
const snapshot = join(destination, "reach.db");
const trial = join(destination, "trial");
const live = new DatabaseSync(source, { readOnly: true });
try {
  mkdirSync(destination, { mode: 0o700 });
  await backup(live, snapshot);
} finally {
  live.close();
}
const saved = new DatabaseSync(snapshot, { readOnly: true });
try {
  const before = verify(saved);
  mkdirSync(trial);
  try {
    copyFileSync(snapshot, join(trial, "reach.db"));
    const candidate = new ConsoleStore(trial);
    try {
      const after = verify(candidate.db);
      console.log(`Verified snapshot and trial migration, schema ${before} -> ${after}`);
    } finally {
      candidate.close();
    }
  } finally {
    rmSync(trial, { recursive: true, force: true });
  }
} finally {
  saved.close();
}
