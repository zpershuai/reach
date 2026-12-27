import assert from "node:assert/strict";
import { once, EventEmitter } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { test, type TestContext } from "node:test";
import { navigation, UrlExchange } from "./elicitation.js";
import { createMcpHttpHandler } from "./http.js";
import type { EngineApi } from "./in-process.js";

const version = "2025-11-25";
const headers = { authorization: "Bearer fixture", "content-type": "application/json", accept: "application/json, text/event-stream" };

async function fixture(t: TestContext, budget = 2500) {
  let valid = true;
  let sessionId: string | undefined;
  const decisions: boolean[] = [];
  const api: EngineApi = {
    status: () => ({ status: sessionId ? "ready" : "none", sessionId, engineVersion: null }),
    open(id: string) { sessionId = id; return { statusCode: 200, payload: {} }; },
    close() { sessionId = undefined; return { statusCode: 200, payload: {} }; },
    credentials: {
      allowed: () => true,
      async call() {
        const ask = navigation.getStore();
        if (ask) decisions.push(await ask("https://example.com/", Date.now() + budget, () => valid));
        return { error: "CREDENTIAL_UNAVAILABLE" };
      },
    },
    renew() { throw Error(); },
    grant() { throw Error(); },
    rpc() { throw Error(); },
  };
  const handler = createMcpHttpHandler(new Map([["engine-a", api]]), undefined, {
    oauth: { verify: auth => auth && auth.startsWith("Bearer ") ? { id: auth.slice(7) } : undefined, challenge: () => "" },
    maxQueue: 1, responseTimeoutMs: budget,
  });
  const server = createServer(handler.handle).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port + "/mcp";
  t.after(() => { handler.shutdown(); server.closeAllConnections(); server.close(); });
  async function client() {
    const h: Record<string,string> = { ...headers };
    const post = (body: unknown, extra = {}) => fetch(url, { method: "POST", headers: { ...h, ...extra }, body: JSON.stringify(body) });
    const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
      protocolVersion: version, capabilities: { elicitation: { url: {} } }, clientInfo: { name: "fixture", version: "1" },
    } });
    h["mcp-session-id"] = init.headers.get("mcp-session-id")!;
    h["mcp-protocol-version"] = version;
    await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    const start = async () => {
      const res = await post({ jsonrpc: "2.0", id: 42, method: "tools/call", params: {
        name: "credential_request", arguments: { deviceId: "engine-a", consumerId: "desktop", operation: "unlock", target: "lab" },
      } });
      assert.equal(res.headers.get("content-type"), "text/event-stream");
      assert.match(res.headers.get("cache-control")!, /no-store/);
      const reader = res.body!.getReader();
      const frame = async () => {
        let s = "";
        while (!s.endsWith("\n\n")) {
          const part = await reader.read();
          assert.ok(!part.done);
          s += Buffer.from(part.value).toString();
        }
        return JSON.parse(s.slice(6));
      };
      const prompt = await frame();
      assert.equal(prompt.method, "elicitation/create");
      assert.equal(prompt.params.mode, "url");
      assert.notEqual(prompt.id, prompt.params.elicitationId);
      assert.notEqual(prompt.id, 42);
      const reply = { jsonrpc: "2.0", id: prompt.id, result: { action: "accept", content: {} } };
      const finish = async () => {
        const last = await frame();
        assert.equal(last.id, 42);
        assert.doesNotMatch(JSON.stringify(last), /example.com|sentinel/);
        assert.ok((await reader.read()).done);
      };
      return { reply, finish, reader };
    };
    return { post, start, get: () => fetch(url, { headers: h }), retire: () => fetch(url, { method: "DELETE", headers: h }) };
  }
  return { client, decisions, revoke() { valid = false; }, shutdown: handler.shutdown };
}

