# Reach protocol and runtime reference

Detailed behavior of the Gateway control API, the Engine Runtime and the `reach-rpc/1.0` session protocol. For an overview and quick start, see the [README](../../README.md).

## Components

The optional [Gateway console](../deploy/console.md) provides owner administration, device enrollment, live routing topology and metadata-only activity audit at `/console/`. Enable persistent storage with `REACH_DATA_DIR` and configure `REACH_PUBLIC_ORIGIN` before public binding.

MCP, Engine and Gateway have independent release versions, exposed through `--version`, Gateway health/session status and the MCP `get_versions` tool. See [component versions and upgrades](../deploy/versions.md).

Each Engine installation automatically installs a pinned, checksum-verified Node.js runtime under `~/.reach/runtime/node` for Gateway and MCP processes on that host. The Rust Engine uses this runtime for trusted workspace scripts when process execution is explicitly enabled; filesystem-only operation remains independent of Node. The generated MCP configuration uses its stable `bin/node` path. After building, `sh scripts/start-gateway.sh` starts a local Gateway with this runtime. It can also be installed independently with `python3 scripts/install-node-runtime.py`. See [runtime installation and execution boundaries](../deploy/node-runtime.md).

**Model B topology:** the Gateway is the single Agent-facing control plane; a long-running Engine Runtime on the device owns the workspace and executes `fs.*` RPC and opt-in trusted `process.*` tasks. Local development uses loopback (`127.0.0.1`) with two processes.

## Two-process loopback deployment

Terminal 1 — start the Gateway (default `127.0.0.1:8787`):

```bash
cd packages/reach-rpc
npm run gateway
```

Terminal 2 — start the Engine Runtime (heartbeats the Gateway; default workspace `~/.reach/workspace`):

```bash
cargo run -p reach-rpc --bin engine -- http://127.0.0.1:8787
```

Optional Engine configuration (environment variables):

```bash
REACH_ENGINE_ID=reach-engine            # non-empty Engine identifier advertised in session.ready
REACH_WORKSPACE_ROOTS=default:/srv/reach,fixture:/tmp/fixture
REACH_CONNECTION_TIMEOUT_SECS=15        # bound on session setup/readiness
REACH_RPC_DEADLINE_SECS=30              # default per-request deadline
REACH_LEASE_SECS=300                    # Engine-side lease ceiling
REACH_IDLE_SECS=300                     # session inactivity bound
REACH_ROTATION_SECS=28800               # continuous connection max age (8h)
```

The Engine accepts exactly one configured Gateway origin: plaintext HTTP on loopback for local development, or verified HTTPS/WSS with `REACH_ENGINE_TOKEN` for remote deployment. A second origin, invalid scheme, invalid timeout, or empty Engine identifier fails fast before any heartbeat.

## Agent session lifecycle

One Agent controls one interactive Engine session through the Gateway. The session is a renewable lease: the Agent  **opens** it, **renews** it before its lease expires, and **closes** it when done. The Engine independently enforces its own bounds (`lease expiry`, `idle` timeout, `rotation`) as a fail-safe.

During an active session each peer independently sends a WebSocket Ping every 15 seconds. The peer answers incoming Ping even while awaiting its own Pong. Only a matching Pong satisfies that probe. The 10-second wait restarts when the Engine makes progress draining earlier output or the Gateway receives more of a pending reply. Probe failure starts disconnect cleanup and backoff. The Engine resumes HTTP heartbeat after cleanup. Control frames do not count as tool activity, renew leases, confirm RPCs or extend idle, execution or rotation deadlines.

The Gateway probes immediately on credential reply timeout unless a probe is outstanding. A silent connection normally fails within 25 seconds plus scheduling delay. When closing starts, a separate 10-second limit bounds the wait even if the peer answers Ping. A forced disconnect leaves remote cleanup unconfirmed. A replacement requires a fresh Agent open and a new session.

Terminal 3 — open a session, wait for readiness, drive RPC, renew, and close:

