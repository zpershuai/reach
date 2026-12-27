import test from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { approvalCard, supportsApp } from "./approval-card.js";

test("only an explicit MCP Apps MIME type and canonical HTTPS console enable the card", () => {
  for (const mimeTypes of [undefined, null, {}, ["text/html"], "text/html;profile=mcp-app"])
    assert.equal(supportsApp({ extensions: { "io.modelcontextprotocol/ui": { mimeTypes } } }), false);
  for (const origin of [undefined, "http://example.com", "https://user@example.com", "https://example.com/redirect", "invalid"])
    assert.equal(approvalCard(origin), undefined);
});

test("card opens only the trusted inbox on a user click, never on render or after expiry", () => {
  const { text } = approvalCard("https://gateway.example.test")!;
  const sent: any[] = [];
  const parent = { postMessage: (m: unknown) => sent.push(m) };
  const nodes: Record<string, any> = {};
  let listener!: (event: object) => void;
  let now = 1000;
  class Clock extends Date { static now() { return now; } }
  runInNewContext(text.split("<script>")[1].split("</script>")[0], {
    parent, Date: Clock, navigator: { language: "en" },
    document: { documentElement: {}, querySelector: (s: string) => nodes[s] ??= {} },
    window: { addEventListener: (_: string, fn: typeof listener) => { listener = fn; } },
    setTimeout: () => 1, clearTimeout: () => {},
  });
  const send = (data: object, source: object = parent) => listener({ source, data: { jsonrpc: "2.0", ...data } });
  assert.equal(sent[0].method, "ui/initialize");
  send({ id: 1, result: {} }, {});
  assert.equal(sent.length, 1);
  send({ id: 1, result: {} });
  const params = { structuredContent: {
    approvalDelivery: "app", deviceId: "lab", expiresAt: 3000, url: "https://untrusted.example/",
  } };
  send({ method: "ui/notifications/tool-result", params });
  assert.equal(sent[1].method, "ui/notifications/initialized");
  assert.equal(sent.length, 2);
  assert.equal(nodes.button.hidden, false);
  nodes.button.onclick();
  assert.equal(sent[2].method, "ui/open-link");
  assert.equal(sent[2].params.url, "https://gateway.example.test/console/approvals");
  now = 3001;
  nodes.button.onclick();
  assert.equal(nodes.button.hidden, true);
  assert.equal(sent.length, 3);
});
