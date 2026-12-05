---
name: claude-fkclaude-setup
description: "Use Ego Lite and Gmail to register a personal Claude account with an @oopc.cc alias and configure FKClaude, switch to a specified Claude account, sign out of the current session, or check registered accounts for access-hold notices and update the desktop Markdown table."
---

# Claude 账号与 FKClaude

使用 [本机脚本](scripts/claude-ego.mjs)。从 Skill 目录执行下列命令，或用脚本的绝对路径。需要 Node.js、Ego Lite，以及在 Ego Lite 内已登录并接收 `@oopc.cc` 转发邮件的 Gmail。

## 创建账号并配置 FKClaude

本机使用者已确认成年，并授权此私人 Skill 在 Claude 显示同意页时提交注册条款。运行以下命令即可。

```bash
node scripts/claude-ego.mjs register
```

脚本在 `A–Z` 和 `0–9` 中随机取 11 个字符，作为 `@oopc.cc` 邮箱前缀。经 Gmail 最新登录邮件验证后，选择个人免费方案，关闭模型改进，用邮箱前缀作名称并跳过职业引导。随后连接 `https://fkclaude.oopc.cc/mcp`，使用 Bearer 密钥认证，将两组工具权限设置为 **Always allow**，刷新并逐项核对。Claude 工具权限和 VS Code 侧的 Shell 审批分别生效。

脚本自动读取本机钥匙串中服务名 `claude-fkclaude-setup.api-key`、账户名 `FKClaude` 的密钥。没有该条目时，可通过运行环境的 `FKCLAUDE_API_KEY` 提供密钥，也可在交互式终端按隐藏提示输入。密钥和一次性登录链接只用于对应表单。

确认 Connector 已连接且权限已保存后，才更新桌面的账号表。Ego Lite 如要求手动登录或验证，按提示交接浏览器；恢复时把同一邮箱加在命令末尾。如果页面显示该账号访问暂停，报告状态并结束本次运行。该流程创建的是 Claude Free 个人账户。Claude Code 的访问资格取决于 Anthropic 方案。

## 切换登录

```bash
node scripts/claude-ego.mjs switch user@oopc.cc
```

使用用户指定的邮箱。通过 Gmail 的新登录邮件切换，最后核对 Claude 账号菜单中的完整邮箱。

## 退出当前账号

```bash
node scripts/claude-ego.mjs logout
```

用户要求退出时单独运行。支持账号菜单、账号设置页和访问暂停页的退出入口，执行后确认已回到登录页。这个命令只操作当前 Claude 会话，不需要查 Gmail、读取 FKClaude 密钥或修改桌面表格。

## 检查访问暂停

```bash
node scripts/claude-ego.mjs check-holds
```

默认检查桌面表格中的全部账号。可在命令末尾加一个邮箱进行单独查询。脚本在 Gmail 打开 Claude 访问暂停通知，核对原始收件人和 Anthropic 发件域及签署域，然后更新对应行。找不到通知表示「未发现暂停通知」。已核实的暂停记录会保留。此模式只查邮件，保持注册时间原值。桌面文档仍只包含账号、封号状态和注册时间三列。
