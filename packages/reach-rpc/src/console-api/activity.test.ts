import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ActivityLog, csvCell } from "./activity.js";
import { AuditWriter, auditInvocation } from "./audit.js";
import { GatewayEvents } from "./events.js";
import { ConsoleStore } from "./store.js";

test("excludes auth failures before pagination and from exports", async () => {
  const directory = mkdtempSync(join(tmpdir(), "reach-activity-filter-"));
  const store = new ConsoleStore(directory);
  let now = Date.now();
  const events = new GatewayEvents(() => now++);
  const writer = new AuditWriter(store, events);
  const activity = new ActivityLog(store, () => 30);
  for (let i = 0; i < 10; i++) events.emit("rpc.finished", { method: "fs.read", outcome: "ok" });
  for (let i = 0; i < 80; i++) events.emit("auth.failed", { path: "/unknown" });
  writer.flush();
  const server = createServer((_request, response) => {
    void activity.export(response, "csv", { excludeAuthFailed: "1" }, events, "fixture-admin").catch(() => response.destroy());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const page = activity.query({ excludeAuthFailed: "1", limit: 50 });
    assert.equal(page.rows.length, 10);
    assert.ok(page.rows.every(row => row.eventType === "rpc.finished"));
    assert.equal(page.cursor, null);
    assert.equal(activity.query({ excludeAuthFailed: "true", limit: 50 }).rows.length, 10);
    assert.ok(activity.query({ limit: 50 }).rows.every(row => row.eventType === "auth.failed"));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const csv = await (await fetch(`http://127.0.0.1:${address.port}`)).text();
    assert.equal(csv.trim().split("\r\n").length, 11);
    assert.ok(!csv.includes("auth.failed"));
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    activity.close(); writer.close(); store.close(); rmSync(directory, { recursive: true, force: true });
  }
});

test("activity filters, pagination, streamed exports and daily retention share the same records", async () => {
  const directory = mkdtempSync(join(tmpdir(), "reach-activity-"));
  const store = new ConsoleStore(directory);
  let now = Date.parse("2026-10-15T12:00:00Z");
  const events = new GatewayEvents(() => now);
  const writer = new AuditWriter(store, events);
  const activity = new ActivityLog(store, () => 30, () => now);
  const caller = { type: "controller", label: 'Client "A", test', verified: false } as const;
  const day = 86_400_000;
  const emit = (ts: number, engineId: string, methodClass: "read" | "write", outcome: "ok" | "error" | "denied"): void => {
    const current = now;
    now = ts;
    events.emit("rpc.finished", { engineId, caller, method: methodClass === "read" ? "fs.read" : "fs.write", methodClass, outcome, path: 'notes/"a,b".md' });
    now = current;
  };
  emit(now - 31 * day, "old", "read", "ok");
  emit(now - 1000, "engine-a", "read", "ok");
  emit(now, "engine-a", "write", "denied");
  emit(now, "engine-b", "read", "error");
  emit(now, "engine-a", "write", "error");
  writer.flush();
  const server = createServer((request, response) => {
    void activity.export(response, request.url === "/csv" ? "csv" : "jsonl", { engineId: "engine-a", outcome: "not_ok" }, events, "fixture-admin").catch(() => response.destroy());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const rows = activity.query().rows;
    assert.equal(rows.length, 5);
    assert.ok(rows[0].id > rows[1].id);
    const first = activity.query({ limit: 2 });
    assert.ok(first.cursor);
    const second = activity.query({ limit: 2, cursor: first.cursor });
    const third = activity.query({ limit: 2, cursor: second.cursor! });
    assert.deepEqual([...first.rows, ...second.rows, ...third.rows].map(row => row.id), rows.map(row => row.id));
    assert.equal(third.cursor, null);
    assert.equal(activity.query({ engineId: "engine-a", outcome: "not_ok" }).rows.length, 2);
    assert.equal(activity.query({ outcome: "ok" }).rows.length, 2);
    assert.equal(activity.query({ clientLabel: caller.label, methodClass: "write", from: now, to: now }).rows.length, 2);
    assert.equal(activity.query({ clientLabel: "missing" }).rows.length, 0);
    assert.equal(activity.query({ engineId: "engine-b" }).rows.length, 1);
    assert.equal(activity.query({ outcome: "denied" }).rows.length, 1);
    assert.throws(() => activity.query({ cursor: "invalid" }), /cursor/);
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const csv = await fetch(`http://127.0.0.1:${address.port}/csv`);
    assert.equal(csv.headers.get("content-disposition"), 'attachment; filename="reach-activity-2026-10-15.csv"');
    const text = await csv.text();
    assert.equal(text.trim().split("\r\n").length, 3);
    assert.ok(text.includes('"Client ""A"", test"'));
    assert.ok(text.includes('"notes/""a,b"".md"'));
    const jsonl = await fetch(`http://127.0.0.1:${address.port}/jsonl`);
    assert.equal(jsonl.headers.get("content-type"), "application/x-ndjson");
    const lines = (await jsonl.text()).trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(lines.map(row => row.outcome), ["error", "denied"]);
    assert.ok(lines.every(row => row.engineId === "engine-a"));
    writer.flush();
    assert.deepEqual(events.replay(0).filter(event => event.type === "admin.action").map(event => event.action), ["activity.export.csv", "activity.export.jsonl"]);
    store.db.prepare("INSERT INTO clients VALUES ('stale','controller',?)").run(now - 31 * day);
    assert.equal(activity.prune(), 1);
    assert.equal(store.db.prepare("SELECT label FROM clients WHERE label='stale'").get(), undefined);
    assert.ok(store.db.prepare("SELECT label FROM clients WHERE label=?").get(caller.label));
    assert.equal(activity.query({ engineId: "old" }).rows.length, 0);
    assert.equal(csvCell('a\nb"c'), '"a\nb""c"');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    activity.close(); writer.close(); store.close(); rmSync(directory, { recursive: true, force: true });
  }
});

test("skill filter and both exports exclude reference paths and private content", async () => {
  const directory = mkdtempSync(join(tmpdir(), "reach-skill-filter-"));
  const store = new ConsoleStore(directory);
  const events = new GatewayEvents();
  const writer = new AuditWriter(store, events);
  const activity = new ActivityLog(store, () => 30);
  const fields = auditInvocation("tool.call", {
    name: "skill.read_file",
    arguments: { path: "references/private.md", content: "body-marker" },
  });
  events.emit("rpc.finished", { ...fields, outcome: "ok" });
  events.emit("rpc.denied", { ...fields, stage: "policy", outcome: "denied" });
  events.emit("rpc.finished", { method: "fs.read", methodClass: "read", outcome: "ok" });
  writer.flush();
  const server = createServer((req, res) => {
    void activity
      .export(res, req.url === "/csv" ? "csv" : "jsonl", { methodClass: "skill" }, events, "admin")
      .catch(() => res.destroy());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const page = activity.query({ methodClass: "skill", limit: 50 });
    assert.equal(page.rows.length, 2);
    for (const format of ["csv", "jsonl"]) {
      const text = await (await fetch(`http://127.0.0.1:${address.port}/${format}`)).text();
      assert.match(text, /skill.read_file/);
      assert.match(text, /denied/);
      assert.doesNotMatch(text, /fs\.read|private\.md|body-marker/);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    activity.close();
    writer.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("reference lookup is exact across live, cursor and exported activity",async()=>{
  const directory=mkdtempSync(join(tmpdir(),"reach-activity-ref-"));
  const store=new ConsoleStore(directory);
  const events=new GatewayEvents();
  const writer=new AuditWriter(store,events);
  const activity=new ActivityLog(store,()=>30);
  const operationRef="a".repeat(32), parentId="b".repeat(32);
  const server=createServer((req,res)=>{
    void activity.export(res,req.url==="/csv"?"csv":"jsonl",{reference:operationRef},events,"operator");
  });
  try {
    for(const key of ["1","2"]) events.emit("rpc.finished",{diagnosticId:key.repeat(32),operationRef,parentId,
      observation:"ok",execution:"unknown",diagnosticStage:"credential",nextAction:"credential_status",outcome:"error",
      hopRef: "private-marker", code: "private-marker\nFORGED_LOG"});
    events.emit("rpc.finished",{diagnosticId:"invalid-marker",outcome:"ok"});
    writer.flush();
    assert.equal(events.replay(0)[2].diagnosticId,undefined);
    assert.doesNotMatch(JSON.stringify(events.replay(0)), /private-marker|FORGED_LOG/);
    assert.equal(activity.query({reference:operationRef.slice(1)}).rows.length,0);
    assert.equal(activity.query({diagnosticId:"1".repeat(32)}).rows.length,1);
    const first=activity.query({parentId,limit:1});
    const second=activity.query({operationRef,cursor:first.cursor!,outcome:"not_ok"});
    assert.equal(second.rows.length,1);
    assert.equal(second.rows[0].diagnosticId,events.replay(0)[0].diagnosticId);
    server.listen(0,"127.0.0.1"); await once(server,"listening");
    const address=server.address(); assert.ok(address && typeof address==="object");
    for(const format of ["csv","jsonl"]) {
      const lines: string[]=(await (await fetch(`http://127.0.0.1:${address.port}/${format}`)).text()).trim().split("\n");
      assert.equal(lines.length,format==="csv"?3:2);
      assert.doesNotMatch(lines.join(""), /private-marker|FORGED_LOG/);
      assert.ok(lines.slice(-2).every(line => line.includes("UPSTREAM_ERROR")));
      assert.ok(lines.slice(-2).every(line=>line.includes(operationRef)&&line.includes("unknown")&&line.includes("credential_status")));
    }
  } finally { server.close();activity.close(); writer.close(); store.close();rmSync(directory,{recursive:true,force:true}); }
});
