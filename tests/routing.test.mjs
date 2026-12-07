import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createRuntime } from "../worker/dev.mjs";
import { connectGemini } from "./gemini-oauth.mjs";
import bridge from "../extension/bridge.js";
import workspace from "../extension/workspace.js";

const { WindowConnection, websocketUrl } = bridge;
const { createWorkspace } = workspace;

async function waitFor(check) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const value = await check();
    if (value) return value;
    await delay(30);
  }
  assert.fail("Timed out waiting for expected state");
}

function fakeEditor(root, name) {
  const uri = (fsPath) => ({ fsPath, toString: () => fsPath });
  const folder = { name, uri: uri(root) };
  const files = new Map();
  const vscode = {
    Uri: { file: uri },
    Position: class { constructor(line, character) { this.line = line; this.character = character; } },
    Range: class {},
    WorkspaceEdit: class {
      changes = [];
      createFile(target) { this.changes.push({ target, operation: "create" }); }
      insert(target, _position, content) { this.changes.push({ target, content }); }
      replace(target, _range, content) { this.changes.push({ target, content }); }
    },
    workspace: {
      isTrusted: true,
      workspaceFolders: [folder],
      async openTextDocument(target) {
        const value = files.get(target.fsPath) ?? await readFile(target.fsPath, "utf8");
        return {
          getText: () => value,
          positionAt: (position) => position,
          isDirty: false,
          version: 1,
          async save() {
            if (files.has(target.fsPath)) {
              await writeFile(target.fsPath, files.get(target.fsPath));
              files.delete(target.fsPath);
            }
            return true;
          },
        };
      },
      async applyEdit(edit) {
        for (const change of edit.changes) {
          if (change.operation === "create") await writeFile(change.target.fsPath, "", { flag: "wx" });
          else files.set(change.target.fsPath, change.content);
        }
        return true;
      },
    },
  };
  return { vscode, folder };
}