```bash
# Open a session (one session at a time).
curl -sS -X POST http://127.0.0.1:8787/session/open \
  -H 'content-type: application/json' --data '{}'
# {"wanted":true,"status":"wanted","sessionId":"..."}

# Wait until the Engine connects and the Gateway logs "Reach session ready".

curl -sS http://127.0.0.1:8787/session/status
# {"wanted":false,"status":"ready","sessionId":"...","leaseExpiresAt":"...","closureReason":null}

curl -sS -X POST http://127.0.0.1:8787/session/rpc \
  -H 'content-type: application/json' \
  --data '{"requestId":"r1","method":"fs.read","params":{"workspace":"default","path":"notes/today.txt","maxLines":20}}'

# Mutation requires a Gateway-issued grant (validated before forward),
# which the Engine's Authorizer trusts on the bound session.
curl -sS -X POST http://127.0.0.1:8787/grants \
  -H 'content-type: application/json' \
  --data '{"workspace":"default","path":"notes/today.txt","methods":["fs.write"]}'
# {"grantId":"...","expiresAt":"..."}

curl -sS -X POST http://127.0.0.1:8787/session/rpc \
  -H 'content-type: application/json' \
  --data '{"requestId":"w1","method":"fs.write","params":{"workspace":"default","path":"notes/today.txt","content":"hi","mode":"overwrite"},"permission":{"grantId":"<grantId>"}}'

# Renew before the lease expires (advised every ~60s for a 5-minute lease).
curl -sS -X POST http://127.0.0.1:8787/session/renew \
  -H 'content-type: application/json' --data '{}'
# {"sessionId":"...","leaseExpiresAt":"..."}

# Close the session (the normal success path).
curl -sS -X POST http://127.0.0.1:8787/session/close \
  -H 'content-type: application/json' --data '{}'
```

Control API summary:

| Endpoint | Method | Meaning |
| --- | --- | --- |
| `POST /session/open` | — | Request the selected Engine session |
| `GET /session/status` | — | Session state (`none`, `wanted`, `pending`, `connecting`, `ready`, `closing`) plus lease expiry and last closure reason |
| `POST /session/renew` | — | Extend the live session lease (bounded by Gateway/Engine policy) |
| `POST /session/close` | — | Request fast close; stops new RPC once draining begins |
| `POST /session/rpc` | — | Forward one data-plane request to the ready Engine |
| `POST /heartbeat` | — | Engine lease acquisition / idle polling |
| `POST /grants` | — | Issue scoped filesystem or process grants |
| `GET /healthz` | — | Gateway health and release version |
| `POST /mcp`, `DELETE /mcp` | — | Streamable HTTP MCP requests and session cleanup |

## Engine Runtime behavior

- While no session is wanted the Engine posts a heartbeat every **120s** by default; configure `REACH_HEARTBEAT_INTERVAL_SECS` on the **Gateway** to adjust its returned interval (the Engine follows `intervalSeconds`). Once a session is wanted, the next heartbeat returns interval **5** and a one-time session lease: `endpoint`, `token`, `sessionId`, and an absolute `leaseExpiresAt`. The token is single-use and expires after 30 seconds.
- The lease `endpoint` is a Gateway-relative path (`/session`); the Engine resolves it against its **configured** Gateway origin and refuses a lease that points anywhere else.
- After opening the WebSocket the Engine sends `session.ready` (protocol/version, Engine id, workspace names, supported methods). The Gateway forwards no data-plane request until it has seen a valid `ready`.
- A ready Engine may send `session.ready` again on the same `sessionId` and authenticated `engineId`. Gateway replaces `workspaces`, `processWorkspaces`, `workspaceGenerations` and `methods`, publishes `session.state`, and preserves pending RPCs. Mismatched bindings return `INVALID_PARAMS` without changing metadata.
- Optional `workspaceGenerations` maps non-empty workspace names to non-empty opaque identity tokens. A token stays stable while the canonical root stays the same and changes on repoint or removal followed by re-addition. Gateway revokes mutation and execution grants on removal or generation change, and execution grants when process access is disabled. If either ready message lacks generations, only removal can identify a changed workspace. Process control grants bind only to the original processId and remain until expiry; the Engine terminates affected owned processes. Older ready messages without this field remain valid; protocol version stays `1.0`.

Example (the shared `fixtures/session.ready.json` contract fixture; `futureField` demonstrates forward compatibility):

```json
{
  "type": "session.ready",
  "protocol": "reach-rpc",
  "version": "1.0",
  "sessionId": "session-1",
  "engineId": "reach-engine",
  "workspaces": [
    "default",
    "fixture"
  ],
  "methods": [
    "fs.read",
    "fs.list",
    "fs.stat",
    "fs.write",
    "fs.edit",
    "fs.glob",
    "fs.grep"
  ],
  "futureField": true,
  "workspaceGenerations": {
    "default": "generation-default",
    "fixture": "generation-fixture"
  }
}
```

