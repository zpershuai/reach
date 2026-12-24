import { z } from "zod";
import { download, key, parsePackage, report, revision, skillName, target, type SkillKey } from "../skills.js";
import type { ConsoleStore } from "./store.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readJsonBody, sendJson, PayloadTooLargeError } from "./http.js";
import { MAX_HTTP_BODY_BYTES } from "../gateway-policy.js";
import type { RegisteredEngine } from "./registry.js";

export class SkillError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}
function conflict(): never {
  throw new SkillError(409, "SKILL_CONFLICT");
}
const engineId = z.string().min(1).max(64);
const version = z.number().int().safe().nonnegative();
export const assignment = key.extend({ engineId });
export const assignRequest = z
  .object({ principalId: z.string().min(1), policyRevision: version, skill: assignment, enabled: z.boolean() })
  .strict();
const selection = target.extend({ engineId, generation: version });
const release = z.object({ name: skillName, revision }).strict();

export class SkillStore {
  private readonly db;
  constructor(
    private readonly store: ConsoleStore,
    private readonly now = Date.now,
  ) {
    this.db = store.db;
  }
  private state(id: string) {
    if (!this.db.prepare("SELECT 1 FROM engines WHERE id=?").get(id)) throw new SkillError(404, "UNKNOWN_ENGINE");
    this.db.prepare("INSERT OR IGNORE INTO skill_reports(engine_id) VALUES(?)").run(id);
    return this.db.prepare("SELECT * FROM skill_reports WHERE engine_id=?").get(id)!;
  }
  snapshot() {
    const rows = this.db
      .prepare("SELECT engine_id engineId,generation,reported,local,managed,errors FROM skill_reports")
      .all();
    return {
      releases: this.db
        .prepare("SELECT name,revision,description,published FROM skill_releases ORDER BY name,published DESC")
        .all(),
      reports: rows.map((r) => ({ ...r, errors: JSON.parse(String(r.errors)) })),
      targets: this.db.prepare("SELECT engine_id engineId,name,revision,confirmed FROM skill_targets").all(),
      inventory: this.db
        .prepare(
          "SELECT engine_id engineId,source,name,revision,description FROM skill_inventory ORDER BY engine_id,source,name",
        )
        .all(),
      assignments: this.db
        .prepare("SELECT principal_id principalId, engine_id engineId,source,name,revision FROM client_skills")
        .all(),
    };
  }
  publish(value: unknown) {
    const body = z.object({ files: z.unknown() }).strict().parse(value);
    let p;
    try {
      p = parsePackage(body.files);
    } catch {
      throw new SkillError(400, "INVALID_SKILL_PACKAGE");
    }
    const { files, ...meta } = p;
    const encoded = JSON.stringify(files);
    if (Buffer.byteLength(JSON.stringify({ files })) > MAX_HTTP_BODY_BYTES) throw new SkillError(413, "BODY_TOO_LARGE");
    return this.store.transaction(() => {
      this.db
        .prepare("INSERT OR IGNORE INTO skill_releases VALUES(?,?,?,?,?)")
        .run(p.name, p.revision, p.description, encoded, this.now());
      if (Number(this.db.prepare("SELECT count(*) n FROM skill_releases").get()!.n) > 512)
        throw new SkillError(409, "SKILL_QUOTA");
      return meta;
    });
  }
  body(value: unknown) {
    const k = release.parse(value);
    const row = this.db.prepare("SELECT files FROM skill_releases WHERE name=? AND revision=?").get(k.name, k.revision);
    if (!row) throw new SkillError(404, "SKILL_NOT_FOUND");
    return { files: JSON.parse(String(row.files)) };
  }
  remove(value: unknown) {
    const { name, revision: r } = release.parse(value);
    this.store.transaction(() => {
      if (
        this.db.prepare("SELECT 1 FROM skill_targets WHERE name=? AND (revision=? OR confirmed=?)").get(name, r, r) ||
        this.db.prepare("SELECT 1 FROM skill_inventory WHERE source='managed' AND name=? AND revision=?").get(name, r)
      )
        conflict();
      if (!this.db.prepare("DELETE FROM skill_releases WHERE name=? AND revision=?").run(name, r).changes)
        throw new SkillError(404, "SKILL_NOT_FOUND");
    });
  }
  select(value: unknown) {
    const { engineId: id, name, revision: r, generation } = selection.parse(value);
    return this.store.transaction(() => {
      if (this.state(id).generation !== generation) conflict();
      if (r !== null) this.body({ name, revision: r });
      else if (!this.db.prepare("SELECT 1 FROM skill_targets WHERE engine_id=? AND name=?").get(id, name)) conflict();
      this.db
        .prepare(
          "INSERT INTO skill_targets(engine_id,name,revision) VALUES(?,?,?) ON CONFLICT(engine_id,name) DO UPDATE SET revision=excluded.revision,confirmed=CASE WHEN excluded.revision IS NULL THEN NULL ELSE confirmed END",
        )
        .run(id, name, r);
      if (Number(this.db.prepare("SELECT count(*) n FROM skill_targets WHERE engine_id=?").get(id)!.n) > 32)
        throw new SkillError(409, "SKILL_QUOTA");
      this.db.prepare("UPDATE skill_reports SET generation=generation+1 WHERE engine_id=?").run(id);
      const changed: string[] = [];
      if (r === null) {
        for (const row of this.db
          .prepare("DELETE FROM client_skills WHERE engine_id=? AND source='managed' AND name=? RETURNING principal_id")
          .all(id, name)) {
          changed.push(String(row.principal_id));
          this.db.prepare("UPDATE client_principals SET policy_revision=policy_revision+1 WHERE id=?").run(row.principal_id);
        }
      }
      return changed;
    });
  }
  confirmed(id: string, k: SkillKey) {
    return (
      k.source === "local" ||
      !!this.db
        .prepare("SELECT 1 FROM skill_targets WHERE engine_id=? AND name=? AND confirmed=? AND revision IS NOT NULL")
        .get(id, k.name, k.revision)
    );
  }
  sync(id: string, input: unknown) {
    const r = report.parse(input);
    if (r.skills.some((s) => !r[s.source])) throw new SkillError(400, "INVALID_REPORT");
    return this.store.transaction(() => {
      const state = this.state(id);
      if (r.sequence !== state.sequence) return { status: 409, body: { sequence: Number(state.sequence) } };
      const generation = Number(state.generation),
        sequence = r.sequence + 1;
      this.db
        .prepare("UPDATE skill_reports SET sequence=?,reported=?,local=?,managed=?,errors=? WHERE engine_id=?")
        .run(sequence, this.now(), +r.local, +r.managed, JSON.stringify(r.errors), id);
      this.db.prepare("DELETE FROM skill_inventory WHERE engine_id=?").run(id);
      const insert = this.db.prepare("INSERT INTO skill_inventory VALUES(?,?,?,?,?)");
      for (const s of r.skills) insert.run(id, s.source, s.name, s.revision, s.description);
      // Remember only copies associated with explicit targets, never arbitrary files.
      if (r.managed) {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO skill_managed_copies
          SELECT engine_id,name FROM skill_inventory JOIN skill_targets USING(engine_id,name)
          WHERE engine_id=? AND source='managed'`,
          )
          .run(id);
      }
      if (r.applied === generation && !r.errors.includes("MANAGED_INVALID")) {
        if (r.managed) {
          this.db
            .prepare(
              `UPDATE skill_targets SET confirmed=revision WHERE engine_id=? AND EXISTS(
            SELECT 1 FROM skill_inventory i WHERE i.engine_id=skill_targets.engine_id AND i.source='managed'
            AND i.name=skill_targets.name AND i.revision=skill_targets.revision)`,
            )
            .run(id);
          this.db
            .prepare(
              `DELETE FROM skill_managed_copies WHERE engine_id=?
            AND NOT EXISTS (SELECT 1 FROM skill_inventory i WHERE i.engine_id=skill_managed_copies.engine_id
              AND i.source='managed' AND i.name=skill_managed_copies.name)
            AND NOT EXISTS (SELECT 1 FROM skill_targets t WHERE t.engine_id=skill_managed_copies.engine_id
              AND t.name=skill_managed_copies.name AND t.revision IS NOT NULL)`,
            )
            .run(id);
        }
        this.db
          .prepare(
            `DELETE FROM skill_targets WHERE engine_id=? AND revision IS NULL AND NOT EXISTS(
 SELECT 1 FROM skill_inventory i WHERE i.engine_id=skill_targets.engine_id AND i.source='managed' AND i.name=skill_targets.name)`,
          )
          .run(id);
      }
      let targets = this.db.prepare("SELECT name,revision FROM skill_targets WHERE engine_id=? ORDER BY name").all(id);
      if (!r.managed) {
        // A disabled Engine can acknowledge withdrawals even with other installs pending.
        const withdrawals = targets.filter((t) => t.revision === null);
        if (withdrawals.length) targets = withdrawals;
      } else {
        // A new selection of the same name supersedes deferred physical cleanup.
        const deferred = this.db
          .prepare(
            `SELECT name,NULL AS revision FROM skill_managed_copies c
          WHERE engine_id=? AND NOT EXISTS (SELECT 1 FROM skill_targets t
            WHERE t.engine_id=c.engine_id AND t.name=c.name) ORDER BY name LIMIT 32`,
          )
          .all(id);
        if (deferred.length) targets = deferred.length + targets.length <= 32 ? [...deferred, ...targets] : deferred;
      }
      return { status: 200, body: { sequence, generation, targets } };
    });
  }
  fetch(id: string, input: unknown) {
    const { generation, name, revision } = download.parse(input);
    if (
      !this.db
        .prepare(
          "SELECT 1 FROM skill_targets t JOIN skill_reports r USING(engine_id) WHERE engine_id=? AND r.managed=1 AND generation=? AND name=? AND revision=?",
        )
        .get(id, generation, name, revision)
    )
      throw new SkillError(404, "SKILL_NOT_FOUND");
    const body = this.body({ name, revision });
    // A download may have committed even if its acknowledgement was lost.
    this.db.prepare("INSERT OR IGNORE INTO skill_managed_copies VALUES(?,?)").run(id, name);
    return body;
  }
  async handle(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    authenticate: () => RegisteredEngine | undefined,
  ) {
    if (request.method !== "POST") {
      response.setHeader("allow", "POST");
      sendJson(response, 405, { error: "Method not allowed" });
      return;
    }
    if (url.search) {
      sendJson(response, 400, { error: "Unexpected query parameters" });
      return;
    }
    const engine = authenticate();
    if (!engine) {
      sendJson(response, 401, { error: "Unauthorized" });
      return;
    }
    try {
      const input = await readJsonBody(request);
      if (authenticate() !== engine) throw new SkillError(401, "UNAUTHORIZED");
      const result = url.pathname.endsWith("/sync")
        ? this.sync(engine.id, input)
        : { status: 200, body: this.fetch(engine.id, input) };
      sendJson(response, result.status, result.body);
    } catch (e) {
      sendJson(response, e instanceof SkillError ? e.status : e instanceof PayloadTooLargeError ? 413 : 400, {
        error: "Skill request rejected",
      });
    }
  }
}
