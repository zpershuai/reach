import assert from "node:assert/strict";
import test from "node:test";
import { credentialReply } from "./credential.js";
import { token } from "../credential-contract.js";

const target = "desktop-lab";
const id = "ab".repeat(32);
const base = { authorizationId: id, state: "requested", expiresAt: 2000 };
const legacy = { ...base, approvalUrl: "https://gateway.example.test/console/#vault/" + "cd".repeat(32) };
const prompted = { ...base, approvalDelivery: "elicitation" };
const granted = { authorizationId: id, state: "granted", handle: "11".repeat(32), expiresAt: 1900 };
const consumed = { authorizationId: id, state: "consumed", outcome: "success", retention: "none" };

// Synthetic single-device host. The real helper is maintained separately.
function host() {
  const jobs = new Set<string>();
  const privateLinks: string[] = [];
  const calls: string[] = [];
  let now = 1000;
  const observation = { target, live: true, locked: true, eligible: true, ready: false };
  const eligible = () => observation.live && observation.locked && observation.eligible && observation.target === target;
  function begin(value: unknown) {
    if (!eligible() || jobs.has(target)) return;
    const result = credentialReply("request", { consumerId: "desktop", operation: "unlock" }, value);
    if (result.isError) return;
    const receipt = JSON.parse((result.content as { text: string }[])[0].text);
    if (receipt.expiresAt <= now) return;
    if (!["elicitation", "console"].includes(receipt.approvalDelivery)) return;
    jobs.add(target);
    let stopped = false, attempted = false;
    function cancel() {
      if (!stopped && !attempted) calls.push("cancel");
      stopped = true;
    }
    return {
      cancel,
      async run(status: typeof granted, observe = async () => {}) {
        if (attempted || stopped) return;
        calls.push("status");
        if (status.authorizationId !== receipt.authorizationId || status.state !== "granted" ||
            !token.safeParse(status.handle).success) return;
        await observe();
        if (attempted || stopped) return;
        if (!eligible() || now >= Math.min(receipt.expiresAt, status.expiresAt)) return cancel();
        attempted = true;
        calls.push("invoke");
      },
      verify(status: typeof consumed) {
        calls.push("status");
        return attempted && !stopped && status.authorizationId === receipt.authorizationId &&
          status.state === "consumed" && status.outcome === "success" && status.retention === "none" &&
          observation.live && observation.target === target && !observation.locked && observation.ready;
      },
    };
  }
  return { begin, observation, calls, privateLinks, expire() { now = 2000; } };
}

test("desktop host accepts exactly one delivery field and never repeats a private invitation", () => {
  assert.equal(host().begin(legacy), undefined);
  const inbox = { ...base, approvalDelivery: "console", approvalsUrl: "https://gateway.example.test/console/approvals" };
  assert.ok(host().begin(inbox));
  for (const approvalsUrl of [legacy.approvalUrl, inbox.approvalsUrl + "?id=" + id, inbox.approvalsUrl + "#secret",
    "https://user:pass@gateway.example.test/console/approvals", "http://gateway.example.test/console/approvals"])
    assert.equal(host().begin({ ...inbox, approvalsUrl }), undefined);
  const modern = host();
  for (const invalid of [base, { ...legacy, ...prompted }, { ...prompted, expiresAt: 1000 },
    { ...prompted, approvalDelivery: "other" }, { ...prompted, extra: true },
    { ...legacy, approvalUrl: legacy.approvalUrl.replace("gateway.", "other.") }])
    assert.equal(modern.begin(invalid), undefined);
  assert.ok(modern.begin(prompted));
  assert.equal(modern.begin(legacy), undefined);
  assert.deepEqual(modern.privateLinks, []);
});

test("desktop host rechecks watch, target, cancellation, manual unlock and expiry after status", async () => {
  for (const reason of ["watch", "target", "cancel", "manual", "expired"]) {
    const h = host();
    const job = h.begin(prompted)!;
    await job.run(granted, async () => {
      if (reason === "watch") h.observation.live = false;
      if (reason === "target") h.observation.target = "other";
      if (reason === "cancel") job.cancel();
      if (reason === "manual") h.observation.locked = false;
      if (reason === "expired") h.expire();
    });
    await job.run(granted);
    assert.deepEqual(h.calls, ["status", "cancel"]);
    assert.equal(job.verify(consumed), false);
  }
});

test("desktop host reconciles uncertain use without replay and confirms the same desktop independently", async () => {
  const h = host();
  const job = h.begin(prompted)!;
  await job.run({ ...granted, authorizationId: "ef".repeat(32) });
  assert.ok(!h.calls.includes("invoke"));
  await Promise.all([job.run(granted), job.run(granted)]);
  assert.equal(job.verify({ ...consumed, outcome: "unknown" }), false);
  await job.run(granted);
  assert.equal(h.calls.filter(action => action === "invoke").length, 1);
  assert.equal(job.verify(consumed), false);
  Object.assign(h.observation, { locked: false, ready: true });
  assert.equal(job.verify({ ...consumed, retention: "saved" }), false);
  assert.equal(job.verify(consumed), true);
  h.observation.target = "other";
  assert.equal(job.verify(consumed), false);
});
