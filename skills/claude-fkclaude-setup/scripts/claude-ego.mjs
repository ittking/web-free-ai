#!/usr/bin/env node

import { randomInt } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const usage = `用法
  node claude-ego.mjs register [别名@oopc.cc]
  node claude-ego.mjs switch 邮箱
  node claude-ego.mjs logout
  node claude-ego.mjs check-holds [邮箱]

register 用 A–Z 和 0–9 随机生成 11 位 @oopc.cc 邮箱前缀，也可传入指定别名继续该账号。
Claude 显示条款和年龄确认页时，脚本按本机使用者的既有授权提交。
注册需要 Ego Lite 中已登录接收转发的 Gmail。FKClaude 密钥可以从
macOS 钥匙串、FKCLAUDE_API_KEY 环境变量或终端的隐藏提示获取。
switch 仅登录目标账号。logout 仅退出当前 Claude 登录会话。
check-holds 从 Gmail 检查访问暂停通知并更新桌面表格。
不指定邮箱时检查表格中的全部账号。也可指定一个邮箱查询。`;

function generateEmailPrefix() {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  return Array.from({ length: 11 }, () => alphabet[randomInt(alphabet.length)]).join("");
}

function parseArgs(args) {
  const [mode, ...rest] = args;
  if (mode === "register") {
    const positional = rest.filter(arg => arg !== "--accept-terms");
    if (rest.length - positional.length > 1 || positional.length > 1) throw new Error(usage);
    const email = positional[0] ?? `${generateEmailPrefix()}@oopc.cc`;
    if (!/^[a-z\d][a-z\d._+-]{0,63}@oopc\.cc$/i.test(email)) throw new Error("注册需要有效的 @oopc.cc 别名。");
    return { mode, email };
  }
  if (mode === "switch" && rest.length === 1 && /^[\w.+-]+@[a-z\d.-]+\.[a-z\d-]+$/i.test(rest[0])) {
    return { mode, email: rest[0] };
  }
  if (mode === "logout" && rest.length === 0) return { mode };
  if (mode === "check-holds" && (rest.length === 0 || (rest.length === 1 && /^[\w.+-]+@[a-z\d.-]+\.[a-z\d-]+$/i.test(rest[0])))) {
    return { mode, email: rest[0] };
  }
  throw new Error(usage);
}

