# web-free-ai

<img src="extension/icon.png" width="80" height="80" alt="web-free-ai Logo">

web-free-ai 是一个可自托管的开源 MCP 桥接项目，把 **Claude 网页版**和 **Gemini 网页版**连接到你本机的 VS Code。你可以查看哪些项目在线，选择一个窗口，然后让它读代码、编辑文件，或运行测试脚本和 Git 命令。家里和办公室即使打开了同名项目，也可以分别操作。

## 目前支持

| AI 客户端 | 连接地址 | 认证方式 |
| --- | --- | --- |
| Claude 网页版 | Worker 的 `/mcp` | 部署密钥（Bearer） |
| Gemini 网页版 | Worker 的 `/gemini/mcp` | OAuth |

两种客户端都通过同一个 VS Code 插件连接已授权的本地项目。使用自定义 MCP 连接器需要对应服务和账户支持。

## 项目怎么工作

| 组件 | 职责 |
| --- | --- |
| [Cloudflare Worker](worker/index.mjs) | 为 Claude 提供密钥认证，为 Gemini 提供 OAuth，使用 Durable Object 管理在线窗口并转发工具请求。 |
| [VS Code 扩展](extension/README.md) | 从本机主动连接 Worker，注册当前工作区，在授权范围内执行文件操作或 Shell 命令，并回传结果。 |

每个部署使用一个 `BRIDGE_TOKEN`，供 Claude 连接器和已授权的 VS Code 窗口共用。项目文件留在本机，所请求的文件内容和命令输出通过 Worker 回传给发起请求的客户端。

## MCP 工具

| 工具 | 用来做什么 | 所需权限 |
| --- | --- | --- |
| `list_projects` | 列出已连接的 VS Code 窗口，显示设备名、项目名、窗口编号和当前权限。 | 已连接 MCP |
| `list_files` | 查看目标项目的文件列表，可按通配符筛选。 | 文件读取 |
| `read_file` | 读取指定文本文件，可以从指定行开始，只读所需片段。 | 文件读取 |
| `search_code` | 在目标项目中搜索文字，返回匹配的文件和行号。 | 文件读取 |
| `edit_file` | 将文件中恰好出现一次的原文替换为新内容。 | 文件写入 |
| `write_file` | 新建文件，或用新内容覆盖整个文件。 | 文件写入 |
| `run_shell` | 运行非交互命令或多行脚本，例如执行测试、生成文件或运行 Git。结果包含退出码、标准输出和错误输出。 | Shell 执行 |

典型流程是先问「现在有哪些项目在线？」，再说「读取家里 Mac mini 上的 Pingo 项目的 README」。除 `list_projects` 外，每个工具都需要该窗口的 `target_id`。窗口关闭或更换工作区后，旧 ID 会失效。重连会分配新 ID。

## 安装与连接

1. 使用 Cloudflare CLI 支持的 Node.js 版本。运行 `npm ci` 和 `npm run build`，再运行 `npx cf auth login`。部署新实例时，在 [cloudflare.config.ts](cloudflare.config.ts) 中设置自己的 Worker 名称和域名，或清空 `domains` 并启用 `workersDev`。
2. 用 `openssl rand -hex 32` 生成随机密钥。首次部署时，将密钥以 `BRIDGE_TOKEN` 写入受限权限的临时 JSON 文件，再运行 `npx cf deploy --secrets-file <文件>`。部署后删除临时文件。也可以在 Cloudflare 的 **Settings → Variables and Secrets** 中维护这个密钥。
3. 执行 `npm run package:extension`，再在桌面版 VS Code 的扩展面板选择 **Install from VSIX**，安装 `dist/web-free-ai-*.vsix`。
4. 在 VS Code 打开一个受信任的本地文件夹。在 **web-free-ai** 面板输入 Worker 根地址（例如 `https://your-worker.example.com`）和密钥，再点「连接当前窗口」。
5. 在 Claude 网页添加自定义连接器，名称填 `web-free-ai`，地址使用 Worker 根地址加 `/mcp`。认证选择 **API key → Authorization: Bearer**，填同一把密钥。如果界面使用 **Request headers**，把 `Authorization` 的值设为 `Bearer <你的密钥>`。

### 从 FKClaude 升级

新版 VS Code 扩展 ID 为 `local.web-free-ai`。先禁用或卸载旧版 `local.fkclaude`，再安装新版 VSIX。在新版面板重新输入 Worker 根地址和部署密钥。已有 Worker 域名、Claude 的 `/mcp` 与 Gemini 的 `/gemini/mcp` 可以继续使用。

### Gemini 连接方式

在「关联应用 → 自定义 → Cloud MCP」的服务器网址填写 `https://your-worker.example.com/gemini/mcp`。客户端 ID 和客户端密钥留空，由 Gemini 自动注册。在 web-free-ai 授权页输入部署密钥，确认后返回 Gemini。Gemini 令牌仅用于该入口，Claude 继续使用 `/mcp`。两个入口使用目标窗口的同一套文件写入和 Shell 权限。

Cloudflare Worker 变量 `GEMINI_OAUTH_DISABLED` 设为 `true` 时，可单独关闭 Gemini 入口和 OAuth 路由。

Worker 的 `/healthz` 可用于检查服务是否可达。密钥应使用 32–256 个无空格的 ASCII 字符，保存在 Cloudflare Secret 和插件的密钥存储中。

## 权限与支持范围

- **读取**是连接后的默认权限。文件工具使用项目相对路径。
- **写入**需要在目标窗口勾选「允许写入当前项目」，然后重新连接。
- **Shell** 默认关闭，可在目标窗口单独开启。开启并连接后，该窗口收到的命令会直接执行。Shell 以本机用户权限运行，项目目录是起始目录。默认超时 30 秒，最多 120 秒。连接断开、切换项目或重新打开 VS Code 后，需要重新开启。
- **操作结果未知**时先检查项目。如果文件写入或 Shell 执行途中断线，Worker 不会自动重发。
- **工作区支持**限于受信任的单文件夹本地 VS Code 窗口。空窗口、多根工作区和 Remote SSH/WSL 窗口不会注册。

## 开发与验证

```sh
npm ci
npm test
npm run build
npm run package:extension
```

运行 `BRIDGE_TOKEN="$(openssl rand -hex 32)" npm run dev` 可启动本地模拟 Worker，默认地址为 `http://127.0.0.1:8788`。手动联调时，请先生成一个本地密钥，再把同一个值提供给启动命令和 VS Code 插件。

将 `WEB_FREE_AI_VSCODE` 设为 VS Code 可执行文件的路径后，可运行 `npm run test:vscode`。它会启动三个临时窗口，检查同名项目的编辑路由，以及关闭目标后旧 ID 是否失效。

## 许可证

本项目使用 [MIT 许可证](LICENSE)。
