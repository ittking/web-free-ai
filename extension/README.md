# fkclaude for VS Code

Open a trusted local folder, open **fkclaude** in the Activity Bar, then enter the base URL of your Worker and its deployment token. Click **连接当前窗口**. Claude will see this window when it calls `list_projects`.

Only enable **允许 Claude 写入当前项目** when you want this window to accept file edits. Reopening the same authorized workspace can reconnect in read-only mode. Disconnect from the panel at any time.

To run scripts or Git commands, enable **允许 Claude 在当前窗口执行 Shell** and reconnect. After you enable Shell for the window, commands run without individual prompts. Commands run non-interactively under the local user and start in that project directory.
