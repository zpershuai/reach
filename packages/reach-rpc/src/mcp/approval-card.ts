import { McpProtocol, type JsonRpcRequest } from "./protocol.js";

const mimeType = "text/html;profile=mcp-app";
const resource = { uri: "ui://reach/desktop-approval-v2.html", name: "Reach approvals", mimeType };

export function supportsApp(capabilities: object) {
  const record = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
  const extensions = record(capabilities) && capabilities.extensions;
  const ui = record(extensions) && extensions["io.modelcontextprotocol/ui"];
  return record(ui) && Array.isArray(ui.mimeTypes) && ui.mimeTypes.includes(mimeType);
}

// Never insert a review locator, request ID or tool input in this public destination.
export function approvalsPage(origin?: string) {
  if (!origin) return;
  let url: URL;
  try { url = new URL("/console/approvals", origin); } catch { return; }
  if (url.protocol !== "https:" || url.origin !== origin || url.href !== origin + "/console/approvals") return;
  return url.href;
}

export function approvalCard(origin?: string) {
  const inbox = approvalsPage(origin);
  if (!inbox) return;
  const text = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{color-scheme:light dark;font:14px/1.5 system-ui,sans-serif;color:light-dark(#172827,#f3f7f5)}
body{margin:0}section{padding:18px;border:1px solid #84979055;border-radius:16px}
header{display:flex;align-items:center;gap:9px;font-weight:650}
svg{background:#0b6457;color:white;border-radius:10px;padding:7px}
h2{font-size:19px;margin:14px 0 4px}p{margin:4px 0;overflow-wrap:anywhere}
small{display:block;margin-top:10px;opacity:.78;overflow-wrap:anywhere;user-select:all;-webkit-user-select:all}
button{border:0;border-radius:10px;background:#096555;color:white;font:inherit;font-weight:650;padding:11px 16px;width:100%;margin-top:14px;cursor:pointer}
button:disabled{opacity:.55;cursor:default}button:focus-visible{outline:3px solid #26b797;outline-offset:2px}
</style></head><body>
<section><header><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="4" y="10" width="16" height="11" rx="3"/><path d="M8 10V7a4 4 0 018 0v3M12 14v3"/></svg>Reach</header>
<h2></h2><p id="device"></p><p id="state" role="status"></p><button hidden></button><small></small></section>
<script>
const el = s => document.querySelector(s);
const send = message => parent.postMessage({jsonrpc:"2.0", ...message}, "*");
const zh = navigator.language.toLowerCase().startsWith("zh");
const tr = (en,cn) => zh ? cn : en;
document.documentElement.lang = zh ? "zh" : "en";
const button = el("button"), state = el("#state");
const inbox = ${JSON.stringify(inbox).replaceAll("<", "\\u003c")};
let ready = false, expires = 0, timer;
const fallback = tr("If the page doesn't open, copy the address below into your browser.", "如未打开，请复制下方地址到浏览器。");
function stop() {
  clearTimeout(timer);
  expires = 0;
  button.hidden = true;
  el("#device").textContent = el("small").textContent = "";
}
function expire() {
  stop();
  state.textContent = tr("Request expired.", "申请已过期。");
}
// A host can discover the card and call the tool on different MCP sessions.
function receipt(reply) {
  if (!reply || reply.isError) return;
  let value = reply.structuredContent;
  if (value?.approvalDelivery === "app" && typeof value.deviceId === "string") return value;
  if (!value?.approvalDelivery) {
    const block = reply.content?.[0];
    if (block?.type !== "text" || typeof block.text !== "string") return;
    try { value = JSON.parse(block.text); } catch { return; }
  }
  if (value?.state !== "requested") return;
  if (value.approvalDelivery === "app" ||
      (value.approvalDelivery === "console" && value.approvalsUrl === inbox))
    return { expiresAt: value.expiresAt };
}
function render(reply) {
  stop();
  const data = receipt(reply);
  if (!Number.isSafeInteger(data?.expiresAt)) {
    el("h2").textContent = "";
    state.textContent = tr("See the tool response for details.", "请查看工具返回的结果。");
    return;
  }
  el("h2").textContent = tr("Unlock desktop once", "申请解锁桌面一次");
  expires = data.expiresAt;
  if (Date.now() >= expires) return expire();
  el("#device").textContent = (data.deviceId ? data.deviceId + " · " : "") + tr("Expires ", "截止时间 ") + new Date(expires).toLocaleTimeString();
  state.textContent = tr("Review the target in Reach. No password will be saved.", "请在 Reach 核对目标，密码不会保存。");
  button.textContent = tr("Review in Reach", "前往 Reach 审批");
  button.hidden = false;
  el("small").textContent = inbox;
  timer = setTimeout(expire, expires - Date.now());
}
button.onclick = () => {
  if (!ready || !expires || Date.now() >= expires) return expire();
  state.textContent = fallback;
  send({id:2, method:"ui/open-link", params:{url:inbox}});
};
window.addEventListener("message", event => {
  const m = event.data;
  if (event.source !== parent || m?.jsonrpc !== "2.0") return;
  if (!ready && m.id === 1 && m.result) {
    ready = true;
    send({method:"ui/notifications/initialized", params:{}});
    if (typeof ResizeObserver === "function") {
      new ResizeObserver(() => {
        if (ready) send({method:"ui/notifications/size-changed",params:{height:document.body.scrollHeight}});
      }).observe(document.body);
    }
  } else if (ready && m.method === "ui/notifications/tool-result") render(m.params);
  else if (ready && expires && m.id === 2 && (m.error || m.result?.isError))
    state.textContent = tr("Couldn't open the page. Copy the address below into your browser.", "未能打开审批页，请复制下方地址到浏览器。");
  else if (m.method === "ui/resource-teardown") {
    stop();
    ready = false;
    send({id:m.id, result:{}});
  }
});
send({id:1, method:"ui/initialize", params:{protocolVersion:"2026-01-26",appInfo:{name:"Reach",version:"1.0.0"},appCapabilities:{availableDisplayModes:["inline"]}}});
</script></body></html>`;
  return { ...resource, text };
}

export type ApprovalCard = NonNullable<ReturnType<typeof approvalCard>>;

// HTTP only. Recheck tool visibility on every read, including after policy changes.
export class ApprovalProtocol extends McpProtocol {
  constructor(private card: () => ApprovalCard | undefined, ...args: ConstructorParameters<typeof McpProtocol>) {
    super(...args);
  }

  protected override async dispatch(request: JsonRpcRequest) {
    if (request.method === "initialize") {
      const result = await super.dispatch(request);
      if (this.card()) Object.assign(result.capabilities as object, { resources: {} });
      return result;
    }
    if (this.acknowledged && request.method.startsWith("resources/")) {
      const card = this.card();
      if (card) {
        if (request.method === "resources/list") return { resources: [resource] };
        if (request.method === "resources/templates/list") return { resourceTemplates: [] };
        if (request.method === "resources/read" && (request.params as { uri?: unknown })?.uri === card.uri)
          return { contents: [card] };
      }
    }
    return super.dispatch(request);
  }
}