- Tools execute serially on one worker while the Runtime continues receiving close/renew control messages. Close, lease expiry, rotation, or the hard RPC execution timeout sets a cooperative cancellation flag, drops queued work, drains the worker, and then releases the session. An atomic mutation already past its commit boundary may finish.
- The Engine is the executor and never originates data-plane `request` envelopes to the Gateway. It replies to each request with a matching `response` or `error`.
- On Agent close, lease expiry, idle timeout, rotation, or transport failure the Engine emits `session.closed` with a machine-readable reason, drains, and returns to heartbeat. A session is never resumed with its cursors or pending work.

### Runtime policy defaults

| Bound | Default |
| --- | --- |
| Connection setup / readiness | 15 s |
| RPC deadline | 30 s |
| Session lease (renewable) | 5 min |
| Idle (no RPC, renewal, or control) | 5 min |
| Continuous connection rotation | 8 h |

These are Engine **hard maxima**: both the initial lease and every renewal are capped by the Engine policy. Plaintext HTTP origins and their resolved addresses must be loopback; remote connections use verified TLS.

### Closure reasons

| Reason | Meaning |
| --- | --- |
| `agent_requested` | Agent/Gateway requested close |
| `session_complete` | Legacy `session.complete` translates to a close |
| `lease_expired` | No valid renewal before the lease expired |
| `idle_timeout` | No activity within the idle bound |
| `rotation` | Continuous connection reached the max age |
| `disconnected` | Transport closed unexpectedly |
| `shutdown` | Engine is shutting down and drains session-owned work |
| `connection_failed` / `policy_error` / `rpc_timeout` | Setup or policy failures |

## Session control protocol

The Gateway↔Engine WebSocket carries control messages and data-plane envelopes:

- Control: `session.ready`, `session.renew`, `session.close`, `session.closed` (each carries a non-empty `sessionId`; `renew` includes an absolute `leaseExpiresAt`; `close`/`closed` include a reason).
- Data plane: `request` / `response` / `error` with the `reach-rpc/1.0` envelope.

`tool.call { name, arguments }` is accepted only as a **single-level** compatibility adapter: it is canonicalized to a direct method before authorization and Tool dispatch. Nested, malformed, or depth-exhausted `tool.call` is rejected as `INVALID_PARAMS` and never reaches a Tool.

## Gateway hardening

HTTP JSON bodies are limited to 64 KiB and WebSocket text messages to 1 MiB. On `POST /session/rpc`, controllers may omit `type`, `protocol`, `version`, and `sessionId`; the Gateway fills `request`, `reach-rpc`, `1.0`, and the live session id before validating the request. Explicitly supplied fields must still be valid, and a supplied `sessionId` must match the live session. Every request forwarded to the Engine is a complete `reach-rpc/1.0` envelope. Write grants are validated before forward (issuance, path scope, method scope, expiry) and cannot be bypassed by nesting `tool.call`.

The Engine bounds serialized responses to the same 1 MiB, including JSON escaping and the request-id envelope. An oversized result returns `RESPONSE_TOO_LARGE` and keeps the session usable; reduce `fs.read` line ranges when possible. A single oversized line requires another means of retrieval. Edits check their final UTF-8 size before allocation. Atomic overwrite/edit preserves ordinary file permission bits; new files default to 0600, and special permission bits are cleared. Grant paths preserve filename whitespace exactly.

## Multiple Engines and remote MCP

One Gateway can manage multiple registered Engines, each with its own credential, session, lease, grants and RPC state. Controller requests select an Engine with `?engineId=...`; requests without it target the default Engine. MCP device entries use `engineId` to route through a shared Gateway. See [OpenWrt and multi-device deployment](../deploy/openwrt.md).

Remote MCP clients connect to the same Gateway's HTTPS `/mcp` using an explicitly scoped delegated/OAuth credential, or a trusted global Owner token. The endpoint exposes static underscore filesystem and process tools, discovers registered Engines and returns promptly while idle devices connect. HTTP MCP sessions have identity-bound ownership, bounded requests, and DELETE/idle cleanup. Desktop stdio clients remain supported. See [MCP installation](../deploy/mcp.md) and the [Grok Bot plugin](../../grok-bot-plugin/README.md).


## Diagnosing one failed operation

