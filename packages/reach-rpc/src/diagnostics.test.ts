import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { createGateway } from "./gateway.js";
import { attachHttpDiagnostics, diagnosticCode, diagnosticRoute } from "./diagnostics.js";
import { ConsoleStore } from "./console-api/store.js";
import { ClientAuthorization } from "./client-authorization.js";
import type { EngineApi } from "./mcp/in-process.js";
import { McpProtocol } from "./mcp/protocol.js";
import { Attempt, currentAttempt, engineErrorExecution, executions, recovery, reference } from "./mcp/rpc-diagnostics.js";
import { parseRequestEnvelope } from "./index.js";
import { SessionRpcForwarder } from "./gateway-forwarder.js";
import { GatewayEvents } from "./console-api/events.js";
import { GrantStore } from "./grants.js";
import type { EngineSessionState } from "./gateway-state.js";
import { HttpGatewayClient } from "./mcp/gateway.js";
import { loadConfig } from "./mcp/config.js";
import { GrantAwareInvoker } from "./mcp/invoker.js";
import { projectToolResult } from "./mcp/result.js";
import { AuditWriter } from "./console-api/audit.js";

test("HTTP diagnostics allow only known routes, excluding tokens, path segments and query strings", () => {
  for (const target of ["/private-credential?token=secret", "/private-credential", "http://user:secret@example.com/private-credential", "/%0aSECRET"]) assert.equal(diagnosticRoute(target), "/unknown");
  assert.equal(diagnosticRoute("/session/status?token=secret"), "/session/status");
  assert.equal(diagnosticRoute("/api/console/access-clients/secret-id"), "/api/console/*");
});

test("Gateway HTTP, lifecycle and audit keep payloads and upstream error echoes out of diagnostics", async () => {
  const directory = mkdtempSync(join(tmpdir(), "reach-diagnostic-boundary-"));
  const logs: string[] = [];
  const controller = "c".repeat(48), engineToken = "e".repeat(48);
  const sentinels = ["private-credential-sentinel", "private-body-sentinel", "private-args-sentinel", "private-output-sentinel"];
  const gateway = createGateway({ logger: line => logs.push(line), sessionRpcTimeoutMs: 1500,
    authentication: { controllerToken: controller, engineToken, engineId: "engine-a" },
    console: { dataDir: directory, publicOrigin: "https://gateway.example.com", setupToken: sentinels[0], trustedProxies: [], retentionDays: 30 } });
  attachHttpDiagnostics(gateway, line => logs.push(line));
  gateway.listen(0, "127.0.0.1"); await once(gateway, "listening");
  const address = gateway.address(); assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  const post = (path: string, body: unknown, token = controller) => fetch(base + path, { method: "POST", headers: { authorization: `Bearer ${token}`, cookie: sentinels[0], "content-type": "application/json" }, body: JSON.stringify(body) });
  let socket: WebSocket | undefined;
  try {
    await post(`/unknown/${sentinels[0]}?token=${sentinels[0]}`, { content: sentinels[1] });
    await post(`/session/open?token=${sentinels[0]}`, {});
    const lease = await (await post("/heartbeat", { device: { id: "engine-a" } }, engineToken)).json() as any;
    socket = new WebSocket(`${base.replace("http:", "ws:")}${lease.endpoint}?token=${lease.token}`);
    await once(socket, "open");
    socket.on("message", data => {
      const request = JSON.parse(data.toString());
      if (request.type !== "request" || request.params.path === "timeout") return;
      socket!.send(JSON.stringify({ type: request.params.path === "echo" ? "error" : "response", requestId: request.requestId,
        ...(request.params.path === "echo" ? { error: { code: sentinels[0] + "\nFORGED_LOG" } } : { result: { content: sentinels[1], revision: "a".repeat(64) } }) }));
    });
    socket.send(JSON.stringify({ type: "session.ready", protocol: "reach-rpc", version: "1.0", sessionId: lease.sessionId, engineId: "engine-a", workspaces: ["docs"], methods: ["fs.read"] }));
    for (let n = 0; n < 100 && (await (await post("/session/status", {})).json() as any).status !== "ready"; n++) await delay(5);
    for (const path of ["echo", "ok", "timeout"]) {
      const res = await post("/session/rpc", { requestId: `diagnostic-${path}`, method: "fs.read", params: { workspace: "docs", path, args: [sentinels[2]] } });
      const id = res.headers.get("x-reach-diagnostic-id");
      assert.match(id!, /^[0-9a-f]{32}$/);
      assert.doesNotMatch(JSON.stringify([...res.headers]), /sentinel|FORGED_LOG/);
      if (path === "echo") assert.equal(res.headers.get("x-reach-diagnostic-code"), "UPSTREAM_ERROR");
      assert.ok(logs.some(line => line.includes(id!) && line.includes("hopRef")));
      assert.equal(res.headers.get("x-reach-diagnostic-stage"),path==="timeout"?"reply":path==="echo"?"engine":null);
      const response = await res.json() as any;
      if (path === "ok") assert.equal(response.result.content, sentinels[1], "authorized payload remains application data");
    }
    gateway.events!.emit("rpc.denied", { caller: { type: "controller", label: "forged\n" + "x".repeat(1000), verified: false, principalId: "controller" },
      method: "fs.read", path: "x\n" + "y".repeat(10000), code: sentinels[0],
      ...({ content: sentinels[1], args: [sentinels[2]], output: sentinels[3], authorization: sentinels[0] } as any) });
    gateway.audit!.flush();
    const store = new ConsoleStore(directory);
    try {
      const rows = store.db.prepare("SELECT * FROM activity").all();
      const audit = JSON.stringify(rows);
      for (const sentinel of [...sentinels, controller, engineToken, lease.token]) assert.ok(!audit.includes(sentinel) && !logs.join("\n").includes(sentinel));
      assert.ok(rows.some(row => row.principal_id === "controller"));
      assert.ok(rows.some(row => row.code === "UPSTREAM_ERROR"));
      assert.ok(rows.every(row => !String(row.client_label ?? "").includes("\n") && String(row.path ?? "").length <= 1024));
      assert.ok(logs.every(line => line.length < 512 && !line.includes("\n")));
    } finally { store.close(); }
  } finally {
    socket?.terminate(); await new Promise<void>(resolve => gateway.close(() => resolve())); rmSync(directory, { recursive: true, force: true });
  }
});

