import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createRuntime } from "../../worker/dev.mjs";

const executable = process.env.WEB_FREE_AI_VSCODE ?? process.env.FKCLAUDE_VSCODE;
if (!executable) throw new Error("Set WEB_FREE_AI_VSCODE to the VS Code executable.");
const tmp = await mkdtemp(join(tmpdir(), "fkclaude-vscode-"));
const root = new URL("../../", import.meta.url);
const token = randomBytes(32).toString("hex");
const runtime = createRuntime(token);
const instances = [];
try {
  const url = new URL(await runtime.ready);
  async function call(name, args = {}) {
    const response = await fetch(new URL("/mcp", url), {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    assert.ok(response.ok);
    const result = (await response.json()).result;
    assert.ok(result);
    return result;
  }

  async function launch(id, device, project) {
    const base = join(tmp, id);
    const folder = join(base, project);
    await mkdir(folder, { recursive: true });
    const config = join(base, "test-config.json");
    await writeFile(config, JSON.stringify({ url: url.origin, token, device }), { mode: 0o600 });
    await writeFile(join(folder, "README.md"), "before\n");
    const child = spawn(executable, [
      "--user-data-dir", join(base, "user"), "--extensions-dir", join(base, "extensions"),
      "--disable-workspace-trust", "--disable-updates", "--skip-welcome", "--skip-release-notes",
      "--extensionDevelopmentPath=" + fileURLToPath(new URL("extension", root)),
      "--extensionTestsPath=" + fileURLToPath(new URL("tests/vscode/window.cjs", root)),
      folder,
    ], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, FKCLAUDE_TEST_CONFIG: config } });
    let diagnostics = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (data) => { diagnostics = (diagnostics + String(data)).slice(-3000); });
    }
    const done = new Promise((resolve) => {
      child.on("error", (error) => resolve({ error }));
      child.on("exit", (code, signal) => resolve({ code, signal }));
    });
    const instance = { child, done, folder, diagnostics: () => diagnostics };
    instances.push(instance);
    return instance;
  }

  async function list(count) {
    for (let index = 0; index < 160; index++) {
      const result = await call("list_projects");
      if (result.structuredContent.project_count === count) return result.structuredContent.projects;
      await delay(100);
    }
    assert.fail(`Expected ${count} registered windows\n` + instances.map((item) => item.diagnostics()).join("\n"));
  }

  const [laptop, mini, notes] = await Promise.all([
    launch("a", "Laptop", "Pingo"),
    launch("b", "Mac mini", "Pingo"),
    launch("c", "Laptop", "Notes"),
  ]);
  const projects = await list(3);
  const chosen = projects.find((item) => item.project === "Pingo" && item.device === "Mac mini");
  const other = projects.find((item) => item.project === "Pingo" && item.device === "Laptop");
  assert.notEqual(chosen.target_id, other.target_id);
  const patch = { target_id: chosen.target_id, path: "README.md", old_text: "before", new_text: "selected" };
  const edit = await call("edit_file", patch);
  assert.equal(edit.isError, false, JSON.stringify(edit));
  assert.equal(await readFile(join(mini.folder, "README.md"), "utf8"), "selected\n");
  assert.equal(await readFile(join(laptop.folder, "README.md"), "utf8"), "before\n");
  assert.equal(await readFile(join(notes.folder, "README.md"), "utf8"), "before\n");

  await writeFile(join(mini.folder, ".close-test-window"), "");
  await list(2);
  const stale = await call("edit_file", { ...patch, new_text: "must not be applied" });
  assert.match(stale.content[0].text, /TARGET_OFFLINE/);
  assert.equal(await readFile(join(laptop.folder, "README.md"), "utf8"), "before\n");
  const created = await call("write_file", { target_id: other.target_id, path: "nested/created.txt", content: "live window" });
  assert.equal(created.isError, false, JSON.stringify(created));
  assert.equal(await readFile(join(laptop.folder, "nested/created.txt"), "utf8"), "live window");
  assert.equal((await mini.done).code, 0, mini.diagnostics());
  console.log("Three real VS Code windows: listed independent targets, edited the selected Pingo only, rejected the closed target, and created a file in the other Pingo.");
} finally {
  await Promise.all(instances.map(async (item) => {
    await writeFile(join(item.folder, ".close-test-window"), "");
    const outcome = await Promise.race([item.done, delay(4000, null, { ref: false })]);
    if (!outcome) {
      item.child.kill("SIGTERM");
      await item.done;
    }
  }));
  await runtime.dispose();
  await rm(tmp, { recursive: true, force: true });
}
