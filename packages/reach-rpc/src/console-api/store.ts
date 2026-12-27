import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { resolve, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ConfigurationError } from "../diagnostics.js";

const migrations = [
  `CREATE TABLE admin (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    password_hash TEXT NOT NULL,
    totp_secret TEXT NOT NULL,
    last_totp_step INTEGER NOT NULL DEFAULT -1,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE recovery_codes (
    digest TEXT PRIMARY KEY,
    admin_id INTEGER NOT NULL REFERENCES admin(id) ON DELETE CASCADE
  );
  CREATE TABLE console_sessions (
    digest TEXT PRIMARY KEY,
    admin_id INTEGER NOT NULL REFERENCES admin(id) ON DELETE CASCADE,
    csrf_token TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    reauthenticated_at INTEGER NOT NULL
  );
  CREATE TABLE engines (
    id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    token_digest TEXT,
    origin TEXT NOT NULL CHECK (origin IN ('seed', 'console')),
    created_at INTEGER NOT NULL,
    device_override TEXT,
    hardware TEXT,
    last_seen_at INTEGER,
    engine_version TEXT
  );
  CREATE TABLE clients (
    label TEXT NOT NULL,
    type TEXT NOT NULL,
    last_seen_at INTEGER NOT NULL,
    PRIMARY KEY (label, type)
  );
  CREATE TABLE activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    event_type TEXT NOT NULL,
    request_id TEXT,
    engine_id TEXT,
    client_label TEXT,
    client_type TEXT,
    method TEXT,
    method_class TEXT,
    workspace TEXT,
    path TEXT,
    script TEXT,
    process_id TEXT,
    launch_id TEXT,
    outcome TEXT,
    code TEXT,
    stage TEXT,
    latency_ms REAL,
    response_bytes INTEGER
  );
  CREATE INDEX activity_ts ON activity(ts);
  CREATE INDEX activity_engine_ts ON activity(engine_id, ts);
  CREATE INDEX activity_client_ts ON activity(client_label, ts);
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);`,
  `CREATE TABLE oauth_clients (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    redirect_uris TEXT NOT NULL,
    auth_method TEXT NOT NULL CHECK (auth_method IN ('none', 'client_secret_post', 'client_secret_basic')),
    secret_digest TEXT,
    created_at INTEGER NOT NULL,
    approved_at INTEGER,
    last_used_at INTEGER
  );
  CREATE TABLE oauth_tokens (
    digest TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
    client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
    family TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
  );
  CREATE INDEX oauth_tokens_family ON oauth_tokens(family);
  CREATE INDEX oauth_tokens_client ON oauth_tokens(client_id);`,
  `CREATE TABLE client_principals (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('delegated', 'oauth')),
    oauth_client_id TEXT UNIQUE REFERENCES oauth_clients(id) ON DELETE CASCADE,
    display_name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER,
    policy_revision INTEGER NOT NULL DEFAULT 1 CHECK (policy_revision > 0),
    legacy_global INTEGER NOT NULL DEFAULT 0 CHECK (legacy_global IN (0, 1)),
    review_required INTEGER NOT NULL DEFAULT 0 CHECK (review_required IN (0, 1)),
    CHECK ((kind = 'oauth' AND oauth_client_id IS NOT NULL) OR (kind = 'delegated' AND oauth_client_id IS NULL))
  );
  CREATE TABLE client_credentials (
    digest TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL UNIQUE REFERENCES client_principals(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,
    CHECK (expires_at > created_at)
  );
  CREATE TABLE client_permissions (
    principal_id TEXT NOT NULL REFERENCES client_principals(id) ON DELETE CASCADE,
    engine_id TEXT NOT NULL,
    workspace TEXT NOT NULL,
    can_read INTEGER NOT NULL CHECK (can_read IN (0, 1)),
    can_write INTEGER NOT NULL CHECK (can_write IN (0, 1)),
    can_execute INTEGER NOT NULL CHECK (can_execute IN (0, 1)),
    PRIMARY KEY (principal_id, engine_id, workspace)
  );
  INSERT INTO client_principals (id, kind, oauth_client_id, display_name, created_at, legacy_global, review_required)
    SELECT 'oauth:' || id, 'oauth', id, name, created_at, 1, 1
    FROM oauth_clients WHERE approved_at IS NOT NULL;`,
  `ALTER TABLE activity ADD COLUMN principal_id TEXT;`,
  // Single owner administrator becomes user 1 ("admin"); sessions are discarded rather than rewritten.
  // AUTOINCREMENT: an account id is never reused, so a stale page cannot act on a later account.
  `CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL,
    username_key TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
    totp_secret TEXT,
    last_totp_step INTEGER NOT NULL DEFAULT -1,
    disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1)),
    created_at INTEGER NOT NULL,
    last_login_at INTEGER,
    password_changed_at INTEGER NOT NULL
  );
  INSERT INTO users (id, username, username_key, password_hash, role, totp_secret, last_totp_step, created_at, password_changed_at)
    SELECT id, 'admin', 'admin', password_hash, 'admin', totp_secret, last_totp_step, created_at, created_at FROM admin;
  CREATE TABLE user_recovery_codes (
    digest TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE
  );
  INSERT INTO user_recovery_codes (digest, user_id) SELECT digest, admin_id FROM recovery_codes;
  DROP TABLE recovery_codes;
  ALTER TABLE user_recovery_codes RENAME TO recovery_codes;
  DROP TABLE console_sessions;
  CREATE TABLE console_sessions (
    digest TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    csrf_token TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    reauthenticated_at INTEGER NOT NULL,
    pending_totp_secret TEXT,
    pending_totp_expires_at INTEGER
  );
  CREATE INDEX console_sessions_user ON console_sessions(user_id);
  CREATE INDEX recovery_codes_user ON recovery_codes(user_id);
  DROP TABLE admin;`,
  `CREATE TABLE skill_releases(
    name TEXT, revision TEXT, description TEXT NOT NULL, files TEXT NOT NULL, published INTEGER NOT NULL,
    PRIMARY KEY(name,revision));
  CREATE TABLE skill_reports(
    engine_id TEXT PRIMARY KEY REFERENCES engines(id) ON DELETE CASCADE,
    generation INTEGER NOT NULL DEFAULT 0, sequence INTEGER NOT NULL DEFAULT 0,
    reported INTEGER, local INTEGER, managed INTEGER, errors TEXT NOT NULL DEFAULT '[]');
  CREATE TABLE skill_targets(
    engine_id TEXT REFERENCES engines(id) ON DELETE CASCADE, name TEXT, revision TEXT, confirmed TEXT,
    PRIMARY KEY(engine_id,name));
  CREATE TABLE skill_inventory(
    engine_id TEXT REFERENCES engines(id) ON DELETE CASCADE, source TEXT, name TEXT, revision TEXT NOT NULL, description TEXT NOT NULL,
    PRIMARY KEY(engine_id,source,name));
  CREATE TABLE client_skills(
    principal_id TEXT REFERENCES client_principals(id) ON DELETE CASCADE,
    engine_id TEXT REFERENCES engines(id) ON DELETE CASCADE, source TEXT, name TEXT, revision TEXT NOT NULL,
    PRIMARY KEY(principal_id,engine_id,source,name));`,
  // A disabled managed root cannot prove that a downloaded copy was erased.
  // Existing targets may have been downloaded before this migration.
  `CREATE TABLE skill_managed_copies(
    engine_id TEXT REFERENCES engines(id) ON DELETE CASCADE, name TEXT NOT NULL,
    PRIMARY KEY(engine_id,name));
  INSERT INTO skill_managed_copies SELECT engine_id,name FROM skill_targets;`,
  `CREATE TABLE credential_assignments(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    principal_id TEXT NOT NULL,
    engine_id TEXT NOT NULL REFERENCES engines(id) ON DELETE CASCADE,
    consumer_id TEXT NOT NULL,
    operation TEXT NOT NULL,
    target TEXT NOT NULL,
    revision TEXT NOT NULL,
    key_id TEXT NOT NULL,
    approver_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    UNIQUE(principal_id,engine_id,consumer_id,operation,target));
  CREATE TRIGGER credential_admin_invalid AFTER UPDATE OF role,disabled ON users
    WHEN NEW.role!='admin' OR NEW.disabled=1 BEGIN
      DELETE FROM credential_assignments WHERE approver_id=OLD.id;
    END;
  CREATE TRIGGER credential_client_removed AFTER DELETE ON client_principals BEGIN
    DELETE FROM credential_assignments WHERE principal_id=OLD.id;
  END;
  CREATE TRIGGER credential_client_revoked AFTER UPDATE OF revoked_at ON client_principals
    WHEN NEW.revoked_at IS NOT NULL BEGIN
      DELETE FROM credential_assignments WHERE principal_id=OLD.id;
    END;`,
  `ALTER TABLE activity ADD COLUMN diagnostic_id TEXT;
  ALTER TABLE activity ADD COLUMN parent_id TEXT;
  ALTER TABLE activity ADD COLUMN operation_ref TEXT;
  ALTER TABLE activity ADD COLUMN hop_ref TEXT;
  ALTER TABLE activity ADD COLUMN diagnostic_stage TEXT;
  ALTER TABLE activity ADD COLUMN observation TEXT;
  ALTER TABLE activity ADD COLUMN execution TEXT;
  ALTER TABLE activity ADD COLUMN next_action TEXT;
  CREATE INDEX activity_diagnostic_id_ts ON activity(diagnostic_id, ts);
  CREATE INDEX activity_parent_id_ts ON activity(parent_id, ts);
  CREATE INDEX activity_operation_ref_ts ON activity(operation_ref, ts);`,
  `ALTER TABLE client_principals ADD COLUMN all_engines_default INTEGER NOT NULL DEFAULT 0
    CHECK (all_engines_default = 0 OR (all_engines_default = 1 AND kind = 'oauth' AND legacy_global = 0));`,
  `ALTER TABLE oauth_tokens ADD COLUMN subject_id INTEGER REFERENCES users(id) ON DELETE SET NULL;`,
];

/** Owns the database connection; callers close it after draining audit writes. */
export class ConsoleStore {
  readonly directory: string;
  readonly path: string;
  readonly db: DatabaseSync;

  constructor(directory: string) {
    this.directory = resolve(directory);
    this.path = join(this.directory, "reach.db");
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    // Create with restrictive permissions before SQLite can write any secrets.
    closeSync(openSync(this.path, "a", 0o600));
    chmodSync(this.path, 0o600);
    this.db = new DatabaseSync(this.path);
    try {
      this.db.exec("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
      const version = Number(this.db.prepare("PRAGMA user_version").get()!.user_version);
      if (version > migrations.length) throw new ConfigurationError("Console database is newer than this Gateway; restore the matching backup or upgrade");
      for (let index = version; index < migrations.length; index++) {
        this.transaction(() => this.db.exec(`${migrations[index]} PRAGMA user_version=${index + 1};`));
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}
