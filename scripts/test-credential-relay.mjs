// Offline fixture only. Relay control frames end to end so a broken path cannot
// appear healthy just because a WebSocket library answered Ping locally.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";


export async function startRelay(target, gatewayUrl, ws) {
  const {default: WebSocket, WebSocketServer} = ws ?? await import("ws");
  const server = createServer((incoming, response) => {
    assert.equal(incoming.url, "/heartbeat");
    // Preserve the Engine's half-closed HTTP request. Only relay upgraded traffic.
    target.emit("request", incoming, response);
  });
  const sockets = new WebSocketServer({ server, autoPong: false });
  const control = { mode: "normal", writes: 0, deposits: 0, confirms: 0, invokes: 0, dropped: 0, disconnected: 0, probes: 0 };
  sockets.on("connection", (device, req) => {
    device.pause();
    const gateway = new WebSocket(gatewayUrl.replace("http:", "ws:") + req.url, {autoPong:false});
    gateway.once("open", () => device.resume());
    let deposit, cut = false, pending = false;
    for (const [from, to] of [[device, gateway], [gateway, device]]) {
      const blocked = () => cut && (from === device || control.mode === "two-way");
      for (const kind of ["ping", "pong"]) {
        from.on(kind, data => {
          if (kind === "ping") control.probes++;
          if (!blocked() && to.readyState === WebSocket.OPEN) to[kind](data);
        });
      }
      from.on("message", data => {
        const text = data.toString();
        const frame = JSON.parse(text);
        if (from === gateway) {
          if (frame.method === "fs.write") {
            control.writes++;
            if (control.mode === "engine-expiry") {
              frame.deadlineAt = new Date(0).toISOString();
              device.send(JSON.stringify(frame));
              return;
            }
          }
          if (frame.method === "credential.deposit") {
            control.deposits++;
            deposit = frame.requestId;
            pending = true;
          }
          if (frame.method === "credential.status" && pending) {
            assert.notEqual(frame.requestId, deposit);
            assert.equal(frame.params.payload, "");
            control.confirms++;
          }
          if (frame.method === "credential.invoke") {
            pending = false;
            control.invokes++;
          }
          if (frame.type === "session.close" && control.mode === "missing-close") {
            control.dropped++;
            return;
          }
        } else if (control.mode === "lost-write" && frame.type === "response") {
          control.dropped++;
          return;
        } else if (deposit && frame.requestId === deposit && control.mode !== "normal") {
          assert.equal(frame.result?.state, "granted");
          control.dropped++;
          if (control.mode === "delay") {
            setTimeout(() => {
              if (gateway.readyState === WebSocket.OPEN) gateway.send(text);
            }, 5300);
          }
          cut = ["one-way", "two-way"].includes(control.mode);
          return;
        }
        if (!blocked() && to.readyState === WebSocket.OPEN) to.send(text);
      });
      from.on("error", () => from.terminate());
      from.on("close", () => {
        if (from === device) control.disconnected++;
        // During a partition neither side gets a synthetic disconnect hint.
        if (!cut && to.readyState === WebSocket.OPEN) to.close();
      });
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    control, url: "http://127.0.0.1:" + server.address().port,
    close() {
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
      server.close();
    },
  };
}
