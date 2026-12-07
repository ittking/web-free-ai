import { DurableObject } from "cloudflare:workers";
import { legacyTools, tools, uuidPattern, validArguments } from "./tools.mjs";
import { iconDataUri, iconPath, iconPng, iconUrl } from "./icon.mjs";
import { geminiMcpPath, handleOAuth, isOAuthRoute, mcpChallenge, oauthAccess } from "./oauth.mjs";
import { oauthStorage } from "./oauth-storage.mjs";

const VERSION = "0.2.0";
const VERSIONS = new Set(["2025-03-26", "2025-06-18", "2025-11-25"]);
const BODY_LIMIT = 1024 * 1024;
const JOB_TIMEOUT = 25_000;
const PRESENCE_TIMEOUT = 75_000;
const encoder = new TextEncoder();
const failure = (code, message) => ({ ok: false, code, text: message });
const unavailable = () => failure("TARGET_OFFLINE", "Target window is offline or has changed. Call list_projects again.");
const unknown = (effect) => effect === "shell"
  ? failure("SHELL_RESULT_UNKNOWN", "The command was sent but its result is unknown. Inspect the workspace before attempting it again.")
  : failure("WRITE_RESULT_UNKNOWN", "The write was sent but its result is unknown. Read the file again before attempting another write.");
const json = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const rpcError = (id, code, message) => json({ jsonrpc: "2.0", id, error: { code, message } });

async function authorize(request, secret) {
  if (typeof secret !== "string" || secret.length < 32) return null;
  const header = request.headers.get("Authorization");
  if (!header?.startsWith("Bearer ") || header.length > 1024) return null;
  const [actual, expected] = await Promise.all(
    [header.slice(7), secret].map((value) => crypto.subtle.digest("SHA-256", encoder.encode(value))),
  );
  if (!crypto.subtle.timingSafeEqual(actual, expected)) return null;
  return Array.from(new Uint8Array(expected), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function readRequest(request) {
  const reader = request.body?.getReader();
  if (!reader) throw new Error("Missing body");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let total = 0;
  let text = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) return JSON.parse(text + decoder.decode());
    total += value.byteLength;
    if (total > BODY_LIMIT) {
      await reader.cancel();
      throw new RangeError("Request body too large");
    }
    text += decoder.decode(value, { stream: true });
  }
}

async function mcp(request, windows, toolCatalog = legacyTools) {
  const protocol = request.headers.get("MCP-Protocol-Version");
  if (protocol && !VERSIONS.has(protocol)) return json({ error: "Unsupported MCP protocol version" }, 400);
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  let message;
  try {
    message = await readRequest(request);
  } catch (error) {
    return error instanceof RangeError ? json({ error: error.message }, 413) : rpcError(null, -32700, "Invalid JSON");
  }
  if (message?.jsonrpc !== "2.0" || typeof message.method !== "string" ||
    (message.id !== undefined && typeof message.id !== "string" && !Number.isInteger(message.id))) {
    return rpcError(null, -32600, "Invalid JSON-RPC request");
  }
  if (message.id === undefined) return new Response(null, { status: 202 });
  const { id, method, params } = message;
  const reply = (result) => json({ jsonrpc: "2.0", id, result });
  switch (method) {
    case "initialize": {
      const websiteUrl = new URL("/", request.url).href;
      return reply({
        protocolVersion: VERSIONS.has(params?.protocolVersion) ? params.protocolVersion : "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: {
          name: "web-free-ai",
          title: "web-free-ai",
          version: VERSION,
          websiteUrl,
          icons: [
            { src: iconDataUri, mimeType: "image/png", sizes: ["64x64"] },
            { src: new URL(iconUrl, websiteUrl).href, mimeType: "image/png", sizes: ["64x64"] },
          ],
        },
        instructions: "Call list_projects before file tools. Use the exact target ID for the user's chosen window. Never change the target after an offline or unknown-write error.",
      });
    }
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: toolCatalog });
    case "tools/call": {
      const tool = tools.find((item) => item.name === params?.name);
      const args = params?.arguments ?? {};
      if (!tool || !validArguments(tool, args)) return rpcError(id, -32602, "Unknown tool or invalid arguments. File tools require target_id from list_projects.");
      if (tool.name === "list_projects") {
        const projects = await windows.listProjects();
        const data = { project_count: projects.length, projects };
        return reply({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
      }
      const { target_id: targetId, ...input } = args;
      const effect = tool.name === "run_shell" ? "shell" : (tool.annotations.readOnlyHint ? "read" : "write");
      let result;
      try {
        result = await windows.dispatch(targetId, tool.name, input, effect);
      } catch {
        result = effect !== "read" ? unknown(effect) : failure("BRIDGE_UNAVAILABLE", "Bridge unavailable. Refresh list_projects.");
      }
      return reply({
        content: [{ type: "text", text: result.ok ? result.text : `${result.code}: ${result.text}` }],
        isError: !result.ok,
      });
    }
    default:
      return rpcError(id, -32601, "Method not found");
  }
}

