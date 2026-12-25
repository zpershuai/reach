import { runInNewContext } from "node:vm";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const { JSDOM } = createRequire(new URL("../packages/gateway-console/package.json", import.meta.url))("jsdom");
const script = readFileSync(new URL("../crates/reach-consumer/extension/form.js", import.meta.url), "utf8");
const login = "https://login.example.test/";
const form =
  '<form id="reach-login" method="post" action="/session"><input type="password" name="password" autocomplete="off"></form>';

for (const [scenario, change] of Object.entries({
  origin: ({ dom }) => dom.reconfigure({ url: "https://other.example.test/" }),
  navigation: ({ window }) => window.dispatchEvent(new window.Event("pagehide")),
  focus: ({ document }) => {
    document.hasFocus = () => false;
  },
  frame: ({ document }) => document.body.append(document.createElement("iframe")),
  action: ({ document }) => {
    document.forms[0].action = "/other";
  },
  duplicate: ({ document }) => document.body.insertAdjacentHTML("beforeend", form),
  replacement: ({ document }) => {
    document.body.innerHTML = form;
  },
  hidden: ({ document }) => {
    document.querySelector("input").getClientRects = () => [];
  },
  autocomplete: ({ document }) => document.querySelector("input").removeAttribute("autocomplete"),
  invisible: ({ document }) => (document.body.style.opacity = "0"),
  shadow: ({ document }) => document.body.attachShadow({ mode: "open" }),
  controlled: ({ window }) =>
    Object.defineProperty(window.navigator, "serviceWorker", { value: { controller: {} } }),
  valid: () => {},
})) {
  test("browser fill guard " + scenario, () => {
    const dom = new JSDOM(form, { url: login, runScripts: "outside-only", pretendToBeVisual: true });
    const { window } = dom;
    const { document } = window;
    document.hasFocus = () => true;
    window.HTMLInputElement.prototype.getClientRects = () => [{}];
    let receive,
      submits = 0,
      writes = 0;
    const replies = [];
    window.chrome = {
      runtime: {
        connect: () => ({
          disconnect() {},
          onDisconnect: { addListener() {} },
          onMessage: {
            addListener: (callback) => {
              receive = callback;
            },
          },
          postMessage: (v) => replies.push(v),
        }),
      },
    };
    window.HTMLFormElement.prototype.submit = () => {
      submits++;
    };
    const field = document.querySelector("input");
    Object.defineProperty(field, "value", {
      set(value) {
        if (value) writes++;
      },
    });
    window.eval(script);
    change({ dom, window, document });
    receive("synthetic");
    assert.equal(writes, scenario === "valid" ? 1 : 0);
    assert.equal(submits, writes);
    assert.deepEqual(replies, ["navigation", "valid"].includes(scenario) ? [] : ["failure"]);
    window.close();
  });
}

test("only a focused, valid original form can open a fresh port", () => {
  for (const valid of [true, false]) {
    const { window } = new JSDOM(form, { url: login, runScripts: "outside-only", pretendToBeVisual: true });
    let focused = false,
      closed = 0,
      submitted = 0;
    window.document.hasFocus = () => focused;
    window.HTMLInputElement.prototype.getClientRects = () => [{}];
    window.HTMLFormElement.prototype.submit = () => submitted++;
    const receivers = [];
    window.chrome = {
      runtime: {
        connect: () => ({
          disconnect() {
            closed++;
          },
          onDisconnect: { addListener() {} },
          onMessage: {
            addListener(callback) {
              receivers.push(callback);
            },
          },
        }),
      },
    };
    if (!valid) window.document.forms[0].action = "/other";
    window.eval(script);
    assert.equal(receivers.length, 0);
    focused = true;
    window.dispatchEvent(new window.Event("focus"));
    assert.equal(receivers.length, valid ? 1 : 0);
    focused = false;
    window.dispatchEvent(new window.Event("blur"));
    assert.equal(closed, valid ? 1 : 0);
    focused = true;
    window.dispatchEvent(new window.Event("focus"));
    if (valid) {
      receivers[0]("synthetic");
      assert.equal(submitted, 0);
      receivers[1]("synthetic");
      assert.equal(submitted, 1);
    }
    window.close();
  }
});

test("worker resumes after duplicate tabs, malformed replies, and native disconnects", () => {
  const worker = readFileSync(new URL("../crates/reach-consumer/extension/worker.js", import.meta.url), "utf8");
  const event = () => ({
    addListener(callback) {
      this.emit = callback;
    },
  });
  const channels = [],
    timers = [];
  function port(id) {
    return {
      name: "reach-login",
      sender: { id: "extension", tab: { id }, documentId: String(id), frameId: 0, url: login },
      onMessage: event(),
      onDisconnect: event(),
      sent: [],
      postMessage(message) {
        if (this.closed) throw new Error("disconnected");
        this.sent.push(message);
      },
      disconnect() {
        this.closed = true;
      },
    };
  }
  const runtime = {
    id: "extension",
    onConnect: event(),
    onMessage: event(),
    connectNative() {
      const channel = port(0);
      channels.push(channel);
      return channel;
    },
  };
  const chrome = {
    runtime,
    webRequest: { onBeforeRequest: event(), onBeforeRedirect: event(), onHeadersReceived: event() },
    webNavigation: { onCommitted: event() },
  };
  runInNewContext(worker, { chrome, setTimeout: (fn) => timers.push(fn), clearTimeout() {} });
  const first = port(1),
    extra = port(2);
  runtime.onConnect.emit(first);
  runtime.onConnect.emit(extra);
  const native = channels[0];
  native.onMessage.emit(null);
  timers.shift()();
  assert.deepEqual(native.sent, ["poll"]);
  extra.onDisconnect.emit();
  assert.deepEqual(native.sent, ["poll", "poll"]);
  native.onMessage.emit({});
  assert.equal(native.closed, true);
  timers.shift()();
  assert.deepEqual(channels[1].sent, ["poll"]);
  native.onDisconnect.emit();
  channels[1].onDisconnect.emit();
  timers.shift()();
  assert.deepEqual(channels[2].sent, ["poll"]);
  channels[2].onMessage.emit(null);
  channels[2].closed = true;
  timers.shift()();
  timers.shift()();
  assert.deepEqual(channels[3].sent, ["poll"]);
});