test("every error code the Engine can put on the wire survives audit diagnostics", () => {
  const sources = new URL("../../../crates/reach-rpc/src/", import.meta.url);
  const files = readdirSync(sources, { recursive: true, encoding: "utf8" }).filter(name => name.endsWith(".rs") && !name.endsWith("tests.rs"));
  const emitted = new Set<string>();
  for (const name of files) {
    const text = readFileSync(new URL(name, sources), "utf8").split("#[cfg(test)]")[0]!;
    for (const pattern of [/(?:Filesystem|Tool)Error::new\("([A-Z][A-Z0-9_]+)"\)/g, /"code": "([A-Z][A-Z0-9_]+)"/g, /pub const ([A-Z][A-Z0-9_]+): &str = "\1";/g, /Err\("(INTERNAL_ERROR)"\.into\(\)\)/g]) {
      for (const match of text.matchAll(pattern)) emitted.add(match[1]!);
    }
  }
  for (const code of ["FILE_EXISTS", "TOO_MANY_REQUESTS", "INTERNAL_ERROR"]) assert.ok(emitted.has(code), `scanner must find ${code}`);
  for (const code of emitted) assert.equal(diagnosticCode(code), code, `${code} must not be rewritten to UPSTREAM_ERROR`);
  assert.equal(diagnosticCode("A free-form upstream message"), "UPSTREAM_ERROR");
});