async function gemini(request, url, env, ctx) {
  const secret = env.BRIDGE_TOKEN;
  if (typeof secret !== "string" || secret.length < 32) return json({ error: "Bridge secret is not configured" }, 503);
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(secret));
  const key = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const namespace = env.WINDOWS ?? ctx.exports.WindowBridge;
  // A fresh namespace key prevents the retired shared endpoint's grants from becoming valid again.
  const state = namespace.getByName("gemini-oauth:v1:" + key);
  if (isOAuthRoute(url.pathname)) return handleOAuth(request, url, state, secret);

  const origin = request.headers.get("Origin");
  if (origin && origin !== url.origin) return json({ error: "Origin rejected" }, 403);
  const header = request.headers.get("Authorization");
  const token = header?.startsWith("Bearer ") ? header.slice(7) : null;
  if (!await oauthAccess(token, state)) {
    return new Response(null, { status: 401, headers: {
      "WWW-Authenticate": mcpChallenge(url, !!token),
      "Cache-Control": "no-store",
    } });
  }
  return mcp(request, namespace.getByName(key), tools);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "GET" || request.method === "HEAD") {
      const send = (body, contentType, cacheControl = "no-store") => new Response(
        request.method === "GET" ? body : null,
        { headers: { "Content-Type": contentType, "Cache-Control": cacheControl } },
      );
      if (url.pathname === iconPath || url.pathname === "/fkclaude-icon.png") return send(iconPng, "image/png", "public, max-age=3600");
      if (url.pathname === "/favicon.ico") return Response.redirect(new URL(iconUrl, url), 302);
      if (url.pathname === "/") {
        return send(
          `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>web-free-ai</title><meta property="og:title" content="web-free-ai"><link rel="icon" type="image/png" href="${iconUrl}"><main><h1>web-free-ai</h1><p>MCP bridge for Claude, Gemini, and local VS Code. Claude: <code>/mcp</code>. Gemini: <code>/gemini/mcp</code>.</p></main></html>`,
          "text/html; charset=utf-8",
        );
      }
    }
    if (url.pathname === "/healthz" && request.method === "GET") return json({ service: "web-free-ai", version: VERSION });
    if (env.GEMINI_OAUTH_DISABLED !== "true" && (url.pathname === geminiMcpPath || isOAuthRoute(url.pathname))) {
      return gemini(request, url, env, ctx);
    }
    if (url.pathname !== "/mcp" && url.pathname !== "/agent") return json({ error: "Not found" }, 404);
    const origin = request.headers.get("Origin");
    if (origin && origin !== url.origin) return json({ error: "Origin rejected" }, 403);
    if (typeof env.BRIDGE_TOKEN !== "string" || env.BRIDGE_TOKEN.length < 32) return json({ error: "Bridge secret is not configured" }, 503);
    const key = await authorize(request, env.BRIDGE_TOKEN);
    if (!key) return new Response(null, { status: 401, headers: { "WWW-Authenticate": "Bearer", "Cache-Control": "no-store" } });
    // Rotating the secret isolates sockets authenticated under the previous value.
    const windows = (env.WINDOWS ?? ctx.exports.WindowBridge).getByName(key);
    if (url.pathname === "/mcp") return mcp(request, windows);
    if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "WebSocket required" }, 426);
    }
    return windows.fetch(request);
  },
};

function active(socket, meta) {
  return socket.readyState === WebSocket.OPEN && meta?.project && Date.now() - meta.lastSeen < PRESENCE_TIMEOUT;
}

function projectLabel(value) {
  return typeof value === "string" && value.trim() && value.length <= 160 && !/[\u0000-\u001f\u007f]/.test(value);
}

export class WindowBridge extends DurableObject {
  #pending = new Map();

  oauth(operation, input) {
    return this.ctx.storage.transactionSync(() => oauthStorage(this.ctx.storage.sql, operation, input));
  }