Both MCP transports return a five-field diagnostic in tool result metadata. JSON-RPC errors use the same object in `error.data`. A valid status receipt stays in the original content even when it reports failure or uncertainty. An example of `result._meta["reach/diagnostic"]` for a write is

```json
{"diagnosticId":"0123456789abcdef0123456789abcdef","code":"DEADLINE_EXCEEDED","stage":"reply","execution":"unknown","nextAction":"reread"}
```

| Observation | Execution | Next step |
| --- | --- | --- |
| Expired before dispatch | not_sent | Check budget and session |
| Validation, grant or duplicate refusal | rejected | Correct the request. A duplicate cannot resolve its predecessor |
| Active work | pending | Observe the same operation |
| Confirmed result | succeeded or failed | Use the operation result |
| Missing valid reply after handoff, including an ambiguous Engine deadline | unknown | Check state before further action |

Start with the reference in the error or `X-Reach-Diagnostic-Id`. Controller failure headers include `X-Reach-Diagnostic-Code`, `X-Reach-Diagnostic-Stage` and `X-Reach-Diagnostic-Execution`. Find the matching Gateway dispatch line, then search the Engine logs for its hopRef. For example the synthetic nonce in `fixtures/rpc-diagnostic.json` yields `ebbf52fef2c0d3a152e684f1a6790fa0`. If stdio loses the HTTP response, follow the local reference on stderr to clientRef, then find the same clientRef in Gateway ingress logs. This unverified hint cannot authorize a request.

Each outgoing Gateway envelope can include a fresh 32-character lowercase hex `diagnosticNonce`. The hopRef is the first 32 lowercase hex digits of SHA-256 over ASCII `reach-hop-v1/` followed by the nonce text. The stdio header `X-Reach-Client-Nonce` uses the same construction with `reach-client-v1/` for clientRef. Keep raw hints, wire IDs and payloads out of service logs. Neither hint affects request identity, signatures or permissions. Ignore malformed hints and omit the envelope hint if needed to fit the existing limit. Older peers can omit all metadata. A missing trace cannot establish non-execution.

For a loopback rehearsal, build the debug Engine with `cargo build --locked --bin engine` and the Gateway with `npm run build --prefix packages/reach-rpc`. Run `node packages/reach-rpc/test-rpc-diagnostics.mjs` to compare pre-send expiry, Engine expiry and a dropped write reply on HTTP and stdio. Pass the path to a previously built checkout as the sole argument to also check mixed versions. The fixture uses temporary workspaces and synthetic content.

## RPC deadlines and retry behavior

The Gateway stamps each forwarded request with optional RFC3339 `deadlineAt`, bounded by its RPC timeout and any earlier caller deadline. That deadline includes Gateway processing and Engine queue time. The Engine converts the remaining budget to a monotonic deadline and caps it by Runtime and Tool policy; validation never restarts the budget. An expired queued write does not execute. A shorter caller or Tool deadline returns `DEADLINE_EXCEEDED` without discarding unrelated queued work; the Gateway forwarding timeout and Engine hard execution bound still close unresponsive sessions. Pending RPCs and running Tools count as activity, even if an idle timeout is shorter than the execution bound.

Cancellation is cooperative. A filesystem syscall already in progress, or an atomic write past its commit boundary, may finish even if the caller receives a timeout. A successful write Tool result retains its revision and is sent before teardown when the transport is still available; a committed write is not relabeled as a cancellation failure. A timeout is not proof that a write was rolled back. The MCP connector never automatically retries a forwarded RPC. Inspect the file revision before deciding whether to issue a new mutation.

Request-ID deduplication remembers the latest 65,536 IDs per connection. The Gateway retains the latest 4,096 uncertain IDs across session closure, including its own timeouts, Engine deadline/session-closed errors, and forwarded requests whose reply was lost on disconnect. These bounded, in-memory windows do not provide durable exactly-once execution after eviction or a process restart.

`POST /session/open` accepts an optional caller-selected `sessionId` and returns the intent id before the Engine connects. Retrying the same wanted/pending id preserves its token and lease; a different supplied id returns HTTP 409. `/session/renew` and `/session/close` accept an optional `sessionId`; a supplied id must match the pending or live session. Omitting it retains the legacy single-session API and repeated opens preserve the existing pending intent.

## Filesystem and lifecycle bounds

