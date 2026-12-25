// Gateway-bundled entry point. The standalone Connector retains its own catalog.
import { loadConfig } from "./config.js";
import { startStdioServer } from "./server.js";

try {
  startStdioServer(loadConfig());
} catch {
  process.stderr.write("reach-mcp: CONFIGURATION_INVALID\n");
  process.exitCode = 1;
}
