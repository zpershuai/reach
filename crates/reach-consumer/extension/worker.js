// Only the installed extension can open the local channel. A poll belongs
// to one document port and cannot be transferred to a replacement tab.
const login = "https://login.example.test/";
const action = login + "session";
const pages = new Set();
let native,
  polling,
  attempt,
  awaitingAck = false;
function reset(channel) {
  if (native !== channel) return;
  clearTimeout(attempt?.timer);
  native = polling = attempt = undefined;
  awaitingAck = false;
  channel?.disconnect();
  setTimeout(poll, 1500);
}
function send(message) {
  try {
    native.postMessage(message);
  } catch {
    reset(native);
  }
}
function finish(success) {
  if (!attempt) return;
  clearTimeout(attempt.timer);
  attempt = undefined;
  awaitingAck = true;
  send(success ? "success" : "failure");
}
function poll() {
  if (polling || attempt || awaitingAck || pages.size !== 1) return;
  polling = [...pages][0];
  if (!native) {
    try {
      native = chrome.runtime.connectNative("org.reach.private_login");
    } catch {
      return reset(undefined);
    }
    const channel = native;
    channel.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      reset(channel);
    });
    channel.onMessage.addListener((value) => {
      if (native !== channel) return;
      const page = polling;
      polling = undefined;
      if (value === null && (page || awaitingAck)) {
        awaitingAck = false;
        setTimeout(poll, 250);
        return;
      }
      if (!page || typeof value !== "string") return reset(channel);
      const current = { page, timer: setTimeout(() => finish(false), 12000) };
      attempt = current;
      deliver(current, value).catch(() => {
        if (attempt === current) finish(false);
      });
    });
  }
  send("poll");
}
async function deliver(current, value) {
  const { page } = current;
  const rules = await (await fetch(chrome.runtime.getURL("rules.json"))).json();
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [1, 2], addRules: rules });
  const { tab, documentId } = page.sender;
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const frame = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 });
  if (attempt !== current) return;
  if (
    pages.size !== 1 ||
    !pages.has(page) ||
    active?.id !== tab.id ||
    frame?.documentId !== documentId ||
    frame.url !== login ||
    frame.documentLifecycle !== "active"
  )
    return finish(false);
  page.postMessage(value);
}
chrome.runtime.onConnect.addListener((port) => {
  const s = port.sender;
  if (
    port.name !== "reach-login" ||
    s.id !== chrome.runtime.id ||
    !s.tab ||
    !s.documentId ||
    s.frameId !== 0 ||
    s.url !== login ||
    s.tab.incognito
  )
    return port.disconnect();
  pages.add(port);
  port.onDisconnect.addListener(() => {
    pages.delete(port);
    poll();
  });
  port.onMessage.addListener(() => {
    if (attempt?.page === port) finish(false);
  });
  poll();
});
function current(details) {
  return attempt && details.tabId === attempt.page.sender.tab.id && details.frameId === 0;
}
const filter = { urls: [action], types: ["main_frame"] };
chrome.webRequest.onBeforeRequest.addListener((d) => {
  if (!current(d)) return;
  if (d.method !== "POST" || d.url !== action || attempt.request) return finish(false);
  attempt.request = d.requestId;
}, filter);
chrome.webRequest.onBeforeRedirect.addListener((d) => {
  if (current(d)) finish(false);
}, filter);
chrome.webRequest.onHeadersReceived.addListener((d) => {
  if (!current(d)) return;
  if (d.statusCode !== 200 || attempt.request !== d.requestId) return finish(false);
  attempt.confirmed = true;
}, filter);
chrome.webNavigation.onCommitted.addListener((d) => {
  if (!current(d)) return;
  if (d.url !== action || !attempt.confirmed || d.transitionQualifiers.some((q) => q.endsWith("redirect")))
    return finish(false);
  attempt.documentId = d.documentId;
});
chrome.runtime.onMessage.addListener((message, s) => {
  if (
    attempt &&
    s.id === chrome.runtime.id &&
    s.tab?.id === attempt.page.sender.tab.id &&
    s.frameId === 0 &&
    s.url === action &&
    s.documentId &&
    s.documentId === attempt.documentId
  )
    finish(message === "authenticated");
});