function readKey() {
  const envKey = process.env.FKCLAUDE_API_KEY?.trim();
  if (envKey) return envKey;
  if (process.platform === "darwin") {
    const stored = spawnSync("/usr/bin/security", [
      "find-generic-password", "-a", "FKClaude", "-s", "claude-fkclaude-setup.api-key", "-w",
    ], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    if (stored.status === 0 && stored.stdout.trim()) return stored.stdout.trim();
  }
  if (!process.stdin.isTTY) throw new Error("请设置 FKCLAUDE_API_KEY 或在终端运行以输入密钥。");
  const result = spawnSync("/bin/bash", ["-c",
    'IFS= read -rs -p "FKClaude API key: " key </dev/tty; rc=$?; printf "\\n" >&2; [ "$rc" = 0 ] && printf "%s" "$key"',
  ], { encoding: "utf8", stdio: ["inherit", "pipe", "inherit"] });
  if (result.status !== 0 || !result.stdout.trim()) throw new Error("需要 FKClaude API key。");
  return result.stdout.trim();
}

async function run(options) {
  const { mode, email, apiKey, record } = options;
  const { readFile, rename, unlink, writeFile } = await import("node:fs/promises");

  const title = "Claude 邮箱注册流程验证";
  const connector = "FKClaude";
  const server = "https://fkclaude.oopc.cc/mcp";
  const emailInput = 'input[placeholder="Enter your email"]';
  const nameInput = 'input[placeholder="Enter your name"]';
  const keyInput = 'input[placeholder="Paste your API key"]';
  const holdTitle = "Your account is on hold";
  const userMenu = 'button[data-testid="user-menu-button"]';
  const accountMenu = '[role="menu"][aria-label="Account"]';
  const improveSwitch = "loc=role:switch[name*='Help improve our AI models']";
  const subject = "Your secure link to Claude is here";
  const header = "| 账号 | 是否被封号 | 注册时间（台北时间，以验证邮件为准） |";
  const name = email?.split("@")[0];
  const button = label => `loc=role:button[name='${label}']`;
  const progress = message => console.log(message);

  const space = (await listTaskSpaces()).find(item => item.name === title);
  const task = !space ? await taskSpace(title)
    : space.ownership === "user" ? await claimTaskSpace(space.id)
      : space.ownership === "agentDelegatedToUser" ? await takeOverTaskSpace(space.id)
        : await taskSpace(space.id);
  let page;
  let stage = "查找 Claude 页面";
  let handedOff = false;

  async function click(where, selector, label, timeout = 10000) {
    await where.waitForSelector(selector, { state: "visible", timeout });
    await where.click(selector, { label });
  }

  async function handOff(message) {
    await task.handOff();
    handedOff = true;
    throw new Error(`${message}。操作完毕并交回控制后，可用原命令和同一邮箱继续`);
  }

  async function waitState(where, states, timeout = 15000) {
    try {
      await where.waitForFunction(spec => {
        const body = document.body?.innerText ?? "";
        return spec.some(([type, value]) => type === "css"
          ? !!document.querySelector(value)?.getClientRects().length
          : body.includes(value));
      }, states, { timeout });
    } catch {
      const challenge = await where.evaluate(() => {
        const text = document.body?.innerText ?? "";
        return location.hostname === "accounts.google.com" || /verify (that )?you are human|verify your phone|enter your phone|checking your browser|captcha|human verification/i.test(text);
      });
      if (challenge) await handOff("页面需要手动登录或验证");
      throw new Error("页面未进入预期步骤");
    }
    return where.evaluate(spec => {
      const body = document.body?.innerText ?? "";
      return spec.find(([type, value]) => type === "css"
        ? !!document.querySelector(value)?.getClientRects().length
        : body.includes(value))?.[1];
    }, states);
  }

  async function closeAccountMenu(where) {
    if (await where.evaluate(selector => !!document.querySelector(selector), accountMenu)) {
      await where.keyboard.press("Escape");
    }
  }

  async function openedAccountMenu(where) {
    await where.waitForSelector(userMenu, { state: "visible", timeout: 15000 });
    if (!await where.evaluate(selector => !!document.querySelector(selector), accountMenu)) {
      await click(where, userMenu, "打开 Claude 账号菜单");
    }
    await where.waitForSelector(accountMenu, { state: "visible", timeout: 7000 });
    return where.evaluate(selector => document.querySelector(selector)?.innerText.match(/[\w.+-]+@[a-z\d.-]+\.[a-z\d-]+/i)?.[0] ?? "", accountMenu);
  }

  async function openClaude() {
    const tabs = await task.tabs();
    const claude = tabs.find(tab => tab.active && /^https:\/\/claude\.ai(?:\/|$)/.test(tab.url))
      ?? tabs.find(tab => /^https:\/\/claude\.ai(?:\/|$)/.test(tab.url));
    if (claude) return claude.label ? task.page(claude.label) : task.adopt(claude.page);
    const blank = tabs.find(tab => tab.label && tab.url === "about:blank");
    const target = blank ? task.page(blank.label) : await task.newPage();
    await target.goto("https://claude.ai/");
    return target;
  }

  function taipeiStamp(date) {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    }).formatToParts(date);
    const p = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
  }

  async function getGmailPage() {
    const tab = (await task.tabs()).find(item => /^https:\/\/mail\.google\.com(?:\/|$)/.test(item.url));
    if (!tab) return task.newPage();
    return tab.label ? task.page(tab.label) : task.adopt(tab.page);
  }

  async function gotoGmailSearch(gmail, url) {
    // Gmail changes hash routes before replacing the previous response. Start
    // on a blank document so an empty result cannot come from another address.
    await gmail.goto("about:blank", { waitUntil: "commit" });
    await gmail.goto(url, { waitUntil: "commit", timeout: 25000 });
  }

  async function gmailMail(after, open) {
    const gmail = await getGmailPage();
    const query = `in:anywhere to:${email} subject:"${subject}"`;
    await gotoGmailSearch(gmail, "https://mail.google.com/mail/u/0/#search/" + encodeURIComponent(query));
    const spec = { subject, after };
    const mailRows = ({ subject, after }) => [...document.querySelectorAll('[role="row"],tr')]
      .map(row => row.innerText.split(subject + " | ")[1]?.match(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/)?.[0])
      .filter(stamp => stamp && (!after || stamp >= after)).sort();
    let stamps = [];
    for (let attempt = 0; attempt < 3 && !stamps.length; attempt += 1) {
      if (attempt) await gotoGmailSearch(gmail, "https://mail.google.com/mail/u/0/#search/" + encodeURIComponent(query));
      try {
        await gmail.waitForFunction(({ subject, after }) =>
          location.hostname === "accounts.google.com" ||
          [...document.querySelectorAll('[role="row"],tr')].some(row => {
            const stamp = row.innerText.split(subject + " | ")[1]?.match(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/)?.[0];
            return stamp && (!after || stamp >= after);
          }), spec, { timeout: 11000 });
      } catch {}
      if (await gmail.evaluate(() => location.hostname === "accounts.google.com")) {
        await handOff("请先在 Ego Lite 登录接收转发邮件的 Gmail");
      }
      stamps = await gmail.evaluate(mailRows, spec);
    }
    const stamp = after ? stamps.at(-1) : stamps[0];
    if (!stamp) throw new Error(after ? "Gmail 没找到本次新发的登录邮件" : "Gmail 没找到这个邮箱的验证邮件");
    if (!open) return { stamp };

    await click(gmail, `loc=role:row[name*='${subject} | ${stamp}']`, "打开本次 Claude 登录邮件");
    const signIn = "loc=role:link[name='Sign in']";
    await gmail.waitForSelector(signIn, { state: "visible", timeout: 10000 });
    if (!await gmail.evaluate(() => {
      const links = [...document.querySelectorAll("a")].filter(link => link.textContent.trim() === "Sign in" && link.getClientRects().length);
      return links.length === 1 && links[0].protocol === "https:" && links[0].hostname === "claude.ai";
    })) throw new Error("无法确认邮件的登录链接指向 claude.ai");
    const popup = gmail.waitForEvent("popup", { timeout: 12000 });
    await gmail.click(signIn, { label: "使用 Claude 邮件登录链接" });
    return { stamp, page: await popup };
  }

  async function logOut() {
    const logoutLink = 'a[href="/logout"], a[href^="/logout?"]';
    const signedOut = [["css", emailInput], ["text", "click the link sent to"]];
    const state = await waitState(page, [
      ...signedOut,
      ["css", logoutLink],
      ["css", userMenu],
    ]);
    if (signedOut.some(([, value]) => value === state)) return false;

    if (state === userMenu) await openedAccountMenu(page);
    await click(page, logoutLink, "退出当前 Claude 账号");
    await waitState(page, signedOut);
    return true;
  }

  async function logIn() {
    const state = await waitState(page, [
      ["text", holdTitle],
      ["css", userMenu],
      ["css", emailInput],
      ["text", "Signed in as"],
      ["text", "click the link sent to"],
    ]);
    if (state === holdTitle) throw new Error("Claude 显示当前账号访问暂停");
    if (state === userMenu) {
      const current = await openedAccountMenu(page);
      if (!current) throw new Error("Claude 未显示当前登录邮箱");
      if (current.toLowerCase() === email.toLowerCase()) {
        await closeAccountMenu(page);
        return null;
      }
      await click(page, "loc=href:/logout", "退出当前 Claude 账号");
      await waitState(page, [["css", emailInput]]);
    } else if (state === "Signed in as") {
      const sameEmail = await page.evaluate(address => document.body.innerText.includes(address), email);
      if (sameEmail && mode === "register") return null;
      await click(page, "loc=role:link[name='Sign out']", "退出当前设置中的账号");
      await waitState(page, [["css", emailInput]]);
    } else if (state === "click the link sent to") {
      const change = await page.evaluate(() => [...document.querySelectorAll("button")].map(b => b.innerText.trim())
        .find(label => ["Use a different email", "Change email address"].includes(label)));
      if (!change) throw new Error("找不到更换登录邮箱的按钮");
      await click(page, button(change), "返回邮箱输入页");
    }

    await page.fill(emailInput, email);
    const after = taipeiStamp(new Date());
    const submit = await page.evaluate(() => [...document.querySelectorAll("form button")].map(b => b.innerText.trim())
      .find(label => ["Continue with email", "Verify email address"].includes(label)));
    if (!submit) throw new Error("找不到发送登录邮件的按钮");
    await click(page, button(submit), "发送 Claude 登录邮件");
    await waitState(page, [["text", "click the link sent to"]]);
    progress(`正在 Gmail 查找发给 ${email} 的新邮件。`);
    const result = await gmailMail(after, true);
    page = result.page;
    return result.stamp;
  }

  async function finishOnboarding() {
    const steps = [
      ["text", holdTitle],
      ["css", userMenu],
      ["text", "Let’s create your account"],
      ["text", "How are you planning to use Claude?"],
      ["text", "Plans that grow with you"],
      ["text", "Get the most out of Claude on your desktop"],
      ["text", "Before your first chat"],
      ["css", nameInput],
      ["text", "What kind of work do you do?"],
    ];
    let previous;
    while (true) {
      const state = await waitState(page, steps.filter(([, value]) => value !== previous), 18000);
      if (state === holdTitle) throw new Error("Claude 显示正在设置的账号访问暂停");
      if (state === userMenu) return;
      if (state === "Let’s create your account") {
        const terms = "loc=role:checkbox[name*='at least 18 years of age']";
        const checked = await page.evaluate(() => {
          const box = [...document.querySelectorAll('[role="checkbox"]')].find(node => /at least 18 years of age/.test(node.getAttribute('aria-label') || node.closest('label')?.innerText || ""));
          return box?.getAttribute("aria-checked") === "true";
        });
        if (!checked) await click(page, terms, "确认条款与年龄");
        await click(page, button("Create account"), "创建 Claude 账号");
      } else if (state === "How are you planning to use Claude?") {
        await click(page, "loc=role:button[name*='For personal use']", "选择个人使用");
      } else if (state === "Plans that grow with you") {
        await click(page, button("Use Claude for free"), "选择免费方案");
      } else if (state === "Get the most out of Claude on your desktop") {
        await click(page, button("Skip"), "跳过桌面应用下载");
      } else if (state === "Before your first chat") {
        const checked = () => page.evaluate(() => {
          const node = [...document.querySelectorAll('[role="switch"]')].find(item => (item.getAttribute('aria-label') || item.closest('li')?.innerText || '').includes("Help improve our AI models"));
          return node?.getAttribute("aria-checked");
        });
        await page.waitForSelector(improveSwitch, { state: "visible", timeout: 10000 });
        if (await checked() === "true") await click(page, improveSwitch, "关闭模型改进选项");
        if (await checked() !== "false") throw new Error("模型改进设置未确认关闭");
        await click(page, button("Continue"), "提交隐私偏好");
        const next = await waitState(page, steps.filter(([, value]) => value !== state), 9000)
          .catch(error => { if (handedOff) throw error; return null; });
        if (!next) await handOff("隐私设置仍停在原页，请手动点击 Continue");
      } else if (state === nameInput) {
        await page.fill(nameInput, name);
        await click(page, button("Continue"), "提交邮箱前缀作为名称");
      } else if (state === "What kind of work do you do?") {
        const label = await page.evaluate(() => [...document.querySelectorAll("button")]
          .map(node => node.innerText.trim()).find(text => text === "Skip" || text === "Set up later"));
        if (!label) throw new Error("找不到跳过职业角色的按钮");
        await click(page, button(label), "跳过职业角色设置");
      }
      previous = state;
    }
  }

  async function contextRef(root, target) {
    const snapshot = (await page.snapshot({ scope: "full_page" })).split("\n");
    const start = snapshot.findIndex(root);
    if (start < 0) throw new Error("未找到预期的对话框或菜单");
    const rootIndent = snapshot[start].search(/\S/);
    for (let i = start + 1; i < snapshot.length && snapshot[i].search(/\S/) > rootIndent; i += 1) {
      if (target(snapshot[i], snapshot[i + 1] ?? "", snapshot[i + 2] ?? "")) {
        return "@" + snapshot[i].match(/\[ref=(\d+)/)?.[1];
      }
    }
    throw new Error("未找到预期的按钮或选项");
  }

  async function configureConnector() {
    await click(page, "loc=href:/plugins", "打开 Claude 插件页");
    const add = "loc=css:button[aria-label='Add']";
    await page.waitForSelector(add, { state: "visible", timeout: 10000 });
    const existing = 'button[aria-label="View FKClaude"]';
    if (await page.evaluate(selector => !!document.querySelector(selector), existing)) {
      await click(page, existing, "打开已添加的 FKClaude");
    } else {
      await click(page, add, "打开插件添加菜单");
      const menuChoice = await contextRef(line => /menu "Add/.test(line),
        (line, next, later) => /menuitem \[ref=/.test(line) && (/Add custom connector/.test(next) || /Add custom connector/.test(later)));
      await page.click(menuChoice, { label: "选择添加自定义连接器" });
      const url = 'input[placeholder="https://mcp.example.com/mcp"]';
      await page.waitForSelector(url, { state: "visible", timeout: 10000 });
      await page.fill(url, server);
      await click(page, button("Continue"), "验证 FKClaude 地址");
      await page.waitForSelector(keyInput, { state: "visible", timeout: 15000 });
      if (!await page.evaluate(url => {
        const text = document.querySelector('[role="dialog"]')?.innerText ?? "";
        return text.includes(url) && text.includes("Authorization: Bearer");
      }, server)) throw new Error("FKClaude 表单未显示预期地址和 Bearer 认证");
      await page.fill("loc=role:textbox[name='Name']", connector);
      try { await page.fill(keyInput, apiKey); } catch { throw new Error("无法填入 FKClaude 密钥"); }
      const submit = await contextRef(line => /dialog "Add custom connector/.test(line),
        line => /button \[ref=\d+, loc=role:button\[name="Add"\]/.test(line));
      await page.click(submit, { label: "提交 FKClaude 连接器" });
    }

    const permissions = "loc=css:main nav a[href$='/permissions']";
    await page.waitForSelector(permissions, { state: "visible", timeout: 25000 });
    if (!await page.evaluate(() => {
      const text = document.querySelector("main")?.innerText ?? "";
      return text.includes("FKClaude") && text.includes("fkclaude.oopc.cc") && text.includes("Connected");
    })) throw new Error("FKClaude 未显示为 Connected，请核对连接和密钥");
    await click(page, permissions, "打开 FKClaude 工具权限");

    const groups = ["Read-only tools", "Write/delete tools"];
    const isGroupAllowed = group => page.evaluate(label => [...document.querySelectorAll('button[aria-label$="permission for all tools"]')]
      .some(node => node.getAttribute("aria-label").startsWith("Always allow, " + label)), group);
    for (const group of groups) {
      const bulk = `loc=role:button[name*='${group}: permission for all tools']`;
      await page.waitForSelector(bulk, { state: "visible", timeout: 10000 });
      if (await isGroupAllowed(group)) continue;
      await click(page, bulk, "打开工具组权限菜单");
      const allow = await contextRef(line => /menu ".*(?:Needs approval|Mixed|Blocked|Always allow)/.test(line),
        (line, next, later) => /menuitemradio \[ref=/.test(line) && !/menuitemradio/.test(next) && /text "Always allow"/.test(next + later));
      await page.click(allow, { label: "将这组工具设为始终允许" });
      await page.waitForFunction(label => [...document.querySelectorAll('button[aria-label$="permission for all tools"]')]
        .some(node => node.getAttribute("aria-label").startsWith("Always allow, " + label)), group, { timeout: 6000 });
    }
    await page.reload();
    await page.waitForFunction(() => [...document.querySelectorAll('button[aria-label$="permission for all tools"]')]
      .filter(node => node.getAttribute("aria-label").startsWith("Always allow")).length === 2, undefined, { timeout: 15000 });
    const tools = await page.evaluate(() => [...document.querySelectorAll('[role="radiogroup"]')]
      .filter(node => node.getAttribute("aria-label") !== "Mode")
      .map(node => [...node.querySelectorAll('input[type="radio"]')].find(input => input.checked)?.value));
    if (tools.length < 7 || tools.some(value => value !== "allow")) throw new Error("刷新后未确认全部 FKClaude 工具权限");
    return tools.length;
  }

  async function readRecord() {
    try {
      const contents = await readFile(record, "utf8");
      if (!contents.startsWith(header + "\n")) throw new Error("桌面表格的表头与脚本预期不符");
      return contents;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return header + "\n| --- | --- | --- |\n";
    }
  }

  function recordRow(contents) {
    return contents.split("\n").find(line => line.split("|")[1]?.trim().toLowerCase() === email.toLowerCase());
  }

  async function saveRecord(original, next) {
    if (next === original) return;
    const temp = record + "." + process.pid + ".tmp";
    try {
      await writeFile(temp, next, { mode: 0o600, flag: "wx" });
      await rename(temp, record);
    } finally {
      await unlink(temp).catch(() => {});
    }
  }

  async function updateRecord(stamp) {
    const original = await readRecord();
    if (recordRow(original)) return;
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(stamp ?? "")) throw new Error("没有可核实的注册时间");
    const row = `| ${email} | 否（上次验证） | ${stamp} |`;
    await saveRecord(original, original.trimEnd() + "\n" + row + "\n");
  }

  async function checkHolds() {
    const subjects = ["Your access to Claude is on hold", "Your access to Cloud is on hold"];
    const hold = "访问暂停（邮件通知）";
    const clear = "未发现暂停通知";
    const original = await readRecord();
    const rows = original.split("\n").slice(2).map(line => line.split("|"));
    const addresses = email ? [email.toLowerCase()] : [...new Set(rows.map(parts => parts[1]?.trim().toLowerCase()).filter(Boolean))];
    if (!addresses.length) throw new Error("桌面表格没有待查询的账号");

    const browserTabs = await task.tabs();
    const activeClaude = browserTabs.find(tab => tab.active && /^https:\/\/claude\.ai\//.test(tab.url))
      ?? browserTabs.find(tab => /^https:\/\/claude\.ai\//.test(tab.url));
    const keep = activeClaude ? activeClaude.label ?? (await task.adopt(activeClaude.page)).label : null;
    const gmail = await getGmailPage();

    async function searchState() {
      await gmail.waitForFunction(terms => {
        const main = document.querySelector('[role="main"]');
        return location.hostname === "accounts.google.com" || !!main &&
          (/找不到与您的搜索匹配的邮件|没有符合|No conversations found|No messages matched|No results found/i.test(main.innerText)
            || [...main.querySelectorAll('tr[role="row"]')].some(row => terms.some(subject => row.innerText.includes(subject))));
      }, subjects, { timeout: 25000 });
      if (await gmail.evaluate(() => location.hostname === "accounts.google.com")) {
        await handOff("请先在 Ego Lite 登录接收转发邮件的 Gmail");
      }
      return (await gmail.snapshot({ scope: "full_page" })).split("\n");
    }

    async function messageMatches(address) {
      const detailsPattern = /button "(?:显示详细信息|Show details)" \[ref=(\d+)/i;
      await gmail.waitForFunction(terms => {
        const main = document.querySelector('[role="main"]');
        return !!main && !main.querySelector('tr[role="row"]') && [...main.querySelectorAll('h2')].some(node => terms.includes(node.innerText.trim()));
      }, subjects, { timeout: 10000 });
      const snapshot = (await gmail.snapshot({ scope: "full_page" })).split("\n");
      const buttons = snapshot.map(line => line.match(detailsPattern)?.[1]).filter(Boolean);
      if (!buttons.length) return false;

      for (const ref of buttons) {
        await gmail.click("@" + ref, { label: "展开邮件发件人和收件人" });
        const matched = await gmail.evaluate(({ address, subjects }) => {
          const visible = node => !!node.getClientRects().length && getComputedStyle(node).visibility !== "hidden";
          const cells = [...document.querySelectorAll("tr")].filter(visible).map(row => [...row.cells].map(cell => cell.innerText.trim()));
          const normalize = label => label?.replace(/[：:]$/, "").toLowerCase();
          const value = names => cells.find(row => names.includes(normalize(row[0])))?.[1] ?? "";
          const from = value(["from", "发件人", "寄件者"]);
          const to = value(["to", "收件人", "收件者"]);
          const subject = value(["subject", "主题", "主旨"]);
          const signed = value(["signed-by", "署域", "签署域", "簽署者"]);
          const trusted = /(?:^|\.)anthropic\.com$|(?:^|\.)claude\.ai$/i;
          const senders = from.match(/[\w.+-]+@[a-z\d.-]+\.[a-z\d-]+/gi) ?? [];
          const recipients = (to.match(/[\w.+-]+@[a-z\d.-]+\.[a-z\d-]+/gi) ?? []).map(mail => mail.toLowerCase());
          return subjects.includes(subject) && recipients.includes(address) && senders.length === 1
            && trusted.test(senders[0].split("@")[1]) && trusted.test(signed);
        }, { address, subjects });
        if (matched) return true;
        await gmail.keyboard.press("Escape");
      }
      return false;
    }

    async function queryAddress(address) {
      if (!/^[\w.+-]+@[a-z\d.-]+\.[a-z\d-]+$/i.test(address)) throw new Error(`桌面表格里有无效邮箱：${address}`);
      const query = `in:anywhere to:${address} {${subjects.map(subject => `subject:"${subject}"`).join(" ")}}`;
      let searchUrl = "https://mail.google.com/mail/u/0/#search/" + encodeURIComponent(query);
      await gotoGmailSearch(gmail, searchUrl);
      let sawCandidate = false;
      const visited = new Set();
      while (!visited.has(searchUrl)) {
        visited.add(searchUrl);
        const snapshot = await searchState();
        const candidates = snapshot.filter(line =>
          /\brow "/.test(line) && subjects.some(subject => line.includes(subject)));
        sawCandidate ||= candidates.length > 0;
        for (let i = 0; i < candidates.length; i += 1) {
          const current = i === 0 ? snapshot : await searchState();
          const rows = current.filter(line => /\brow "/.test(line) && subjects.some(subject => line.includes(subject)));
          const ref = rows[i]?.match(/\[ref=(\d+)/)?.[1];
          if (!ref) throw new Error("Gmail 搜索结果在查询期间发生变化");
          await gmail.click("@" + ref, { label: "打开 Claude 访问暂停通知" });
          if (await messageMatches(address)) return hold;
          await gotoGmailSearch(gmail, searchUrl);
        }
        const next = (await searchState()).find(line => /button "(?:下一页结果|Older|Next page)" \[ref=\d+/.test(line));
        if (!next) return sawCandidate ? null : clear;
        const ref = next.match(/\[ref=(\d+)/)[1];
        await gmail.click("@" + ref, { label: "查看下一页通知" });
        const before = searchUrl;
        await gmail.waitForFunction(old => location.href !== old, before, { timeout: 8000 });
        searchUrl = await gmail.url();
      }
      throw new Error("Gmail 分页重复，无法确认查询结果");
    }

    const results = new Map();
    for (const address of addresses) {
      const outcome = await queryAddress(address);
      results.set(address, outcome);
      progress(`${address}  ${outcome ?? "发现候选邮件，但未核实发件方和收件地址，保留原状态"}`);
    }
    const next = original.split("\n").map((line, index) => {
      if (index < 2) return line;
      const cells = line.split("|");
      const outcome = results.get(cells[1]?.trim().toLowerCase());
      if (!outcome || (outcome === clear && /暂停（邮件通知）|已封|是（/.test(cells[2] ?? ""))) return line;
      cells[2] = ` ${outcome} `;
      return cells.join("|");
    }).join("\n");
    await saveRecord(original, next);
    await task.finish({ keep: keep ? [keep] : [] });
    progress(next !== original ? "已更新桌面表格。" : "桌面表格无需变更。");
  }

  try {
    if (mode === "check-holds") {
      stage = "查询 Gmail 访问暂停通知";
      await checkHolds();
      return true;
    }
    if (mode === "register") await readRecord();
    page = await openClaude();
    if (mode === "logout") {
      stage = "退出当前 Claude 账号";
      const changed = await logOut();
      await task.finish({ keep: [page.label] });
      progress(changed ? "已退出当前 Claude 账号，并回到登录页。" : "Claude 已处于未登录状态。");
      return true;
    }
    stage = "登录并核对邮箱";
    const stamp = await logIn();
    if (mode === "register") {
      stage = "完成个人免费账号设置";
      await finishOnboarding();
    }
    const current = await openedAccountMenu(page);
    if (current.toLowerCase() !== email.toLowerCase()) throw new Error("Claude 菜单显示的邮箱与目标不符");
    await closeAccountMenu(page);
    if (mode === "switch") {
      await task.finish({ keep: [page.label] });
      progress(`已登录 ${current}。`);
      return true;
    }

    const isFree = await page.evaluate(selector => document.querySelector(selector)?.innerText.includes("Free"), userMenu);
    if (!isFree) throw new Error("未在账号菜单确认 Free 方案");
    stage = "连接 FKClaude 并核对权限";
    const count = await configureConnector();
    stage = "更新桌面注册记录";
    const previousRecord = recordRow(await readRecord());
    const time = previousRecord ? null : stamp ?? (await gmailMail(null, false)).stamp;
    await updateRecord(time);
    await task.finish({ keep: [page.label] });
    progress(`已完成 ${current} 的注册设置，FKClaude 已连接，${count} 项权限均为 Always allow。桌面表格已更新。`);
    return true;
  } catch (error) {
    const escaped = String(error.message ?? error);
    const message = (apiKey ? escaped.split(apiKey).join("[密钥已隐藏]") : escaped)
      .replace(/https?:\/\/[^\s"'\]]*\?[^\s"'\]]+/g, "[已隐藏的链接]");
    console.error(`${stage}失败（${email ?? (mode === "logout" ? "当前会话" : "桌面表格中的账号")}，Ego Lite 空间 ${task.spaceId}）：${message}。`);
    process.exitCode = 1;
  }
}

function main() {
  const args = process.argv.slice(2);
  if (!args.length || args.includes("--help") || args.includes("-h")) {
    console.log(usage);
    return;
  }
  const options = parseArgs(args);
  options.record = join(homedir(), "Desktop", "Claude 账号注册记录.md");
  if (options.mode === "register") options.apiKey = readKey();
  const lock = join(homedir(), ".claude-ego.lock");
  let fd;
  try {
    fd = openSync(lock, "wx", 0o600);
  } catch (error) {
    if (error.code === "EEXIST") throw new Error(`已有脚本运行，或上次运行被强制中断。确认没有脚本运行后可删除 ${lock} 再试。`);
    throw error;
  }
  try {
    writeFileSync(fd, String(process.pid));
    const { FKCLAUDE_API_KEY, ...env } = process.env;
    const marker = "CLAUDE_EGO_COMPLETED";
    const result = spawnSync("ego-browser", ["nodejs"], {
      env, encoding: "utf8",
      input: `${run.toString()}\nconst completed = await run(${JSON.stringify(options)});\nif (completed) console.log(${JSON.stringify(marker)});\n`,
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (result.error) throw result.error;
    const stdout = result.stdout.split("\n");
    const stderr = result.stderr.split("\n");
    const completed = [...stdout, ...stderr].includes(marker);
    process.stdout.write(stdout.filter(line => line !== marker).join("\n"));
    process.stderr.write(stderr.filter(line => line !== marker).join("\n"));
    process.exitCode = result.status || (completed ? 0 : 1);
  } finally {
    closeSync(fd);
    unlinkSync(lock);
  }
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
