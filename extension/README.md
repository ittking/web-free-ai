# web-free-ai for VS Code

Connect Claude and Gemini to a trusted local VS Code folder through your own Worker.

1. Open a trusted local folder and select **web-free-ai** in the Activity Bar.
2. Enter the Worker base URL and deployment token, then select **连接当前窗口**.
3. In Claude or Gemini, use the configured connector and call `list_projects` to find the window.

File access starts in read-only mode. Enable **允许写入当前项目** when you want to allow edits. Enable **允许在当前窗口执行 Shell** and reconnect to run commands. Shell commands run as the local user from the project directory without individual prompts.

Upgrading from FKClaude? Disable or uninstall `local.fkclaude`, install `local.web-free-ai`, then re-enter the Worker URL and token.
