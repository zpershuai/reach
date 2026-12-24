# Reach MCP connector

`@reach/grok-bot-mcp-connector` is a generic stdio MCP server that sends filesystem requests to a Reach Engine through its Gateway. Filesystem tools execute on the Engine; the connector reads its own optional private configuration file. See [installation instructions](../../docs/deploy/mcp.md) and the [deployment guide](../../docs/deploy/README.md).

Cloud clients can instead connect to the Gateway's authenticated Streamable HTTP `/mcp`. It exposes static underscore tools, registered devices and nonblocking connection/status calls. See the [Grok Bot plugin](../../grok-bot-plugin/README.md). The source core is shared under `reach-rpc/src/mcp`; the connector build copies compiled modules into its existing flat `dist`, so installed stdio paths and runtime dependencies stay compatible.

Every Engine installation automatically provisions a private Node.js runtime under `~/.reach/runtime/node` as an installation policy. The Rust Engine uses the private runtime for trusted workspace scripts when process execution is explicitly enabled. The generated MCP configuration uses its stable `bin/node` path; Gateway and MCP processes on that host can share it without a system Node installation. This is also described in the MCP initialization instructions and the `list_devices` tool description. Standalone clients can install the same runtime with `python3 scripts/install-node-runtime.py`.

By default it exposes the `local-engine` device at `http://127.0.0.1:8787`:

```sh
npm --prefix packages/grok-bot-mcp-connector run build
node packages/grok-bot-mcp-connector/dist/main.js
```

Set `REACH_MCP_DEVICES` to a JSON array of named Gateway targets when using other devices:

```sh
REACH_MCP_DEVICES='[{"id":"workstation-a","gatewayUrl":"http://127.0.0.1:8787"}]' \
  node packages/grok-bot-mcp-connector/dist/main.js
```

## Dynamic Path 2 (default)

The connector declares `capabilities.tools.listChanged: true`. Initially `tools/list` contains `list_devices`, `get_versions`, `pick_device`, and `list_workspaces`. Call `list_workspaces({deviceId})` to select the device, wait for readiness, and discover its advertised workspace names before file access. Selection emits `notifications/tools/list_changed`; a host that re-fetches `tools/list` receives `fs.read`, `fs.write`, `fs.edit`, `fs.list`, `fs.glob`, `fs.stat`, `fs.grep`, `process.run`, `process.status`, `process.logs`, `process.stop`, `process.list`, and `session.close` tools bound to that selected device. `pick_device` remains available for connecting without reading workspace metadata.

Starting with Connector 0.5.0, a selected device can also expose `skill.list`, `skill.get` and `skill.read_file`. Use Gateway 0.10.0 and Engine 0.4.0 or later. List authorized skills first, then pass the returned source, name and revision to each read. Static mode requires a device ID on each call. The Gateway checks permissions on every request. After an upgrade, restart the Connector and refresh the client's tool list.

Workspace discovery returns `{deviceId, status: "ready", workspaces, processWorkspaces}`. Use a name from `workspaces` for file operations and from `processWorkspaces` for execution; do not assume `default` exists. Older Engines without execution metadata return an empty execution list; missing workspace metadata returns `WORKSPACES_UNAVAILABLE`. HTTP discovery may first return `connecting` and `retryAfterMs`; poll `device_status`, then repeat `list_workspaces` once ready.

The connector opens and checks readiness through `/session/open` and `/session/status`, renews with `/session/renew` as a lease nears expiry, sends filesystem calls to `/session/rpc`, and closes with `/session/close`. `fs.write` and `fs.edit` first obtain a path- and method-scoped Gateway grant from `/grants`.

## Static Path 1 fallback

Some MCP hosts ignore `notifications/tools/list_changed`. Set `REACH_MCP_TOOL_MODE=static` for those hosts:

```sh
REACH_MCP_TOOL_MODE=static node packages/grok-bot-mcp-connector/dist/main.js
```

Static mode advertises the filesystem, process and `session.close` tools from startup. Each requires a `deviceId` argument and works without tool-list refresh support. Filesystem tools and `process.run` select that configured device and open or reuse its session before the call.

`process.status`, `process.logs`, `process.stop`, and `process.list` only access tasks owned by the currently selected device's session; they do not select another device or open a session. Without a matching owned session they return `PROCESS_NOT_FOUND`. `session.close` only closes the selected device's owned session; for another configured device it returns `closed: false` and `owned: false` without opening a connection.


## Session recovery and time budgets

The default readiness timeout is 150 seconds, covering the Engine's 120-second idle heartbeat interval plus connection setup. `REACH_MCP_READY_TIMEOUT_MS` and `REACH_MCP_READY_POLL_MS` override readiness polling. `REACH_MCP_REQUEST_TIMEOUT_MS` defaults to 35 seconds and bounds each HTTP request, including response-body reads. An unsuccessful readiness wait releases its own pending intent when the Gateway remains reachable.

The connector checks the selected session before each filesystem call. Idle sessions may naturally expire; a subsequent call opens a new session before sending RPC. Switching devices closes and drains the old session first. RPC, renew, and close carry the selected session id so stale state cannot act on a replacement session. A failed forwarded RPC is returned once without automatic replay. If cleanup also fails, the connector hides stale dynamic tools and retains the uncertain owner so a later selection drains it before opening another session. A request-scoped deadline error preserves a healthy selection. Stdio EOF closes the selected session after already-received requests finish.

An id returned by `/session/open` is bound immediately and later status must match it. Legacy Gateways that omit this id are supported by adopting the first id returned during acquisition, then enforcing that identity. Those Gateways lack intent ownership checks and require one controller; mixed-version operation cannot provide the newer Gateway's protection against concurrent controllers.

Known HTTP request rejections (invalid parameters, oversized payload, duplicate request id, or a full forwarding queue) return a tool error while keeping a healthy selection. A lost response, RPC timeout, or missing live session still triggers lifecycle cleanup. Neither path automatically retries the filesystem call.

For testing, install the shared compiler dependencies with `npm --prefix packages/reach-rpc ci --ignore-scripts`, then run `npm --prefix packages/grok-bot-mcp-connector test`. The build also builds the adjacent RPC package, which supplies the real Gateway integration fixture.
