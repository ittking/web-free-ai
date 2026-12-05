const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { access, readFile } = require("node:fs/promises");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const vscode = require("vscode");
const { WindowConnection } = require("../../extension/bridge.js");
const { createWorkspace } = require("../../extension/workspace.js");

async function run() {
  const folder = vscode.workspace.workspaceFolders?.[0];
  assert.ok(folder);
  assert.equal(vscode.workspace.isTrusted, true);
  const { url, token, device } = JSON.parse(await readFile(process.env.FKCLAUDE_TEST_CONFIG, "utf8"));
  const scope = createWorkspace(vscode, folder, true);
  const socket = new WindowConnection({
    url, token, registration: { device, project: folder.name, windowId: randomUUID(), writable: true },
    execute: scope.execute, valid: scope.valid, status() {},
  });
  socket.start();
  try {
    for (let index = 0; index < 300; index++) {
      try {
        await access(join(folder.uri.fsPath, ".close-test-window"));
        return;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      await delay(100);
    }
    assert.fail("Timed out waiting for the test orchestrator to close this window");
  } finally {
    socket.stop();
  }
}

module.exports = { run };
