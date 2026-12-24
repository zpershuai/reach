import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parsePackage, reference, skillParams, skillResults, report, plan } from "../skills.js";
const f = JSON.parse(readFileSync(new URL("../../../../fixtures/skills.json", import.meta.url), "utf8"));
test("shared skill fixtures, partial reads and bounds", () => {
  const p = parsePackage([...f.files].reverse());
  assert.equal(p.revision, f.key.revision);
  assert.notEqual(parsePackage([f.files[0], { ...f.files[1], content: "changed" }]).revision, p.revision);
  for (const path of f.invalid) assert.equal(reference.safeParse(path).success, false);
  assert.throws(() => parsePackage([...f.files, f.files[1]]));
  assert.throws(() => parsePackage([f.files[0], { ...f.files[1], content: "x".repeat(32768) }]));
  for (const input of [null, {}, { ...f.key, revision: null }, { ...f.key, source: "other" }, { ...f.key, extra: 1 }])
    assert(!skillParams["skill.get"].safeParse(input).success);
  for (const [method, params, result] of [
    ["skill.list", {}, { skills: f.report.skills }],
    ["skill.get", f.key, { ...f.key, content: p.files[0].content, references: [p.files[1].path] }],
    ["skill.read_file", { ...f.key, path: p.files[1].path }, { ...f.key, ...p.files[1] }],
  ] as const) {
    assert.deepEqual(skillParams[method].parse(params), params);
    assert.deepEqual(skillResults[method].parse(result), result);
  }
  assert.deepEqual(report.parse(f.report), f.report);
  assert.deepEqual(plan.parse(f.plan), f.plan);
  assert(!plan.safeParse({ ...f.plan, targets: [...f.plan.targets, ...f.plan.targets] }).success);
  assert(!plan.safeParse({ ...f.plan, targets: [{ name: "report" }] }).success);
  const skills = Array.from({ length: 64 }, (_, i) => ({
    ...f.key,
    name: String(i).padStart(64, "a"),
    source: i < 32 ? "local" : "managed",
    description: '"'.repeat(256),
  }));
  assert(Buffer.byteLength(JSON.stringify(report.parse({ ...f.report, managed: true, skills }))) < 65536);
});