test("same-named windows are independently addressable and closed targets never fall back", async (t) => {
  const token = randomBytes(32).toString("hex");
  const runtime = createRuntime(token);
  t.after(() => runtime.dispose());
  const url = new URL(await runtime.ready);
  const scratch = await mkdtemp(join(tmpdir(), "fkclaude-routing-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const windows = [];
  t.after(() => windows.forEach((item) => item.stop()));

  async function rpc(method, params, auth = token, path = "/mcp") {
    const response = await fetch(new URL(path, url), {
      method: "POST",
      headers: { Authorization: `Bearer ${auth}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (!response.ok) return { status: response.status };
    return response.json();
  }
  const call = (name, args) => rpc("tools/call", { name, arguments: args });
  const projects = async () => (await call("list_projects")).result.structuredContent.projects;
  const create = async (device, dir, name, writable = true, windowId = randomUUID(), beforeExecute, shellEnabled = false) => {
    const folder = join(scratch, dir, name);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "README.md"), "before\n");
    const editor = fakeEditor(folder, name);
    const scope = createWorkspace(editor.vscode, editor.folder, writable, shellEnabled);
    const connection = new WindowConnection({
      url, token, registration: { windowId, device, project: name, writable, shellEnabled }, valid: scope.valid, status() {},
      async execute(tool, args, assertActive, signal, deadline) {
        await beforeExecute?.();
        return scope.execute(tool, args, assertActive, signal, deadline);
      },
    });
    windows.push(connection);
    connection.start();
    return { folder, editor, connection, windowId };
  };

  assert.deepEqual(await rpc("tools/list", {}, "incorrect"), { status: 401 });
  const identity = (await rpc("initialize", { protocolVersion: "2025-11-25" })).result.serverInfo;
  assert.equal(identity.name, "web-free-ai");
  assert.equal(identity.title, "web-free-ai");
  const inline = identity.icons[0].src;
  assert.match(inline, /^data:image\/png;base64,/);
  const inlinePng = Buffer.from(inline.split(",")[1], "base64");
  assert.ok(inlinePng.length < 10_000);
  assert.ok(JSON.stringify(identity).length < 16_000);
  const icon = await fetch(identity.icons[1].src);
  assert.equal(icon.headers.get("content-type"), "image/png");
  const png = Buffer.from(await icon.arrayBuffer());
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.deepEqual(png, inlinePng);
  assert.equal(png.readUInt32BE(16), 64);
  assert.equal(png.readUInt32BE(20), 64);
  assert.equal(png.readUInt8(25), 6, "Worker icon must use RGBA");
  assert.equal((await rpc("tools/list")).result.tools.length, 7);
  const local = await create("Laptop", "first", "Pingo");
  const remote = await create("Mac mini", "second", "Pingo", true, undefined, undefined, true);
  const notes = await create("Laptop", "third", "Notes", false);
  const listed = await waitFor(async () => {
    const items = await projects();
    return items.length === 3 && items;
  });
  const first = listed.find((item) => item.device === "Laptop" && item.project === "Pingo");
  const second = listed.find((item) => item.device === "Mac mini");
  const third = listed.find((item) => item.project === "Notes");
  assert.notEqual(first.target_id, second.target_id);
  const oauth = await connectGemini(url, token);
  const gemini = (name, args) => rpc("tools/call", { name, arguments: args }, oauth.access_token, "/gemini/mcp");
  assert.deepEqual(await rpc("tools/list", {}, oauth.access_token), { status: 401 });
  assert.deepEqual(await rpc("tools/list", {}, token, "/gemini/mcp"), { status: 401 });
  assert.deepEqual((await gemini("list_projects")).result.structuredContent.projects, listed);
  assert.equal((await gemini("write_file", { target_id: second.target_id, path: "gemini.txt", content: "Gemini" })).result.isError, false);
  assert.equal((await gemini("read_file", { target_id: second.target_id, path: "gemini.txt" })).result.content[0].text, "Gemini");
  await assert.rejects(access(join(local.folder, "gemini.txt")), { code: "ENOENT" });
  const geminiShell = (await gemini("run_shell", { target_id: second.target_id, command: "printf gemini" })).result;
  assert.equal(JSON.parse(geminiShell.content[0].text).stdout, "gemini");

  const patch = { path: "README.md", old_text: "before", new_text: "second window only" };

  assert.equal(first.shell_enabled, false);
  assert.equal(second.shell_enabled, true);
  const blocked = { target_id: first.target_id, command: "printf blocked > blocked.txt" };
  assert.match((await call("run_shell", blocked)).result.content[0].text, /SHELL_DISABLED/);
  await assert.rejects(access(join(local.folder, "blocked.txt")), { code: "ENOENT" });
  assert.equal(remote.editor.vscode.window, undefined);

  await writeFile(join(remote.folder, "generate.sh"), "printf generated > generated.txt\n");
  const command = "sh ./generate.sh && git init -q && git add generated.txt && git -c user.name=Test -c user.email=test@example.invalid commit -qm generated && git log -1 --format=%s";
  const executed = (await call("run_shell", { target_id: second.target_id, command })).result;
  assert.equal(executed.isError, false, executed.content[0].text);
  const report = JSON.parse(executed.content[0].text);
  assert.equal(report.exit_code, 0, report.stderr);
  assert.equal(report.stdout.trim(), "generated");
  assert.equal(await readFile(join(remote.folder, "generated.txt"), "utf8"), "generated");
  await assert.rejects(access(join(local.folder, "generated.txt")), { code: "ENOENT" });
  await assert.rejects(access(join(local.folder, ".git")), { code: "ENOENT" });

  const timeout = (await call("run_shell", { target_id: second.target_id, command: "sleep 5; printf late > late.txt", timeout_seconds: 1 })).result;
  assert.equal(JSON.parse(timeout.content[0].text).status, "timed_out");
  await assert.rejects(access(join(remote.folder, "late.txt")), { code: "ENOENT" });

  assert.equal((await call("edit_file", patch)).error.code, -32602);
  assert.match((await call("edit_file", { ...patch, target_id: third.target_id })).result.content[0].text, /READ_ONLY/);
  assert.equal((await call("edit_file", { ...patch, target_id: second.target_id })).result.isError, false);
  assert.equal(await readFile(join(remote.folder, "README.md"), "utf8"), "second window only\n");
  assert.equal(await readFile(join(local.folder, "README.md"), "utf8"), "before\n");
  assert.equal(await readFile(join(notes.folder, "README.md"), "utf8"), "before\n");
  await symlink(join(local.folder, "README.md"), join(remote.folder, "other.txt"));
  assert.equal((await call("write_file", { target_id: second.target_id, path: "other.txt", content: "blocked" })).result.isError, true);
  assert.equal(await readFile(join(local.folder, "README.md"), "utf8"), "before\n");
  assert.equal((await call("read_file", { target_id: second.target_id, path: "README.md" })).result.content[0].text, "second window only\n");

  const running = call("run_shell", { target_id: second.target_id, command: "touch started.txt; sleep 1.2; touch after-close.txt" });
  await waitFor(() => access(join(remote.folder, "started.txt")).then(() => true, () => false));
  remote.connection.stop();
  assert.match((await running).result.content[0].text, /SHELL_RESULT_UNKNOWN/);
  await waitFor(async () => (await projects()).length === 2);
  await delay(1250);
  await assert.rejects(access(join(remote.folder, "after-close.txt")), { code: "ENOENT" });
  await assert.rejects(access(join(local.folder, "after-close.txt")), { code: "ENOENT" });
  assert.match((await call("run_shell", { ...blocked, target_id: second.target_id })).result.content[0].text, /TARGET_OFFLINE/);
  assert.match((await call("edit_file", { ...patch, target_id: second.target_id })).result.content[0].text, /TARGET_OFFLINE/);
  assert.equal(await readFile(join(local.folder, "README.md"), "utf8"), "before\n");
  assert.equal((await call("write_file", { target_id: first.target_id, path: "new.txt", content: "still online" })).result.isError, false);
  assert.equal(await readFile(join(local.folder, "new.txt"), "utf8"), "still online");

  assert.match((await gemini("write_file", { target_id: second.target_id, path: "offline.txt", content: "test" })).result.content[0].text, /TARGET_OFFLINE/);
  assert.equal((await oauth.revoke()).status, 200);
  assert.deepEqual(await gemini("list_projects"), { status: 401 });
  assert.equal((await rpc("tools/list")).result.tools.length, 7);

  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const replacement = await create("Mac mini", "fourth", "Pingo", true, remote.windowId, async () => {
    entered.resolve();
    await gate.promise;
  });
  t.after(() => gate.resolve());
  const fresh = await waitFor(async () => (await projects()).find((item) => item.device === "Mac mini"));
  assert.notEqual(fresh.target_id, second.target_id);
  assert.equal(fresh.shell_enabled, false);
  assert.match((await call("run_shell", { ...blocked, target_id: fresh.target_id })).result.content[0].text, /SHELL_DISABLED/);
  assert.match((await call("edit_file", { ...patch, target_id: second.target_id })).result.content[0].text, /TARGET_OFFLINE/);
  const inFlight = call("edit_file", { ...patch, target_id: fresh.target_id });
  await Promise.race([entered.promise, delay(4000, null, { ref: false }).then(() => assert.fail("Write did not reach its target"))]);
  replacement.connection.stop();
  const lost = await inFlight;
  assert.match(lost.result.content[0].text, /WRITE_RESULT_UNKNOWN/);
  gate.resolve();
  assert.equal(await readFile(join(replacement.folder, "README.md"), "utf8"), "before\n");

  local.editor.vscode.workspace.workspaceFolders = [remote.editor.folder];
  assert.equal((await call("edit_file", { ...patch, target_id: first.target_id })).result.isError, true);
  assert.equal(await readFile(join(local.folder, "README.md"), "utf8"), "before\n");
  assert.equal(await readFile(join(remote.folder, "README.md"), "utf8"), "second window only\n");
});

test("the extension requires the Worker base URL", () => {
  assert.equal(websocketUrl("https://fkclaude.example/"), "wss://fkclaude.example/agent");
  assert.equal(websocketUrl("http://127.0.0.1:8788"), "ws://127.0.0.1:8788/agent");
  for (const url of ["https://fkclaude.example/mcp", "https://fkclaude.example/?token=123", "http://fkclaude.example"]) {
    assert.throws(() => websocketUrl(url));
  }
});

test("disabling Gemini leaves Claude's MCP available", async (t) => {
  const token = randomBytes(32).toString("hex");
  const runtime = createRuntime(token, 0, { geminiDisabled: true });
  t.after(() => runtime.dispose());
  const url = await runtime.ready;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const response = await fetch(new URL("/mcp", url), { method: "POST", headers, body });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).result.tools.length, 7);
  for (const path of ["/gemini/mcp", "/.well-known/oauth-protected-resource/gemini/mcp",
    "/.well-known/oauth-authorization-server/gemini", "/gemini/oauth/authorize"]) {
    assert.equal((await fetch(new URL(path, url))).status, 404);
  }
});