  fetch() {
    const pair = new WebSocketPair();
    const server = pair[1];
    const targetId = crypto.randomUUID();
    this.ctx.acceptWebSocket(server, [targetId]);
    server.serializeAttachment({ targetId });
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  listProjects() {
    return this.ctx.getWebSockets().flatMap((socket) => {
      const meta = socket.deserializeAttachment();
      if (!active(socket, meta)) return [];
      return [{
        target_id: meta.targetId, window: meta.targetId.slice(0, 8),
        project: meta.project, device: meta.device, writable: meta.writable, shell_enabled: meta.shellEnabled === true,
      }];
    }).sort((a, b) => a.device.localeCompare(b.device) || a.project.localeCompare(b.project) || a.target_id.localeCompare(b.target_id));
  }

  async dispatch(targetId, tool, args, effect) {
    const [socket] = this.ctx.getWebSockets(targetId);
    if (!socket) return unavailable();
    const meta = socket.deserializeAttachment();
    if (!active(socket, meta)) return unavailable();
    if (effect === "write" && !meta.writable) return failure("READ_ONLY", "Enable writing in the target VS Code window, then call list_projects again.");
    if (effect === "shell" && !meta.shellEnabled) return failure("SHELL_DISABLED", "Enable Shell execution in the target VS Code window, then call list_projects again.");
    if (this.#pending.size >= 64) return failure("BUSY", "Too many pending tool calls.");
    const id = crypto.randomUUID();
    const budget = effect === "shell" ? ((args.timeout_seconds ?? 30) + 50) * 1000 : JOB_TIMEOUT;
    const deadline = Date.now() + budget;
    return new Promise((resolve) => {
      const finish = (result) => {
        clearTimeout(timer);
        this.#pending.delete(id);
        resolve(result);
      };
      const timer = setTimeout(() => finish(effect === "read" ? failure("TIMEOUT", "The target did not respond.") : unknown(effect)), budget);
      this.#pending.set(id, { targetId, socket, finish, effect });
      try {
        socket.send(JSON.stringify({ type: "job", id, targetId, tool, args, deadline }));
      } catch {
        finish(effect === "read" ? unavailable() : unknown(effect));
      }
    });
  }

  webSocketMessage(socket, data) {
    const meta = socket.deserializeAttachment();
    if (!meta) return;
    let message;
    try {
      if (typeof data !== "string" || data.length > BODY_LIMIT) throw new Error("Invalid message");
      message = JSON.parse(data);
    } catch {
      this.#drop(socket, 1008, "Invalid message");
      return;
    }
    if (!meta.project && message?.type === "register" && projectLabel(message.project) &&
      projectLabel(message.device) && typeof message.windowId === "string" && uuidPattern.test(message.windowId) &&
      typeof message.writable === "boolean") {
      for (const previous of this.ctx.getWebSockets()) {
        if (previous !== socket && previous.deserializeAttachment()?.windowId === message.windowId) {
          this.#drop(previous, 1000, "Window reconnected");
        }
      }
      socket.serializeAttachment({
        ...meta, project: message.project.trim(), device: message.device.trim(), writable: message.writable,
        shellEnabled: message.shellEnabled === true, windowId: message.windowId, lastSeen: Date.now(),
      });
      socket.send(JSON.stringify({ type: "registered", targetId: meta.targetId }));
      return;
    }
    if (meta.project && message?.type === "heartbeat" && message.targetId === meta.targetId) {
      if (!active(socket, meta)) {
        this.#drop(socket, 1000, "Presence expired");
        return;
      }
      socket.serializeAttachment({ ...meta, lastSeen: Date.now() });
      socket.send(JSON.stringify({ type: "heartbeat", targetId: meta.targetId }));
      return;
    }
    if (meta.project && message?.type === "result" && message.targetId === meta.targetId) {
      const job = this.#pending.get(message.id);
      if (job?.socket === socket && job.targetId === meta.targetId && typeof message.ok === "boolean" &&
        typeof message.text === "string" && message.text.length <= 65_536) {
        job.finish({ ok: message.ok, code: "WINDOW_REJECTED", text: message.text });
      }
      return;
    }
    this.#drop(socket, 1008, "Unexpected message");
  }

  #drop(socket, code, reason) {
    this.#forget(socket);
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CLOSING) socket.close(code, reason);
  }

  #forget(socket) {
    socket.serializeAttachment(null);
    for (const job of this.#pending.values()) {
      if (job.socket === socket) job.finish(job.effect === "read" ? unavailable() : unknown(job.effect));
    }
  }

  webSocketClose(socket, code, reason) {
    this.#drop(socket, code === 1006 || code === 1005 ? 1000 : code, reason);
  }

  webSocketError(socket) {
    this.#drop(socket, 1011, "Connection error");
  }
}