The Rust Engine uses no-follow, descriptor-relative access for reads, stats, directory enumeration, searches, and mutations on Unix. Reads reject non-regular targets without blocking on FIFOs and enforce the 8 MiB limit while reading, including files that grow after opening. Platforms without these primitives fail closed. Directory snapshots are bounded to 10,000 entries and traversal to 128 directory levels (`DIRECTORY_TOO_LARGE` / `DIRECTORY_TOO_DEEP`). Only unfinished queries use the 32 cursor slots. A new paginated query at capacity replaces the oldest snapshot. Its previous cursor returns `INVALID_CURSOR`. Single-page results do not evict cursors.

Runtime events use a 1,024-entry FIFO buffer. `drain_events()` consumes it. The production loop emits structured events as JSON and human-readable lifecycle messages to stdout, consuming the buffer after each outer Runtime step; active-session overflow evicts the oldest events.

## Validation

Install tools with `npm ci --ignore-scripts` and RPC dependencies with `npm --prefix packages/reach-rpc ci --ignore-scripts`, then run `bash scripts/verify.sh`. The script gates pinned OpenSpec 1.14.1 strict validation, installer failure/rollback tests, Rust formatting/tests, TypeScript Gateway/MCP tests including real Engine integration, shared fixtures, and standalone MCP distribution smoke. CI runs on Linux and macOS with Node 24 and stable Rust. A separate Linux x86_64 job runs `bash scripts/verify-packaging.sh` to build the Gateway container and static Engine, compare two OpenWrt bundles, and execute bundled Node and its child in an isolated container. It requires Docker, musl-tools and the Rust musl target. See [deployment validation](../deploy/deployment-checklist.md) for platform gaps. Filesystem behavior and glob fixtures are tested directly on the Rust Engine. TypeScript tests cover the wire contract and Gateway integration.

Trusted script tools are `process.run`, `process.status`, `process.logs`, `process.stop`, and `process.list`. Dynamic stdio exposes them after device selection; HTTP uses underscore names with `deviceId`. See [process execution and recovery](../deploy/processes.md).

## Legacy compatibility

These paths exist only for older Agents and are scheduled for removal; new integrations should not use them.

### `/session-wanted`

`POST /session-wanted` with `{"wanted":true}` / `{"wanted":false}` remains a legacy alias for open/close.

### Short-job completion

`session.complete` and the `job.done` close signal previously defined the ordinary success path of a session. They are retained **only** for compatibility during migration:

- A `session.complete` request is answered `{ok:true}` and translated to an Engine-requested close (`session.closed` with reason `session_complete`).
- The Gateway also still accepts a legacy `job.done` message and treats it as a close.

New Agents must use explicit session control (`/session/open`, `/session/renew`, `/session/close`) and renewal. The compatibility path will be removed after Gateway/Engine/Agent integration tests rely on explicit control.

## Client policy and identity

REST, HTTP MCP and Connector calls share the Gateway's authenticated-principal facade. Owner tokens remain global; delegated and newly approved OAuth clients have explicit Engine/workspace permissions. Read maps to fs.read/list/stat/glob/grep, write to fs.write/edit, and execute to all process methods. Permissions are independent. Unknown or hidden Engine IDs return the same 404; cross-principal MCP session IDs return 404. Scoped discovery filters Engine/workspace/method/version/process metadata.

Session and task ownership use the authenticated principal, not caller labels or wire identity fields. File, execution and control grants bind principal, Engine and policy revision as well as their original scope/TTL. Issuance and forwarding both recheck current policy; nested tool.call is invalid. Grant issuance denial is HTTP 403, authenticated RPC policy denial is PERMISSION_DENIED, and invalid/expired/revoked credentials return 401. MCP reports ordinary tool failures through tool errors.

Rotation, revocation, delegated expiry and policy changes synchronously block old authority, revoke grants and drain owned sessions/tasks; expiry does not wait for another request. OAuth refresh preserves the same principal and current policy. Cleanup failures retain ownership for retry. Automatic MCP grants do not represent human approval. A write already forwarded to the Engine may cross its atomic commit boundary before revocation; read back revisions before retrying uncertain writes. Script execution has the Engine account's OS privileges and is not an OS sandbox.

See [client access](../deploy/client-access.md) for the management API, exact error shapes, legacy-global review and rollback procedure. No Engine wire-protocol change is needed for Gateway client policy.

## Device skills

