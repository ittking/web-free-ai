const WebSocket = require("ws");

function websocketUrl(value) {
  const url = new URL(value);
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    throw new Error("服务地址必须使用 HTTPS，本机开发可用 HTTP。");
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("请填写服务根地址，例如 https://web-free-ai.example.com。");
  }
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/agent";
  return url.href;
}

class WindowConnection {
  constructor({ url, token, registration, execute, valid, status }) {
    this.url = websocketUrl(url);
    this.token = token;
    this.registration = { type: "register", ...registration };
    this.execute = execute;
    this.valid = valid;
    this.status = status;
    this.stopped = true;
  }

  start() {
    this.stopped = false;
    this.open();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retry);
    this.lifetime?.abort();
    this.socket?.terminate();
    this.status("已断开");
  }

  open() {
    if (this.stopped || !this.valid()) return;
    const socket = new WebSocket(this.url, {
      headers: { Authorization: `Bearer ${this.token}` },
      handshakeTimeout: 8000,
      maxPayload: 1024 * 1024,
    });
    this.socket = socket;
    const lifetime = new AbortController();
    this.lifetime = lifetime;
    let targetId;
    let lastHeartbeat = Date.now();
    const registerTimer = setTimeout(() => socket.terminate(), 10_000);
    const heartbeat = setInterval(() => {
      if (!this.valid()) {
        this.stop();
      } else if (Date.now() - lastHeartbeat > 45_000) {
        socket.terminate();
      } else if (targetId && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: "heartbeat", targetId }));
      }
    }, 20_000);

    this.status("正在连接");
    socket.on("open", () => socket.send(JSON.stringify(this.registration)));
    socket.on("unexpected-response", (_request, response) => {
      response.resume();
      if (response.statusCode === 401 || response.statusCode === 503) {
        this.stop();
        this.status(response.statusCode === 401 ? "密钥错误" : "Worker 尚未配置密钥");
      } else {
        socket.terminate();
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      lifetime.abort();
      clearInterval(heartbeat);
      clearTimeout(registerTimer);
      targetId = undefined;
      if (!this.stopped && this.valid()) {
        this.status("连接中断，正在重试");
        this.retry = setTimeout(() => this.open(), 2000);
      }
    });

    socket.on("message", async (data, binary) => {
      if (binary) return;
      let message;
      try {
        message = JSON.parse(data.toString());
      } catch {
        socket.terminate();
        return;
      }
      if (message?.type === "registered" && !targetId && typeof message.targetId === "string") {
        targetId = message.targetId;
        lastHeartbeat = Date.now();
        clearTimeout(registerTimer);
        this.status("已连接", targetId);
        return;
      }
      if (!targetId || message?.targetId !== targetId) return;
      if (message.type === "heartbeat") {
        lastHeartbeat = Date.now();
        return;
      }
      if (message.type !== "job" || typeof message.id !== "string") return;
      const expectedTarget = targetId;
      const assertActive = () => {
        if (this.stopped || this.socket !== socket || socket.readyState !== WebSocket.OPEN ||
          targetId !== expectedTarget || !this.valid() || !Number.isSafeInteger(message.deadline) ||
          Date.now() >= message.deadline) {
          throw new Error("目标窗口、工作区或任务已失效。");
        }
      };
      let ok = false;
      let text;
      try {
        assertActive();
        text = await this.execute(message.tool, message.args, assertActive, lifetime.signal, message.deadline);
        ok = true;
      } catch (error) {
        text = error instanceof Error ? error.message : "操作失败";
      }
      if (socket.readyState === WebSocket.OPEN && targetId === expectedTarget) {
        const result = String(text);
        socket.send(JSON.stringify({
          type: "result", id: message.id, targetId, ok,
          text: result.length > 60_000 ? result.slice(0, 60_000) + "\n…（已截断）" : result,
        }));
      }
    });
  }
}

module.exports = { WindowConnection, websocketUrl };
