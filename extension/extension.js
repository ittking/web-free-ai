const crypto = require("node:crypto");
const os = require("node:os");
const vscode = require("vscode");
const { WindowConnection, websocketUrl } = require("./bridge");
const { createWorkspace } = require("./workspace");

const windowId = crypto.randomUUID();
let connection;
let view;
let state = "未连接";
let targetLabel = "";

function publish(status, targetId = "") {
  state = status;
  targetLabel = targetId.slice(0, 8);
  view?.postMessage({ status, project: selectedFolder()?.name ?? "", targetLabel });
}

function selectedFolder() {
  const folders = vscode.workspace.workspaceFolders;
  if (vscode.env.remoteName || !vscode.workspace.isTrusted || folders?.length !== 1 || folders[0].uri.scheme !== "file") return;
  return folders[0];
}

function disconnect(resetShell = true) {
  connection?.stop();
  connection = undefined;
  publish("已断开");
  if (resetShell) view?.postMessage({ shellEnabled: false });
}

function connect({ url, token, writable, shellEnabled = false }, onConnected) {
  const folder = selectedFolder();
  if (!folder) throw new Error("请打开一个受信任的本地项目文件夹。");
  websocketUrl(url);
  if (typeof token !== "string" || !/^[\x21-\x7e]{32,256}$/.test(token)) {
    throw new Error("密钥应为 32–256 个无空格的 ASCII 字符。");
  }
  const workspace = createWorkspace(vscode, folder, writable, shellEnabled);
  disconnect(false);
  const next = new WindowConnection({
    url,
    token,
    registration: { windowId, device: os.hostname().slice(0, 160), project: folder.name.slice(0, 160), writable, shellEnabled },
    execute(tool, ...args) {
      if (tool === "run_shell" && !next.registration.shellEnabled) throw new Error("当前连接未开启 Shell 执行。");
      return workspace.execute(tool, ...args);
    },
    valid: workspace.valid,
    status(status, targetId) {
      if (status === "连接中断，正在重试") {
        next.registration.shellEnabled = false;
        view?.postMessage({ shellEnabled: false });
      }
      const permissions = [writable ? "文件可写" : "文件只读", next.registration.shellEnabled ? "Shell 已开启" : ""].filter(Boolean);
      publish(status === "已连接" ? `已连接（${permissions.join(" · ")}）` : status, targetId);
      if (status === "已连接" && onConnected && connection === next) {
        const save = onConnected;
        onConnected = undefined;
        save(folder.uri.toString()).catch(() => publish("已连接，但无法保存连接配置"));
      }
    },
  });
  connection = next;
  connection.start();
}

function panelHtml() {
  const nonce = crypto.randomBytes(16).toString("hex");
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
<style nonce="${nonce}">
body { padding: 12px; }
label { display: block; margin: 10px 0 4px; }
input:not([type=checkbox]), button { width: 100%; box-sizing: border-box; padding: 6px 8px; }
input:not([type=checkbox]) { background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border); }
button { margin-top: 8px; background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: 0; cursor: pointer; }
#disconnect { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
small { color: var(--vscode-descriptionForeground); }
</style></head><body>
<p id="status" role="status">未连接</p>
<p id="project"></p>
<form id="settings">
<label for="url">Worker 服务根地址</label>
<input id="url" type="url" placeholder="https://fkclaude.example.com" required>
<label for="token">部署密钥</label>
<input id="token" type="password" placeholder="留空使用已保存的密钥" autocomplete="off">
<label><input id="writable" type="checkbox"> 允许 Claude 写入当前项目</label>
<label><input id="shellEnabled" type="checkbox"> 允许 Claude 在当前窗口执行 Shell</label>
<small>勾选并连接后，命令会以本机用户权限直接运行。断开或切换项目后需重新开启。</small>
<button type="submit">连接当前窗口</button>
<button id="disconnect" type="button">断开当前窗口</button>
</form>
<script nonce="${nonce}">
const api = acquireVsCodeApi();
const get = (id) => document.getElementById(id);
get("settings").onsubmit = (event) => {
  event.preventDefault();
  api.postMessage({ type: "connect", url: get("url").value.trim(), token: get("token").value.trim(), writable: get("writable").checked, shellEnabled: get("shellEnabled").checked });
  get("token").value = "";
};
get("disconnect").onclick = () => api.postMessage({ type: "disconnect" });
window.addEventListener("message", ({ data }) => {
  if (data.url !== undefined) get("url").value = data.url;
  if (typeof data.writable === "boolean") get("writable").checked = data.writable;
  if (typeof data.shellEnabled === "boolean") get("shellEnabled").checked = data.shellEnabled;
  if (data.status !== undefined) {
    get("status").textContent = data.status;
    get("project").textContent = data.project ? "项目：" + data.project + (data.targetLabel ? " · 窗口 " + data.targetLabel : "") : "请打开一个受信任的本地项目文件夹。";
  }
});
api.postMessage({ type: "ready" });
</script></body></html>`;
}

async function activate(context) {
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider("fkclaude.connection", {
      resolveWebviewView(panel) {
        view = panel.webview;
        view.options = { enableScripts: true, localResourceRoots: [] };
        view.html = panelHtml();
        panel.onDidDispose(() => { if (view === panel.webview) view = undefined; });
        view.onDidReceiveMessage(async (message) => {
          try {
            if (message.type === "ready") {
              panel.webview.postMessage({
                url: context.workspaceState.get("connection")?.url ?? context.globalState.get("url", ""),
                writable: connection?.registration.writable ?? false,
                shellEnabled: connection?.registration.shellEnabled ?? false,
              });
              publish(state, targetLabel);
            }
            if (message.type === "disconnect") {
              disconnect();
              await context.workspaceState.update("connection", undefined);
            }
            if (message.type === "connect") {
              websocketUrl(message.url);
              const url = new URL(message.url).origin;
              const token = message.token || await context.secrets.get(`token:${url}`);
              connect({ url, token, writable: message.writable === true, shellEnabled: message.shellEnabled === true }, async (folder) => {
                await context.secrets.store(`token:${url}`, token);
                await context.globalState.update("url", url);
                await context.workspaceState.update("connection", { folder, url });
              });
            }
          } catch (error) {
            publish(error instanceof Error ? error.message : "连接失败");
          }
        });
      },
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => disconnect()),
    { dispose: disconnect },
  );

  const folder = selectedFolder();
  const saved = context.workspaceState.get("connection");
  if (folder && saved?.url && saved.folder === folder.uri.toString()) {
    const { url } = saved;
    const token = await context.secrets.get(`token:${url}`);
    if (token) {
      try {
        connect({ url, token, writable: false });
      } catch (error) {
        publish(error instanceof Error ? error.message : "连接失败");
      }
    }
  }
}

module.exports = { activate, deactivate: disconnect };
