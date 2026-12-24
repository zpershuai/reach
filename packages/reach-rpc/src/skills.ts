import { createHash } from "node:crypto";
import { z } from "zod";

const bytes = (n: number) =>
  z.string().refine((s) => Buffer.byteLength(s) <= n && Buffer.from(s).toString() === s && !s.includes("\0"));
export const skillName = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/);
export const revision = z.string().regex(/^[a-f0-9]{64}$/);
export const source = z.enum(["local", "managed"]);
export const reference = z
  .string()
  .max(256)
  .regex(/^references(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]*){1,7}$/);
export const key = z.object({ source, name: skillName, revision }).strict();
// Match Rust str::trim, including U+0085 and excluding the byte order mark.
const trimMetadata = (s: string) => s.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
const description = bytes(256).refine((s) => trimMetadata(s) !== "" && !/[\x00-\x1f\x7f]/.test(s));
export const summary = key.extend({ description });
export type Skill = z.infer<typeof summary>;
export type SkillKey = z.infer<typeof key>;
const content = bytes(32768);
const files = z
  .array(z.object({ path: z.union([z.literal("SKILL.md"), reference]), content }).strict())
  .min(1)
  .max(16);
export type Files = z.infer<typeof files>;

export function parsePackage(input: unknown) {
  const sorted = files.parse(input).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const hash = createHash("sha256");
  const paths = new Set<string>();
  let size = 0;
  for (const file of sorted) {
    size += Buffer.byteLength(file.content);
    if (size > 32768 || paths.has(file.path.toLowerCase())) throw Error("Invalid skill package");
    paths.add(file.path.toLowerCase());
    for (const part of [file.path, file.content]) {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(Buffer.byteLength(part));
      hash.update(len).update(part);
    }
  }
  const lines = sorted[0].content.split(/\r?\n/);
  const meta = new Map<string, string>();
  if (sorted[0].path !== "SKILL.md" || lines.shift() !== "---") throw Error("Missing manifest");
  for (const line of lines) {
    if (line === "---")
      return {
        name: skillName.parse(meta.get("name")),
        description: description.parse(meta.get("description")),
        revision: hash.digest("hex"),
        files: sorted,
      };
    const i = line.indexOf(":");
    const k = line.slice(0, i),
      v = trimMetadata(line.slice(i + 1));
    if (i < 1 || !/^[a-zA-Z0-9_-]+$/.test(k) || meta.has(k) || !v || /^[\[\]{}|>&*!]/.test(v))
      throw Error("Invalid metadata");
    meta.set(k, v);
  }
  throw Error("Incomplete manifest");
}

const inventory = z
  .array(summary)
  .max(64)
  .refine(
    (list) =>
      new Set(list.map((s) => s.source + "/" + s.name)).size === list.length &&
      source.options.every((src) => list.filter((s) => s.source === src).length <= 32),
  );
export const skillMethods = ["skill.list", "skill.get", "skill.read_file"] as const;
export type SkillMethod = (typeof skillMethods)[number];
export function isSkill(method: string): method is SkillMethod {
  return skillMethods.some((m) => m === method);
}
export const skillParams = {
  "skill.list": z.object({}).strict(),
  "skill.get": key,
  "skill.read_file": key.extend({ path: reference }),
};
export const skillResults = {
  "skill.list": z.object({ skills: inventory }).strict(),
  "skill.get": key.extend({ content, references: z.array(reference).max(15) }),
  "skill.read_file": key.extend({ path: reference, content }),
};
const counter = z.number().int().nonnegative().safe();
export const target = z.object({ name: skillName, revision: revision.nullable() }).strict();
export const plan = z.object({ sequence: counter, generation: counter, targets: z.array(target).max(32) }).strict()
  .refine(({ targets }) => new Set(targets.map((item) => item.name)).size === targets.length);
export const report = z
  .object({
    sequence: counter,
    local: z.boolean(),
    managed: z.boolean(),
    skills: inventory,
    applied: counter,
    errors: z.array(z.enum(["LOCAL_INVALID", "MANAGED_DISABLED", "INSTALL_FAILED", "MANAGED_INVALID"])).max(4),
  })
  .strict();
export const download = z.object({ generation: counter, name: skillName, revision }).strict();
