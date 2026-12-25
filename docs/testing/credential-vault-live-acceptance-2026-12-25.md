# Credential Vault live acceptance report — 2026-12-25

**Overall verdict: FAIL (release acceptance not met).** The live end-to-end flow achieved **0/6 passes**. A successful file read or credential request does not establish a successful credential deposit or invocation. Related design: #17.

## 1. Scope and environment

- Gateway/MCP 0.11.0, Linux Engine 0.5.0; the existing production pilot with a scoped synthetic consumer.
- Real cloud MCP client and remote Linux Engine, with one-use synthetic credentials only. No real passwords, persistent-secret storage, real website login, or desktop unlock was tested.
- Control: read one known non-sensitive workspace file on a newly established session; only if the read succeeds, request an authorization for the synthetic consumer (`login`, `https://login.example.test/`). Expected: user-approved encrypted deposit, status ready/granted, invoke exactly once, consumed receipt; close the session.
- Planned 10 samples at one-minute intervals; 7 samples were recorded; 3 early scheduled slots were not executed while the foreground conversation was active. One recorded sample ended prematurely while session status was `pending` (test harness limitation, not proven connection failure), leaving 6 eligible complete-flow attempts. The sample count and incomplete execution are themselves acceptance limitations.

## 2. Latest live test outcomes

Times are milliseconds, measured at the client; timestamps use UTC. Connection timing includes initial discovery and polling. Approval reauthentication was directly observed once (11:06); the following five eligible rounds were blocked by the same unresolved authentication prerequisite and were safely cancelled without a new approval submission.

| Scheduled UTC | Actual start UTC | Session ready (ms) | fs_read (ms) | credential_request (ms) | Approval / deposit | credential_invoke | credential_cancel (ms) | session_close (ms) |
|---|---|---:|---:|---:|---|---|---:|---:|
| 11:03–11:05 | — | — | — | — | Not executed | — | — | — |
| 11:06 | 11:06:08 | 2236 | 612 | 701 | Reauthentication required; blocked | Not reached | 413 | 384 |
| 11:07 | 11:07:31 | pending at 3719 | — | — | Not reached (early stop) | Not reached | — | 491 |
| 11:08 | 11:08:14 | 8822 | 503 | 651 | Blocked by unresolved reauthentication | Not reached | 416 | 396 |
| 11:09 | 11:09:08 | 4941 | 1629 | 668 | Blocked by unresolved reauthentication | Not reached | 407 | 438 |
| 11:10 | 11:10:07 | 10950 | 554 | 607 | Blocked by unresolved reauthentication | Not reached | 402 | 1270 |
| 11:11 | 11:11:17 | 6748 | 640 | 456 | Blocked by unresolved reauthentication | Not reached | 405 | 770 |
| 11:12 | 11:12:08 | 4810 | 409 | 652 | Blocked by unresolved reauthentication | Not reached | 526 | 498 |

All six reads returned the expected fixture contents. All six requests returned `requested` and an approval URL. All six cancellation calls returned `cancelled`, and all seven session-close calls returned `closed: true`.

## 3. API-by-API verdict

| Interface / phase | Production result | Conditions and evidence |
|---|---|---|
| `list_devices`, `list_workspaces`, `device_status` | 6/7 reached ready | Ready in 2.236–10.950 s in eligible rounds; seventh stopped prematurely at pending; no timeout inferred from that case |
| `fs_read` | 6/6 (100%) | Same non-sensitive file, single line, owned ready session; 409–1,629 ms |
| `credential_request` | 6/6 (100%) | Same scoped synthetic login consumer, owned ready session after successful read; 456–701 ms |
| `credential_status` | Prior live call succeeded at RPC level | Returned `unknown` after prior actual approval submission; latest timed rounds did not independently exercise status after approval or polling a granted handle |
| Web console approval / internal encrypted deposit | 0/6 end-to-end passes (FAIL) | No new payload submitted in timed series due to reauthentication; earlier real synthetic approval submission returned `unknown` |
| `credential_invoke` | **Not tested in production** | No granted/ready handle was obtained; do not invoke or replay an unknown request |
| `credential_cancel` | 6/6 (100%) | Each unclaimed fresh request cancelled; 402–526 ms |
| `session_close` | 7/7 (100%) | Only owned sessions; 384–1,270 ms |
| Complete live workflow | **0/6 (0%) FAIL** | No approved credential deposited and consumed with a success receipt; 0/10 planned full passes, not 10 executed trials |

