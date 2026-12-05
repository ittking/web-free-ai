# fkclaude

在 Claude 网页中读取或编辑已经授权的本地 VS Code 项目。每个部署只需要一个随机密钥，多个窗口可以连到同一个 Worker。Worker 提供 MCP，Durable Object 将任务送给指定窗口，文件操作由插件在本机完成。

## 安装与连接

1. 使用 Cloudflare CLI 支持的 Node.js 版本（22.23+ 或 24.22+ 对应 LTS 版本）。本地运行 `npm ci` 和 `npm run build`。通过 `npx cf auth login` 登录。本项目部署使用 `https://fkclaude.oopc.cc`。自用部署请将 `cloudflare.config.ts` 中的自定义域名改为账号下的域名，或启用 `workers.dev`。
2. 用 `openssl rand -hex 32` 生成随机密钥。在首次部署时，将它写入受限权限的临时 JSON 文件（键为 `BRIDGE_TOKEN`），然后运行 `npx cf deploy --secrets-file <文件>`。部署后删除临时文件。以后可在 Worker 的 **Settings → Variables and Secrets** 更新该密钥，或再次通过 CLI 部署。
3. 运行 `npm run package:extension`，在 VS Code 的扩展面板使用 **Install from VSIX** 安装 `dist/fkclaude-0.2.2.vsix`。
4. 每个要接入的窗口都打开一个受信任的本地文件夹。在 fkclaude 面板填 Worker **根地址**和密钥，再点击「连接当前窗口」。如需编辑，在该窗口勾选「允许 Claude 写入当前项目」再连接。
5. 在 Claude 网页添加自定义连接器，地址填 Worker 根地址加 `/mcp`，认证选择 API key 并以 `Authorization: Bearer` 发送同一把密钥。如果界面提供 **Request headers**，在此配置 `Authorization` 头并把值设为 `Bearer <你的密钥>`。

`/healthz` 可用于验证 Worker 已上线。插件地址不带 `/mcp`。密钥应使用 32–256 个无空格的 ASCII 字符，不写入 URL 或项目配置。

## 窗口与项目

- `list_projects` 返回在线且已授权的窗口。项目名、设备名和窗口短编号帮助辨认，同名项目按不同的 `target_id` 处理。
- 文件工具和 `run_shell` 都需要 `target_id`。关窗、断线或更换工作区会令原目标失效。重连会产生新 ID。
- 要运行脚本或 Git，在目标 VS Code 窗口勾选「允许 Claude 在当前窗口执行 Shell」，点击连接。开启后，发往该窗口的命令会直接执行。连接断开、切换项目或重新打开 VS Code 后需重新开启。
- `run_shell` 支持非交互命令和多行脚本，返回退出码、stdout、stderr 和截断状态。默认 30 秒，最多 120 秒。命令以插件所在机器的当前用户权限运行，起始目录为所选项目。脚本自身能改变目录和访问该用户可访问的资源。
- 如果写入或 Shell 命令发出后断线，先检查项目确认结果。Worker 不重发这些操作。
- 当前支持单文件夹的本地 VS Code 窗口。空窗口、多根工作区和 Remote SSH/WSL 窗口不会注册。曾授权的工作区重新打开时可以只读重连。

## 开发与验证

```sh
npm ci
npm test
npm run build
npm run package:extension
```

本地模拟部署可用 `BRIDGE_TOKEN="$(openssl rand -hex 32)" npm run dev`，默认监听 `127.0.0.1:8788`。要在 VS Code 中手动连接，请先生成并保留要粘贴到插件里的同一个密钥。

真实编辑器回归可设置 `FKCLAUDE_VSCODE` 为 VS Code 应用可执行文件路径，再运行 `npm run test:vscode`。测试会启动三个临时 VS Code 窗口，验证两个同名项目的路由、关闭目标后旧 ID 失效，以及剩余窗口仍可写。

原始 ZIP 和 VSIX 保存在 `original/`。