The shared [example package, keys, report and plan](../../fixtures/skills.json) uses the reach-rpc/1.0 envelope. Enabled Engines advertise `skill.list` (empty params, ordered summaries in `skills`), `skill.get` (source, name and revision, returns that key plus manifest `content` and relative `references`) and `skill.read_file` (add `path`, returns key, path and content). All parameters are strict. Rediscover after `REVISION_CONFLICT`. Hidden or missing entries return `SKILL_NOT_FOUND`. Missing methods mean `SKILLS_UNAVAILABLE`.

A package contains up to 16 UTF-8 path/content pairs totaling 32 KiB of text. Sort by path bytes, hash each path then content, each prefixed by its unsigned 32-bit big-endian byte length, with SHA-256. Encode the digest in lowercase hex. The manifest and references share one revision.

Engines use their own bearer on the configured origin. POST `/engine/skills/sync` with the fixture report shape (local/managed switches, up to 32 summaries per source, applied generation, errors and last sequence, initially zero). The plan returns the next sequence, target generation and up to 32 operations. A null revision explicitly removes a target. Apply only the named operations. A local-only Engine may acknowledge a removal-only plan without accessing a managed directory. The Gateway releases those targets and defers any disk cleanup until management resumes. Removal batches can precede installations in the same generation, so always check the returned targets. Missing revision is invalid. On 409 use the returned sequence to resubmit the current report. POST `/engine/skills/package` with generation, name and revision to receive `{"files":[...]}`. Verify before activation and report the applied generation only after success. Errors are LOCAL_INVALID, MANAGED_INVALID, INSTALL_FAILED or MANAGED_DISABLED. Sync and package bodies are limited to 64 KiB encoded. A failed request never instructs deletion.

## Credential Vault

