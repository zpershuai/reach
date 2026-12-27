import { coversEngine } from "../client-policy.js";
import { createPrivateKey } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { z } from "zod";
import { ConfigurationError } from "../diagnostics.js";
import { identifier, token, target } from "../credential-contract.js";
import type { ConsoleStore } from "./store.js";
import { ClientAccessError, type ClientAccess } from "./client-access.js";

export type DesktopDelivery = "legacy" | "prefer" | "required";

export function desktopDelivery(value?: string): ReadonlyMap<string, DesktopDelivery> {
  const policies = new Map<string, DesktopDelivery>();
  if (value === undefined) return policies;
  try {
    const entry = z.tuple([z.string().max(128).regex(/^oauth:[a-zA-Z0-9_-]+$/), z.enum(["legacy", "prefer", "required"])]);
    for (const [principal, mode] of z.array(entry).parse(JSON.parse(value))) {
      if (policies.has(principal)) throw new Error();
      policies.set(principal, mode);
    }
    return policies;
  } catch {
    throw new ConfigurationError("REACH_DESKTOP_APPROVAL must be a JSON list of unique [oauth:client-id, legacy|prefer|required] pairs");
  }
}

export function signingKey(path: string | undefined) {
  if (path === undefined) return undefined;
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const file = fstatSync(fd);
      if (!file.isFile() || file.size > 8192 || file.mode & 0o077 || file.uid !== process.getuid?.())
        throw new Error();
      const key = createPrivateKey(readFileSync(fd));
      if (key.asymmetricKeyType !== "ed25519") throw new Error();
      return key;
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new ConfigurationError("REACH_VAULT_SIGNING_KEY_FILE requires an owner-only Ed25519 private key");
  }
}

export const assignment = z
  .object({
    principalId: identifier,
    engineId: identifier,
    consumerId: identifier,
    operation: identifier,
    target,
    revision: token,
    keyId: token,
    approverId: z.number().int().positive().safe(),
  })
  .strict();
export type Assignment = z.infer<typeof assignment> & { id: number };
type Selection = Pick<Assignment, "principalId" | "engineId" | "consumerId" | "operation" | "target">;
const columns =
  "id, principal_id AS principalId, engine_id AS engineId, consumer_id AS consumerId, operation, target, revision, key_id AS keyId, approver_id AS approverId";

export class CredentialPolicy {
  constructor(
    private store: ConsoleStore,
    private clients: ClientAccess,
    private now = Date.now,
  ) {}

  private visible(principal: string, engineId: string): boolean {
    if (principal === "controller") return true;
    if (principal === "loopback") return false;
    try {
      const c = this.clients.get(principal);
      return (
        c.revokedAt === null &&
        (c.expiresAt === null || c.expiresAt > this.now()) &&
        (c.legacyGlobal || coversEngine(c, engineId))
      );
    } catch {
      return false;
    }
  }

  list(): Assignment[] {
    return this.store.db
      .prepare(`SELECT ${columns} FROM credential_assignments ORDER BY id`)
      .all() as unknown as Assignment[];
  }

  find(s: Selection): Assignment | undefined {
    if (!this.visible(s.principalId, s.engineId)) return;
    return this.store.db
      .prepare(
        `SELECT ${columns} FROM credential_assignments
      WHERE principal_id=? AND engine_id=? AND consumer_id=? AND operation=? AND target=?`,
      )
      .get(s.principalId, s.engineId, s.consumerId, s.operation, s.target) as unknown as Assignment | undefined;
  }

  assign(input: unknown): void {
    const a = assignment.parse(input);
    if (
      !this.visible(a.principalId, a.engineId) ||
      !this.store.db.prepare("SELECT id FROM engines WHERE id=?").get(a.engineId) ||
      !this.store.db.prepare("SELECT id FROM users WHERE role='admin' AND disabled=0 AND id=?").get(a.approverId)
    ) {
      throw new ClientAccessError(403, "Invalid credential scope", "PERMISSION_DENIED");
    }
    // A replacement always gets a new immutable assignment id.
    this.store.db
      .prepare(
        `INSERT OR REPLACE INTO credential_assignments
      (principal_id,engine_id,consumer_id,operation,target,revision,key_id,approver_id) VALUES(?,?,?,?,?,?,?,?)`,
      )
      .run(a.principalId, a.engineId, a.consumerId, a.operation, a.target, a.revision, a.keyId, a.approverId);
  }

  remove(id: number): void {
    this.store.db.prepare("DELETE FROM credential_assignments WHERE id=?").run(id);
  }
}