## 4. Prior failure and isolation evidence

Earlier on the same production pilot, a fresh approval form was opened, the fixed public synthetic credential was entered, no retention selected, and approval submitted. The response and subsequent status were both `unknown`, without an invocation handle. The Gateway recorded a corresponding `vault.unknown` event. In the same period, an ordinary file-write RPC returned `DEADLINE_EXCEEDED` and session closure timed out; the session remained closing until it was automatically released. Similar ordinary RPC instability had been observed on both Engine 0.4.0 and 0.5.0.

Separately, a disposable isolated Linux fixture exercised actual Gateway, Engine, Vault and synthetic consumer binaries from the corresponding release source tree. Both HTTP MCP and stdio MCP one-use approval/invocation passed; the fixture asserted `consumed`, success receipt, no retention, concurrent invocation allowing exactly one consumer, and refusal of replay. This demonstrates the controlled-path functionality, **not** successful production delivery.

## 5. Failure boundary and investigation

```mermaid
sequenceDiagram
    participant A as Agent / MCP
    participant G as Gateway
    participant U as Approval console / user
    participant E as Engine
    participant V as Local Vault
    participant C as Synthetic consumer
    A->>G: credential_request (PASS)
    G-->>A: requested + approval link
    A->>U: Present approval
    U->>G: Verify approver identity
    Note over U,G: Timed run: reauthentication required; no submission
    U->>G: Approve one-use encrypted fixture
    G->>E: Internal encrypted deposit
    E->>V: Deposit encrypted payload
    V-->>E: Deposit result
    E-->>G: Deposit acknowledgment
    Note over G,V: Earlier live submission: UNKNOWN; receipt not verified
    A->>G: credential_status
    G-->>A: Expected granted + handle
    A->>G: credential_invoke
    G->>E: Execute authorized handle
    E->>C: Consume once
    C-->>A: Expected success receipt
```

The **first failed acceptance gate** is completion of user approval and remote deposit. The latest series was blocked before deposit, not six independently observed deposit RPC errors. The earlier submitted request establishes an actual unknown deposit outcome, but it does not identify the failing component. Correlation with RPC/session instability is a hypothesis, not a proven cause.

Recommended investigation:
1. Inspect the production Gateway and Engine correlated metadata for the submitted request: approval validation, dispatch, device-session state, deposit acknowledgment, timeout, and definitive terminal status. Never log raw credentials, approval locators, tokens, or ciphertext contents.
2. Trace the consumer-side service and local Vault metadata-only receipt; distinguish delivery not attempted, delivery attempted but no response, rejection, and accepted deposit with lost acknowledgement. No blind retry after unknown.
3. Verify approval UX under normal authentication (including expired reauthentication, wrong approver, and expired review windows). Make blocked/expired states explicit instead of ambiguous generic errors.
4. Correct the test harness to wait through `pending` as well as `connecting` and `wanted`, avoid overlapping sessions, and record each missed or incomplete scheduled slot.

## 6. Required follow-up acceptance

- [ ] Run ten independently started one-minute samples with normal authorized approval and one-use synthetic data, comparing ordinary RPC with the actual Vault deposit/invoke path on the same ready session.
- [ ] Verify all ten complete: encrypted deposit acknowledged, granted status confirmed, one invoke, success/consumed receipt, and clean close; report failures and phase timings.
- [ ] Exercise expiry, cancellation, unknown outcome reconciliation, duplicate invocation refusal and recovery after a transient connection interruption on live-like test infrastructure.
- [ ] Separately test approved long-term retention/re-use/revocation and any real OS-specific unlock consumer; these were not tested here.

No permission changes or service restarts occurred during this timed test. All recorded unclaimed authorizations were cancelled and all owned sessions in the recorded samples were closed. No credentials or private deployment details are included in this report.