This optional extension uses internal methods on a ready, owned session. The public RPC interface rejects direct and wrapped calls. No existing grant authorizes use. Each request needs explicit scope assignment and fresh approval by the designated console admin. See [key ownership and rotation](../../SECURITY.md#credential-vault-trust-boundary).

1. The Gateway first signs a scoped `credential.prepare` probe with an empty payload. The vault returns the authorization ID and a fresh connection epoch without reserving a slot. The Gateway signs a second prepare covering that epoch. The epoch cannot cross a connection or service restart. The device checks local enrollment and reserves a short-lived challenge. The Gateway checks the independently pinned recipient fingerprint before presenting the approval form.
2. The trusted UI encrypts input for that Consumer or selects a matching protected reference. The Gateway checks current policy, identity and the immutable decision before signing `credential.deposit`. Acknowledgment releases an opaque handle to the requester.
3. The Gateway signs a distinct `credential.invoke` only for a live owner and matching handle. Both Engine and vault verify the signature, command, scope, session and deadline. The authenticated Consumer must win a single atomic claim before delivery. A fresh transport request ID cannot renew it.
4. Use `credential.status` for bounded outcomes and `credential.revoke` to invalidate unclaimed authority. Revocation and claim share a serialization point on the device. A lost response can mean an unknown outcome. Neither cancellation nor expiry undoes a completed claim.

If a forwarded deposit reaches the local reply deadline (at most five seconds), the Gateway can send one signed, empty-payload `credential.status` with a fresh RPC ID on the original session. It has at most two additional seconds within the original lease and use window. Public status remains `depositing` until a valid matching grant or failure. A Pong cannot grant authority. Explicit errors and late replies never promote an uncertain result. An inconclusive check withholds the handle and triggers best-effort revocation.

Session loss, key or registration replacement, policy withdrawal and restart invalidate live authorizations. Re-enroll changed keys through the local operator and update console pins independently. A saved record requires its own explicit retention decision and fresh authorization for each use. Revoke it locally to block outstanding references and schedule secure deletion.

### Credential encoding v1

Use RFC 9180 base mode with DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, AES-256-GCM and UTF-8 info `reach-vault-v1`. Encode the 32-byte encapsulated key followed by the ciphertext including its 16-byte tag as lowercase hex. Input is 1–4096 UTF-8 bytes. A reuse payload is instead a 32-byte opaque record generation in lowercase hex. The second prepare carries the 32-byte epoch as lowercase hex. Other commands carry the empty string.

Associated data is the compact UTF-8 JSON array below with the named values substituted. String identifiers are printable non-space ASCII up to 128 bytes, targets up to 512 bytes. Times are Unix milliseconds and all numbers are unsigned safe integers. IDs for authorization, revision, recipient key and active challenge are 32 bytes each in lowercase hex. The key ID is SHA-256 of the raw recipient public key.

```text
["reach-vault-v1",engineId,sessionId,principalId,policyRevision,approverId,authorizationId,consumerId,revision,keyId,operation,target,expiresAt,challenge,mode,useUntil,retainUntil]
```

Use Ed25519 with a 32-byte pinned raw Gateway public key. Sign compact UTF-8 JSON of the array containing the method, the associated data as a JSON string, and lowercase hex SHA-256 of the ASCII payload. Use lowercase hex for the 64-byte signature. See the [synthetic vector](../../fixtures/credential-envelope.json), generated with `node scripts/credential-vector.mjs`.

### Linux local enrollment v1

Provision a disposable Linux test instance with three distinct unprivileged service accounts. Reserve one UID per additional Consumer. Keep keys and browser profiles private to the designated account. Give the Engine and Consumers access to the vault socket through a dedicated group. The socket directory must belong to the vault UID, mode 0750, below root-owned directories. The vault holds a private lock file beside its socket for the lifetime of the listener. Leave this file in place across restarts. Keep the registry and executables root-owned with no group or other write access, no symlinks and no set-ID bits. Use a standalone executable with protected libraries. Validate the digest on installation and on claim. The operator is responsible for protecting the installed dependency tree and running only the enrolled application under its dedicated account.

Example registry template for an isolated synthetic test. Replace paths, numeric UIDs and placeholders locally. Use raw 32-byte public keys encoded as 64 lowercase hex characters, an SHA-256 executable revision and distinct keys for messaging and recipient encryption.

```json
{
  "version": 1,
  "engineId": "engine-a",
  "engineUid": 12001,
  "vaultUid": 12002,
  "socket": "/run/reach-example/vault.sock",
  "gatewayKey": "<gateway-public-key>",
  "consumers": [{
    "consumerId": "synthetic",
    "uid": 12003,
    "executable": "/opt/reach-example/synthetic",
    "revision": "<executable-sha256>",
    "recipient": "<recipient-public-key>",
    "proofKey": "<consumer-proof-public-key>",
    "operation": "login",
    "target": "https://login.example.test/"
  }]
}
```

Exchange compact JSON over a Unix stream socket with a four-byte unsigned big-endian length (1–16384 bytes). Verify Linux peer credentials on both ends. Engine requests carry `method` and `command`. The Consumer signs the ASCII string `reach-consumer-v1:<fresh-32-byte-hex-challenge>:<revision>` with its enrolled Ed25519 proof key. Reject a different UID, duplicate identity, changed executable or replayed proof. This separate local enrollment requires no change to the Engine binary.

Build the standalone test adapter with `cargo build --locked -p reach-consumer --bin reach-synthetic`. As the isolated adapter account, run `reach-synthetic --generate "$KEY_FILE"` in a private directory. Put only its public output in the operator-managed registry. Start `reach-vault "$REGISTRY"` as the vault account with a fresh runtime directory and a shared socket group, set `REACH_VAULT_REGISTRY` to that registry for the Engine, and run `reach-synthetic "$REGISTRY" "$KEY_FILE"` as the adapter. The synthetic adapter accepts only the fixed synthetic value and example target in the test. Never provision a real password for this adapter.

After installing the repository dependencies, run `bash scripts/test-credential-linux.sh` on Linux with a compatible `REACH_TEST_IMAGE` and Docker. It stages only the required test files and executes with container networking disabled. The test checks unprivileged roles, a signed deposit, rejected impersonation, a successful receipt and refusal of a second invocation.

### Private retention on Linux

Use a dedicated Consumer account with an encrypted GNOME login keyring and Secret Service. Install secret-tool, gdbus and timeout in /usr/bin. Set DBUS_SESSION_BUS_ADDRESS to a single unix:path socket under an owner-only directory for that account. Keep the private key in an absolute, canonical 0700 directory on a durable local filesystem. Use one directory per Consumer. Never share the Engine session bus, profile or home directory. Unlock the encrypted collection privately before starting the Consumer. Do not configure a passwordless keyring.

An authenticated poll sends availability and a bounded list of opaque scope hashes, generations and deadlines to the local vault after the proof. The Gateway receives at most one matching generation. Only the private review shows the choice to reuse. A new review defaults to one use. Selecting save sets a one-hour deadline. A successful save replaces the previous matching generation even if login subsequently fails. A failed save prevents login. Reuse requires a new approval, an unlocked store and the same authority, principal, policy revision, approver, device, adapter revision, recipient, operation and target.

To remove all records of one Consumer, stop new approvals, cancel pending requests and stop that adapter. As its protected account with the same bus, run `reach-credential-remove "$PRIVATE_DIR"` with the directory containing its key. Check for exit status zero. The local index at generations.json contains no credential data. It persists invalidations before deletion. If removal is unconfirmed, keep the directory intact, restore access to the original keyring and rerun the command. Normal polls also retry deletion and expire old entries. For cleanup when the browser is idle, schedule a periodic owner-only run of `reach-credential-remove --expired "$PRIVATE_DIR"` in the same protected session. Never restore a stale index. Finish removal before retiring a profile, changing keys or rolling back. An operation that already claimed its credential may finish.

Run `bash scripts/test-credential-store.sh` for a temporary isolated keyring. The container suite requires matching Ubuntu userspace and the same system packages on the build host. It stages the packaged tools and linked libraries without copying a home directory.

### Chrome form Consumer on Linux

This optional adapter supports a dedicated, trusted HTTPS site with a preselected account. Use Chrome for Testing or a Chrome build that supports unpacked extensions and Linux Native Messaging. Run a current, sandboxed browser under its own protected account. Require an isolated display session, a private home and profile, no browser sync, password saving, remote debugging, additional extensions or workspace access. Never use a personal profile. The browser and approved site can see the password. Keep browser data private and treat the resulting session as sensitive.

1. Choose an operator-controlled HTTPS DNS origin ending in a slash, without a port or path. Build with `REACH_LOGIN_ORIGIN=https://login.example.test/ cargo build --locked --release -p reach-consumer --bins`. The example origin is the default. The extension is embedded in the host, so a change requires a new revision and enrollment.
2. Install reach-browser as /opt/reach/reach-browser, owned by root with mode 0755. As the operator, create /etc/reach and run `/opt/reach/reach-browser --package /etc/reach/extension` into a new directory. Keep all files and ancestors root-owned and non-writable by other users. Use a root-owned browser registry at /etc/reach/browser.json following the earlier example. Set consumerId to browser, operation to login, executable to the installed host, target to the compiled origin and revision to the host's SHA-256 digest.
3. As the dedicated account create 0700 directories under the private home for .config/reach, .config/reach-chrome, .config/reach-chrome/Default and .config/reach-chrome/NativeMessagingHosts. Run `/opt/reach/reach-browser --generate "$HOME/.config/reach/keys"` and have the operator enroll the two public values in the registry. Copy org.reach.private_login.json from the package into NativeMessagingHosts. Leave its single allowed extension origin unchanged. In a **new** profile initialize Default/Preferences with `{"credentials_enable_service":false,"profile":{"password_manager_enabled":false}}`. Run `/opt/reach/reach-browser --check` as this account.
4. Configure the Engine and vault to use this registry. Use an authenticated private session bus as above for retention. As the browser account launch the root-installed chrome executable with `--user-data-dir="$HOME/.config/reach-chrome" --load-extension=/etc/reach/extension --disable-extensions-except=/etc/reach/extension` and the target URL. Keep exactly one matching tab open and focused. Only enable the assignment after verifying the fingerprint. A failed form check requires a fresh request.

The top-level login document at / must contain exactly one visible password field in a single form with id reach-login, method POST, action /session, default URL encoding, and no other controls, target, frames or base element. The input must have name password and autocomplete="off". Use a simple document without shadow trees or a controlling service worker. Polling pauses while the document is unfocused. Avoid redirects. The only accepted response is a direct HTTP 200 at /session with exactly one `<meta name="reach-login" content="authenticated">` on genuine success. The extension restricts top-level and nested frame POST destinations in this dedicated profile. It never returns the browser session to Reach. No general form automation, desktop login or MFA bypass is supported.

For a synthetic rehearsal run `node scripts/test-credential-form.mjs` and `REACH_TEST_BROWSER=1 bash scripts/test-credential-linux.sh`. Supply REACH_TEST_CHROME_DIR for a different packaged browser directory. The offline disposable container uses a generated fixture certificate and disables the inner Chrome sandbox for that isolated test only. Do not copy its flags into deployment. To uninstall, withdraw assignments, cancel outstanding approvals, close Chrome and complete local record deletion. Remove the registration and native manifest, retire the dedicated keys, profile and extension files, and restart the affected isolated services with the updated registry.