test("public evidence is a closed projection and recovery never replays an effect", () => {
  const a = new Attempt(() => { throw Error("offline"); });
  a.operationRef = "a".repeat(32);
  a.method = "fs.write";
  for (const execution of executions) {
    const d = a.record("forged", "reply", execution);
    assert.equal(d.code, "UPSTREAM_ERROR");
    assert.equal(d.execution, execution);
    assert.ok(!("operationRef" in d));
    assert.notEqual(d.nextAction, "retry_read");
  }
  a.log("response");
  assert.equal(a.record("DEADLINE_EXCEEDED", "dispatch", "not_sent").nextAction, "inspect");
  assert.equal(a.record("DEADLINE_EXCEEDED", "reply", "unknown").nextAction, "reread");
  for (const [method, expected] of Object.entries({"fs.read":"retry_read","process.run":"process_status",
    "process.stop":"process_status","credential.request":"inspect","credential.invoke":"credential_status","forged":"inspect"}))
    assert.equal(recovery(method,"reply","unknown","DEADLINE_EXCEEDED"),expected);
  assert.equal(reference("bad"), undefined);
});

test("optional diagnostic hint shares the Engine fixture", () => {
  const {request, hopRef} = JSON.parse(readFileSync(new URL("../../../fixtures/rpc-diagnostic.json",import.meta.url),"utf8"));
  assert.equal(reference(parseRequestEnvelope(request).diagnosticNonce), hopRef);
  for (const diagnosticNonce of [null, undefined, false, "a".repeat(33)]) {
    const parsed = parseRequestEnvelope({...request, diagnosticNonce});
    assert.equal(parsed.diagnosticNonce,undefined);
    assert.equal(parsed.deadlineAt,request.deadlineAt);
  }
});


test("preflight produces one terminal event, transport loss remains uncertain", async () => {
  const events = new GatewayEvents();
  let sends = 0;
  const socket = {readyState:1,send(_:string,callback:(e:Error)=>void){
    sends++;
    if (sends===1) throw Error("private");
    queueMicrotask(()=>callback(Error("private")));
  }};
  const state = {liveSession:{socket,sessionId:"test",ready:true}} as unknown as EngineSessionState;
  const f = new SessionRpcForwarder(state,new GrantStore(Date.now),Date.now,5000,events);
  const rpc = async (requestId:string,extra={})=> {
    const a = new Attempt(()=>{throw Error("logger unavailable");});
    const before=events.replay(0).length;
    await a.run(()=>f.executeRpc({requestId,method:"fs.read",params:{workspace:"docs",path:"file"},...extra},Date.now()));
    const rows = events.replay(0).slice(before);
    assert.equal(rows.length,a.attempted?2:1);
    assert.equal(rows.at(-1)?.diagnosticId,a.id);
    return a.evidence!;
  };
  assert.equal((await rpc("invalid",{params:null})).code,"INVALID_PARAMS");
  assert.equal((await rpc("expired",{deadlineAt:new Date(0).toISOString()})).execution,"not_sent");
  assert.equal((await rpc("large",{params:{workspace:"docs",path:"x".repeat(1048576)}})).code,"REQUEST_TOO_LARGE");
  assert.equal(sends,0);
  assert.equal((await rpc("sync")).execution,"unknown");
  assert.equal((await rpc("sync")).code,"DUPLICATE_REQUEST_ID");
  assert.equal((await rpc("async")).execution,"unknown");
  assert.equal(sends,2);
  assert.equal(f.pendingRpcs.size,0);
});

test("controller refusal retains client and gateway references without console", async () => {
  const logs:string[]=[];
  const gateway=createGateway({logger:line=>logs.push(line)});
  gateway.listen(0,"127.0.0.1");
  await once(gateway,"listening");
  try {
    const address=gateway.address();
    assert.ok(address && typeof address==="object");
    const nonce="1".repeat(32);
    const res=await fetch(`http://127.0.0.1:${address.port}/session/rpc`,{method:"POST",headers:{"X-Reach-Client-Nonce":nonce},body:JSON.stringify({requestId:"test",method:"fs.read",params:{}})});
    assert.equal(res.status,409);
    assert.equal(res.headers.get("x-reach-diagnostic-execution"),"not_sent");
    assert.ok(logs.some(line=>line.includes(res.headers.get("x-reach-diagnostic-id")!) && line.includes(reference(nonce,"client")!)));
    assert.ok(!logs.join("").includes(nonce));
  } finally { gateway.close(); }
});

