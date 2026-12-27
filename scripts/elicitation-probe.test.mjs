import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { probe } from "./elicitation-probe.mjs";
import { RemoteMcpServer } from "../packages/reach-rpc/dist/mcp/remote-server.js";

test("synthetic prompt is absent from the production catalog", async () => {
  const output = [];
  const server = new RemoteMcpServer(new Map(), m => output.push(m), "2025-11-25", "fixture", undefined, undefined, () => true);
  for (const method of ["initialize", "notifications/initialized", "tools/list"])
    await server.receive({ jsonrpc: "2.0", method, id: 1 });
  assert.ok(output.at(-1).result.tools.length);
  assert.doesNotMatch(JSON.stringify(output), /probe_navigation/);
});

test("isolated probe accepts only a navigation decision", async t => {
  const events = [];
  const server = probe(event => events.push(event), 500).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  const post = body => fetch("http://127.0.0.1:" + server.address().port + "/mcp", {
    method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", ...body }),
  });
  const init = await post({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: { elicitation: { url: {} } } } });
  headers["mcp-session-id"] = init.headers.get("mcp-session-id");
  assert.equal((await init.json()).result.protocolVersion, "2025-11-25");
  assert.deepEqual(events, [{ offered: "2025-06-18", negotiated: "2025-11-25", url: true }]);
  headers["mcp-protocol-version"] = "2025-06-18";
  assert.equal((await post({ method: "notifications/initialized" })).status, 400);
  headers["mcp-protocol-version"] = "2025-11-25";
  assert.equal((await post({ method: "notifications/initialized" })).status, 202);
  for (const [action, content, expected = action] of [
    ["accept"], ["accept", {}], ["accept", null, "invalid"], ["accept", [], "invalid"],
    ["accept", { value: "synthetic" }, "invalid"], ["decline"], ["cancel"], ["timeout"],
  ]) {
    const response = await post({ id: 2, method: "tools/call", params: { name: "probe_navigation" } });
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    const prompt = JSON.parse((await reader.read()).value.slice(6));
    assert.equal(prompt.params.url, "https://example.com/");
    assert.equal(prompt.method, "elicitation/create");
    if (action !== "timeout") assert.equal((await post({ id: prompt.id, result: { action, content } })).status, 202);
    const final = JSON.parse((await reader.read()).value.slice(6));
    assert.equal(final.id, 2);
    assert.deepEqual(final.result.content, [{ type: "text", text: expected }]);
    assert.ok((await reader.read()).done);
  }
});
