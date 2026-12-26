const routes = new Set(["/engine/skills/sync", "/engine/skills/package", "/healthz", "/heartbeat", "/mcp", "/session/credential", "/session-wanted", "/session/open", "/session/status", "/session/renew", "/session/close", "/session/rpc", "/grants"]);
export { diagnosticCode } from "./mcp/rpc-diagnostics.js";

/** HTTP diagnostics describe the route, never a user-controlled URL or credential. */
export function diagnosticRoute(target: string | undefined): string {
  try {
    const path = new URL(target ?? "", "http://localhost").pathname;
    if (routes.has(path)) return path;
    if (path.startsWith("/api/console/")) return "/api/console/*";
    if (path.startsWith("/oauth/")) return "/oauth/*";
    if (path.startsWith("/.well-known/oauth-")) return "/.well-known/oauth-*";
    if (path === "/console" || path.startsWith("/console/")) return "/console/*";
  } catch { /* Invalid targets are not copied to logs. */ }
  return "/unknown";
}

export function diagnosticMethod(method: string | undefined): string {
  return method && ["GET", "POST", "PATCH", "PUT", "DELETE", "HEAD", "OPTIONS"].includes(method) ? method : "OTHER";
}

export function boundedMetadata(value: unknown, limit = 256): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.replace(/[\x00-\x1f\x7f-\x9f]/g, "").slice(0, limit);
}

import type { Server } from "node:http";

/** A startup error whose message is written by Reach and never contains configured values. */
export class ConfigurationError extends Error {
  override name = "ConfigurationError";
}


export function attachHttpDiagnostics(server: Server, logger: (line: string) => void = console.log): void {
  server.on("request", (request, response) => {
    const startedAt = Date.now();
    const path = diagnosticRoute(request.url);
    const method = diagnosticMethod(request.method);
    logger(JSON.stringify({ event: "http_request", method, path }));
    response.once("finish", () => logger(JSON.stringify({ event: "http_response", method, path,
      status: response.statusCode, durationMs: Date.now() - startedAt })));
  });
}