test("hard deadline and sibling disconnect keep distinct dispositions",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const events=new GatewayEvents();
  let sends=0;
  const socket={readyState:1,send(){sends++;}};
  const state={liveSession:{socket,ready:true,sessionId:"owned"},closeLiveSession(){ f.clearPendingRpcs("session closed"); }} as unknown as EngineSessionState;
  const f=new SessionRpcForwarder(state,new GrantStore(()=>1000),()=>1000,50,events);
  const submit=(i:number)=>new Attempt(()=>{}).run(()=>f.executeRpc({requestId:String(i),method:"fs.read",params:{}},1000));
  const jobs=Array.from({length:16},(_,i)=>submit(i));
  assert.equal((await submit(16)).statusCode,503);
  assert.equal(sends,16);
  t.mock.timers.tick(51);
  await Promise.all(jobs);
  const final=events.replay(0).filter(e=>e.type==="rpc.finished");
  assert.equal(final.length,17);
  assert.equal(final.filter(e=>e.code==="DEADLINE_EXCEEDED").length,1);
  assert.equal(final.filter(e=>e.code==="TRANSPORT_LOST").length,15);
  assert.equal(new Set(final.map(e=>e.diagnosticId)).size,17);
});

test("stdio maps old, malformed, dropped and confirmed controller failures safely",async()=>{
  const config=loadConfig({});
  for(const mode of ["legacy","malformed","dropped","confirmed"]) {
    const logs:string[]=[];
    const a=new Attempt(line=>logs.push(line));
    a.method="fs.write";
    const gateway=new HttpGatewayClient(config.devices[0],100,5,async (url,init)=>{
      if (url.includes("/grants")) return Response.json({grantId:"example"});
      assert.ok(new Headers(init?.headers).has("x-reach-client-nonce"));
      if(mode==="dropped")throw Error("private-marker");
      const h=new Headers();
      if(mode !== "legacy") {
        h.set("x-reach-diagnostic-id","a".repeat(32));
        h.set("x-reach-diagnostic-code","DEADLINE_EXCEEDED");
        h.set("x-reach-diagnostic-stage",mode==="malformed"?"private-marker":"dispatch");
        h.set("x-reach-diagnostic-execution","not_sent");
      }
      return Response.json({type:"error",error:{code:"DEADLINE_EXCEEDED"}},{headers:h});
    });
    const invoker=new GrantAwareInvoker(async()=>{},()=>false);
    const result=await a.run(()=>invoker.call(gateway,a.method,{workspace:"docs",path:"file"})).catch(()=>({isError:true,content:[{text:"private-marker"}]}));
    const projected=projectToolResult(a,result,{});
    assert.equal(a.evidence?.execution,mode==="confirmed"?"not_sent":"unknown");
    assert.doesNotMatch(JSON.stringify([logs,projected]),/private-marker/);
    assert.ok(logs.some(l=>l.includes("clientRef")));
  }
});

test("a close poll timeout retains the attempted control and recovery", async () => {
  const a = new Attempt(() => {});
  a.method = "session.close";
  const id = "b".repeat(32);
  const gateway = new HttpGatewayClient(loadConfig({}).devices[0], 100, 5, async url => {
    if (url.endsWith("/session/close")) {
      return Response.json({}, { headers: { "x-reach-diagnostic-id": id } });
    }
    return Response.json({ status: "closing", sessionId: "owned" });
  }, 25);
  await assert.rejects(a.run(() => gateway.close()));
  assert.deepEqual(a.evidence, {
    diagnosticId: id, code: "DEADLINE_EXCEEDED", stage: "session", execution: "unknown", nextAction: "check_session",
  });
});

test("diagnostic nonce is omitted when the original envelope exactly fills the frame", async () => {
  let frame = "";
  const socket = { readyState: 1, send(text: string, callback: (error: Error) => void) {
    frame = text;
    callback(new Error("disconnected"));
  }};
  const state = { liveSession: { socket, sessionId: "owned", ready: true } } as unknown as EngineSessionState;
  const f = new SessionRpcForwarder(state, new GrantStore(Date.now), Date.now, 5000);
  const envelope = {
    requestId: "limit", type: "request", protocol: "reach-rpc", version: "1.0",
    sessionId: "owned", deadlineAt: new Date(Date.now() + 5000).toISOString(),
    method: "fs.read", params: { path: "" },
  };
  const attempt = new Attempt(() => {});
  envelope.params.path = "x".repeat(1024 * 1024 - Buffer.byteLength(JSON.stringify(envelope)));
  await assert.rejects(f.forwardToEngine(envelope, false, undefined, attempt));
  assert.equal(Buffer.byteLength(frame), 1024 * 1024);
  assert.equal(JSON.parse(frame).diagnosticNonce, undefined);
  assert.equal(attempt.hopRef, undefined);
});

