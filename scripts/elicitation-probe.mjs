// Isolated client qualification only. No Gateway, Engine, tokens or user input.
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

const version = "2025-11-25";
const tool = {
  name: "probe_navigation",
  description: "Test a consent prompt for Example Domain. No information is requested.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};
const object = v => !!v && typeof v === "object" && !Array.isArray(v);

export function probe(report = console.log, budget = 25000) {
  const sessions = new Map();
  return createServer(async (req, res) => {
    const end = (status, body) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    if (req.url !== "/mcp" || req.method !== "POST") return end(405);
    if (req.headers.origin || req.headers.authorization) return end(403);
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        if ((size += chunk.length) > 65536) return end(413);
        chunks.push(chunk);
      }
      const { id, jsonrpc, method, params, result, error } = JSON.parse(Buffer.concat(chunks));
      if (jsonrpc !== "2.0") return end(400);
      const reply = result => end(200, { jsonrpc, id, result });
      if (method === "initialize") {
        const url = object(params.capabilities?.elicitation?.url);
        const key = randomUUID();
        if (sessions.size >= 32) return end(429);
        sessions.set(key, { url });
        setTimeout(() => sessions.delete(key), 300000).unref();
        res.setHeader("mcp-session-id", key);
        const offered = ["2025-03-26", "2025-06-18", version].includes(params.protocolVersion) ? params.protocolVersion : "other";
        report({ offered, negotiated: version, url });
        return reply({ protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: "navigation-probe", version: "1" } });
      }
      const session = sessions.get(req.headers["mcp-session-id"]);
      if (!session) return end(404);
      if (req.headers["mcp-protocol-version"] !== version) return end(400);
      if (method === "notifications/initialized") return end(202);
      if (method === "tools/list") return reply({ tools: [tool] });
      if (method === "ping") return reply({});
      if (method === undefined && id && id === session.pending?.id) {
        const decision = !error && ["accept", "decline", "cancel"].includes(result?.action) &&
          (result.content === undefined || (object(result.content) && Object.keys(result.content).length === 0))
          ? result.action : "invalid";
        end(202);
        return session.pending.finish(decision);
      }
      if (method !== "tools/call" || params.name !== tool.name || Object.keys(params.arguments ?? {}).length) return end(400);
      if (!session.url || session.pending) return reply({ isError: true, content: [{ type: "text", text: "unavailable" }] });
      const start = Date.now();
      const requestId = randomUUID();
      const finish = decision => {
        if (session.pending?.id !== requestId) return;
        clearTimeout(timer);
        delete session.pending;
        report({ decision, elapsedMs: Date.now() - start });
        if (!res.destroyed) res.end("data: " + JSON.stringify({ jsonrpc, id, result: { content: [{ type: "text", text: decision }] } }) + "\n\n");
      };
      const timer = setTimeout(() => finish("timeout"), budget);
      session.pending = { id: requestId, finish };
      res.once("close", () => finish("closed"));
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store, no-transform", "x-accel-buffering": "no" });
      res.write("data: " + JSON.stringify({ jsonrpc, id: requestId, method: "elicitation/create", params: {
        mode: "url", elicitationId: randomUUID(), message: "Open Example Domain for a navigation test?", url: "https://example.com/",
      } }) + "\n\n");
    } catch {
      if (!res.headersSent) end(400);
      else res.destroy();
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = probe();
  server.listen(Number(process.argv[2] ?? 0), "127.0.0.1", () => console.log("http://127.0.0.1:" + server.address().port + "/mcp"));
}
