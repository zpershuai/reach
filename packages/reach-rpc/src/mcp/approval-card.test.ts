import test from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { approvalCard, supportsApp } from "./approval-card.js";
import { credentialReply } from "./credential.js";

test("only an explicit MCP Apps MIME type and canonical HTTPS console enable the card", () => {
  for (const mimeTypes of [undefined, null, {}, ["text/html"], "text/html;profile=mcp-app"])
    assert.equal(supportsApp({ extensions: { "io.modelcontextprotocol/ui": { mimeTypes } } }), false);
  for (const origin of [undefined, "http://example.com", "https://user@example.com", "https://example.com/redirect", "invalid"])
    assert.equal(approvalCard(origin), undefined);
});

function mount() {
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
  assert.equal(sent[1].method, "ui/notifications/initialized");
  return { sent, nodes, send, advance: (ms: number) => { now += ms; } };
}

test("card opens only the trusted inbox on a user click, never on render or after expiry", () => {
  const { sent, nodes, send, advance } = mount();
  const params = { structuredContent: {
    approvalDelivery: "app", deviceId: "lab", expiresAt: 3000, url: "https://untrusted.example/",
  } };
  send({ method: "ui/notifications/tool-result", params });
  assert.equal(sent.length, 2);
  assert.equal(nodes.button.hidden, false);
  nodes.button.onclick();
  assert.equal(sent[2].method, "ui/open-link");
  assert.equal(sent[2].params.url, "https://gateway.example.test/console/approvals");
  advance(2001);
  nodes.button.onclick();
  assert.equal(nodes.button.hidden, true);
  assert.equal(sent.length, 3);
});

test("a card discovered on a different session accepts the actual console or text-only app receipt", () => {
  const inbox = "https://gateway.example.test/console/approvals";
  const value = { authorizationId: "ab".repeat(32), state: "requested", expiresAt: 3000,
    approvalDelivery: "console", approvalsUrl: inbox };
  for (const device of [undefined, "lab"]) {
    const { sent, nodes, send } = mount();
    const { content } = credentialReply("request", { consumerId: "desktop", operation: "unlock" }, value, device);
    send({ method: "ui/notifications/tool-result", params: { content } });
    assert.equal(nodes.button.hidden, false);
    assert.equal(nodes.small.textContent, inbox);
    assert.doesNotMatch(nodes["#device"].textContent, /undefined/);
    assert.equal(sent.length, 2);
    nodes.button.onclick();
    assert.equal(sent[2].method, "ui/open-link");
    assert.deepEqual(Object.keys(sent[2].params), ["url"]);
    assert.equal(sent[2].params.url, inbox);
    send({ id: 2, result: { isError: true } });
    assert.match(nodes["#state"].textContent, /Copy the address/);
    assert.equal(sent.length, 3);
  }
});

test("a bad, expired or unrelated text receipt clears the card without navigating", () => {
  const inbox = "https://gateway.example.test/console/approvals";
  const good = { state: "requested", approvalDelivery: "console", approvalsUrl: inbox, expiresAt: 3000 };
  const { sent, nodes, send } = mount();
  const render = (value: unknown, isError = false) => send({ method: "ui/notifications/tool-result",
    params: { isError, content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] } });
  for (const bad of ["invalid", null, { ...good, expiresAt: 1000 }, { ...good, state: "expired" },
    { ...good, approvalDelivery: "elicitation" }, { ...good, approvalsUrl: inbox + "?x=1" },
    { ...good, approvalsUrl: "https://other.example/console/approvals" }, { status: "connecting" }, good]) {
    render(good);
    render(bad, bad === good);
    assert.equal(nodes.button.hidden, true);
    assert.equal(nodes.small.textContent, "");
    nodes.button.onclick();
    assert.equal(sent.length, 2);
  }
});