test("forged errors cannot inject MCP records even when the audit sink is unavailable", async () => {
  const marker = "private-marker\nFORGED_LOG";
  const events = new GatewayEvents();
  const logs: string[] = [];
  const directory = mkdtempSync(join(tmpdir(), "reach-diagnostic-failed-audit-"));
  const store = new ConsoleStore(directory);
  const writer = new AuditWriter(store, events, line => logs.push(line), () => { throw Error(marker); });
  try {
    for (const method of ["credential.invoke", "fs.write", "skill.get"]) {
      const attempt = new Attempt(line => logs.push(line));
      attempt.method = method;
      attempt.attempted = true;
      attempt.record("VAULT_INVALID_RECEIPT", "reply", "unknown");
      const projected = attempt.run(() => {
        events.emit("rpc.finished", { outcome: "error", code: marker });
        return projectToolResult(attempt, { isError: true, content: [{ text: "VAULT_INVALID_RECEIPT: " + marker }] }, {});
      });
      assert.doesNotMatch(JSON.stringify(projected), /private-marker|FORGED_LOG|VAULT_/);
      assert.equal(attempt.evidence?.code, "UPSTREAM_ERROR");
      writer.flush();
    }
    assert.equal(writer.storageHealth, false);
    assert.equal(writer.dropped, 3);
    assert.doesNotMatch(JSON.stringify([events.replay(0), logs]), /private-marker|FORGED_LOG/);
    assert.ok(logs.every(line => !line.includes("\n")));
  } finally {
    writer.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("authorization supersedes a withheld Engine reply once, with or without console events", async () => {
  for (const events of [undefined, new GatewayEvents()]) {
    const logs: string[] = [];
    const auth = new ClientAuthorization(undefined, "controller", undefined, events, line => logs.push(line));
    const principal = auth.authenticate("Bearer controller", true)!;
    let sessionId: string | undefined;
    const ok = { statusCode: 200, payload: {} };
    const raw: EngineApi = {
      status: () => ({ status: sessionId ? "ready" : "none", engineVersion: "1", sessionId, methods: ["skill.list"] }),
      open: id => { sessionId = id; return ok; },
      close: () => ok, grant: () => ok, renew: () => ok,
      rpc: async () => {
        const attempt = currentAttempt()!;
        attempt.attempted = true;
        attempt.record(undefined, "engine", "succeeded");
        attempt.publish = () => { throw Error("must not publish the withheld success"); };
        return { statusCode: 200, payload: { result: { invalid: "private-marker" } } };
      },
    };
    try {
      const api = auth.bind("engine-a", raw, principal.id);
      await auth.run(principal, async () => {
        api.open("owned");
        await api.rpc({ requestId: "bad-result", method: "skill.list", params: {} });
        await api.rpc({ requestId: "hidden", method: "skill.get", params: {
          name: "example", source: "managed", revision: "a".repeat(64),
        } });
      });
      const records = logs.map(line => JSON.parse(line)).filter(row => row.event === "terminal");
      assert.deepEqual(records.map(row => [row.observation, row.execution, row.code]), [
        ["denied", "unknown", "INVALID_PARAMS"], ["denied", "rejected", "SKILL_NOT_FOUND"],
      ]);
      if (events) assert.deepEqual(events.replay(0).map(e => e.requestId), ["bad-result", "hidden"]);
      assert.doesNotMatch(logs.join(""), /private-marker/);
    } finally { auth.close(); }
  }
});

test("controller validation failures keep their local cause", async () => {
  const gateway = createGateway({logger: () => {}});
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  try {
    const address = gateway.address();
    assert.ok(address && typeof address === "object");
    for (const path of ["/grants", "/session/open", "/session/rpc"]) {
      const response: Response = await fetch(`http://127.0.0.1:${address.port}${path}`, { method: "POST", body: "[]" });
      assert.equal(response.status, 400);
      assert.equal(response.headers.get("x-reach-diagnostic-code"), "INVALID_PARAMS");
    }
  } finally { gateway.close(); }
});

test("confirmed refusals are distinct from uncertain mutations even on legacy replies", () => {
  for (const code of ["FILE_EXISTS", "FILE_TOO_LARGE", "INVALID_UTF8", "WORKSPACE_ACCESS_DENIED",
    "OLD_STRING_NOT_FOUND", "OLD_STRING_NOT_UNIQUE", "REVISION_CONFLICT", "FILE_NOT_FOUND"]) {
    assert.equal(engineErrorExecution("fs.edit", code), "rejected");
  }
  for (const code of ["PROCESS_EXECUTION_DISABLED", "PROCESS_LIMIT_EXCEEDED", "LAUNCH_ID_CONFLICT",
    "PROCESS_UNSUPPORTED", "PROCESS_NOT_FOUND", "METHOD_NOT_FOUND", "TOOL_NOT_FOUND"]) {
    assert.equal(engineErrorExecution("process.run", code), "rejected");
  }
  assert.equal(engineErrorExecution("process.run", "RUNTIME_UNAVAILABLE"), "failed");
  for (const method of ["fs.write", "fs.edit", "process.run", "process.stop"]) {
    for (const code of ["PROCESS_CLEANUP_FAILED", "INTERNAL_ERROR", "DEADLINE_EXCEEDED", "RESPONSE_TOO_LARGE", "custom"]) {
      assert.equal(engineErrorExecution(method, code), "unknown");
    }
  }
  assert.equal(recovery("fs.read", "engine", "unknown", "SESSION_CLOSED"), "inspect");
});

test("stdio keeps session control delivery uncertain and rejects contradictory credential headers", async () => {
  for (const action of ["open", "renew", "status", "credential"]) {
    const attempt = new Attempt(() => {});
    const gateway = new HttpGatewayClient(loadConfig({}).devices[0], 100, 5, async url => {
      if (url.endsWith("/session/" + action)) {
        if (action !== "credential") throw Error("network unavailable");
        return Response.json({error:"PERMISSION_DENIED"}, {headers:{
          "x-reach-diagnostic-id": "a".repeat(32), "x-reach-diagnostic-code": "CREDENTIAL_NOT_FOUND",
          "x-reach-diagnostic-stage": "policy", "x-reach-diagnostic-execution": "rejected",
        }});
      }
      return Response.json({sessionId:"owned", status: "ready"});
    });
    if (action === "credential") {
      await gateway.openAndWait();
      await attempt.run(() => gateway.credential("status", {}));
      assert.notEqual(attempt.evidence?.code, "CREDENTIAL_NOT_FOUND");
      continue;
    }
    await assert.rejects(attempt.run(() => action === "open" ? gateway.openAndWait() :
      action === "renew" ? gateway.renew() : gateway.status()));
    assert.equal(attempt.evidence?.code, "TRANSPORT_LOST");
    assert.equal(attempt.evidence.execution, action === "status" ? "not_sent" : "unknown");
  }
});

test("protocol errors never reuse successful evidence or disclose exception text", async () => {
  for (const attempted of [true, false]) {
    const a = new Attempt(() => {});
    const replies: Record<string, unknown>[] = [];
    const protocol = new McpProtocol(reply => replies.push(reply), () => [], async () => {
      a.attempted = attempted;
      if (attempted) a.record(undefined, "engine", "succeeded");
      throw Error("private-marker");
    });
    await a.run(() => protocol.receive({jsonrpc:"2.0", id:1, method:"initialize"}));
    await a.run(() => protocol.receive({jsonrpc:"2.0", id:2, method:"tools/call",params:{name:"fs.write"}}));
    assert.equal(a.evidence?.code, "INTERNAL_ERROR");
    assert.equal(a.evidence.execution, attempted ? "unknown" : "not_sent");
    assert.doesNotMatch(JSON.stringify(replies), /private-marker/);
  }
});