test("POST prompt and GET notifications remain independent, even with a full queue", async t => {
  const f = await fixture(t);
  const c = await f.client();
  const get = await c.get();
  const reader = get.body!.getReader();
  assert.match(Buffer.from((await reader.read()).value!).toString(), /list_changed/);
  const { reply, finish } = await c.start();
  await reader.cancel();
  assert.equal((await c.post({ jsonrpc: "2.0", id: 5, method: "tools/list" })).status, 429);
  const ping = { jsonrpc: "2.0", id: 5, method: "ping" };
  assert.deepEqual(await (await c.post(ping)).json(), { jsonrpc: "2.0", id: 5, result: {} });
  for (const body of [{ ...reply, error: {} }, { ...reply, method: "ping" }, [reply], { ...reply, id: "wrong" }])
    assert.ok([400,429].includes((await c.post(body)).status));
  assert.equal((await c.post(reply, { origin: "https://untrusted.example" })).status, 403);
  assert.equal((await c.post(reply, { authorization: "Bearer other" })).status, 404);
  assert.equal((await c.post(reply, { authorization: "" })).status, 401);
  assert.equal((await c.post(reply, { "mcp-protocol-version": "2025-06-18" })).status, 400);
  assert.equal((await c.post({ ...reply, large: "a".repeat(65536) })).status, 413);
  const ack = await c.post(reply);
  assert.equal(ack.status, 202);
  assert.equal(await ack.text(), "");
  await finish();
  assert.equal((await c.post(reply)).status, 400);
  assert.deepEqual(f.decisions, [true]);
  assert.equal((await c.post({ jsonrpc: "2.0", method: "ping", id: 7 })).headers.get("content-type"), "application/json");
});

test("cancellation interrupts only the matching pending tool call and rejects late accept", async t => {
  const f = await fixture(t);
  const a = await f.client(), b = await f.client();
  const first = await a.start(), second = await b.start();
  const cancel = (requestId: unknown) => ({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } });
  for (const id of [first.reply.id, "42", 41]) assert.equal((await a.post(cancel(id))).status, 202);
  assert.deepEqual(f.decisions, []);
  assert.equal((await a.post({ ...cancel(42), id: 7 })).status, 400);
  const ack = await a.post(cancel(42));
  assert.equal(ack.status, 202);
  assert.equal(await ack.text(), "");
  await first.finish();
  assert.deepEqual(f.decisions, [false]);
  assert.equal((await a.post(first.reply)).status, 400);
  assert.equal((await b.post(second.reply)).status, 202);
  await second.finish();
  assert.deepEqual(f.decisions, [false, true]);
});

test("equal caller IDs in shared ownership cannot cross sessions", async t => {
  const f = await fixture(t);
  const a = await f.client(), b = await f.client();
  const first = await a.start(), second = await b.start();
  assert.notEqual(first.reply.id, second.reply.id);
  assert.equal((await b.post(first.reply)).status, 400);
  await b.post({ ...second.reply, result: { action: "decline" } });
  await second.finish();
  await a.post(first.reply);
  await first.finish();
  assert.deepEqual(f.decisions, [false, true]);
});

test("URL decisions reject input and never echo untrusted payloads", async t => {
  const f = await fixture(t);
  const c = await f.client();
  for (const content of [null, 0, "", [], { field: "sentinel" }, undefined]) {
    const { reply, finish } = await c.start();
    assert.equal((await c.post({ ...reply, result: { action: "accept", content } })).status, 202);
    await finish();
    assert.equal(f.decisions.at(-1), content === undefined);
  }
  const { reply, finish } = await c.start();
  await c.post({ jsonrpc: "2.0", id: reply.id, error: { code: -32603, message: "sentinel" } });
  await finish();
  assert.equal(f.decisions.at(-1), false);
});

for (const cause of ["timeout", "disconnect", "revoke", "retire", "shutdown"]) {
  test("pending POST terminates on " + cause, async t => {
    const f = await fixture(t, cause === "timeout" ? 250 : 3000);
    const c = await f.client();
    const { reader, reply, finish } = await c.start();
    if (cause === "disconnect") {
      await reader.cancel();
      for (let n = 0; !f.decisions.length && n < 100; n++) await new Promise(resolve => setTimeout(resolve, 5));
    } else {
      if (cause === "retire") await c.retire();
      if (cause === "revoke") f.revoke();
      if (cause === "shutdown") f.shutdown();
      await finish();
    }
    assert.deepEqual(f.decisions, [false]);
    assert.ok((await c.post(reply)).status >= 400);
  });
}

test("a stalled writer cannot keep a navigation waiter alive", async () => {
  let destroyed = false;
  const output = Object.assign(new EventEmitter(), {
    writableLength: 1024 * 1024, writeHead() {}, destroy() { destroyed = true; },
  });
  const exchange = new UrlExchange(output as unknown as ServerResponse, 1);
  assert.equal(await exchange.ask("https://example.com/", Date.now() + 1000, () => true), false);
  assert.equal(destroyed, true);
  assert.equal(output.listenerCount("close"), 0);
});
