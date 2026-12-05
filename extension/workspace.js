const fs = require("node:fs");
const path = require("node:path");
const { createShell } = require("./shell");

const excluded = "**/{node_modules,.git,dist,build,out}/**";
const windowsUnsafe = /(?:[<>|"*?]|[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$))/i;
const privateName = /^(?:\.git|\.ssh|\.vscode|\.env.*|\.dev\.vars.*|\.npmrc|\.netrc|\.git-credentials|.*\.(?:pem|key|p12|pfx)|id_(?:rsa|ed25519).*)$/i;

function resolvePath(root, relative) {
  if (typeof relative !== "string" || !relative || /[\\:\x00-\x1f]/.test(relative)) {
    throw new Error("请使用工作区内的相对文件路径。");
  }
  const parts = relative.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || privateName.test(part) || (process.platform === "win32" && windowsUnsafe.test(part)))) {
    throw new Error("拒绝访问此路径。");
  }
  let target = root;
  for (const [index, part] of parts.entries()) {
    target = path.join(target, part);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isSymbolicLink() ||
      (process.platform === "win32" && fs.realpathSync.native(target).toLowerCase() !== target.toLowerCase()) || (index < parts.length - 1 ? !stat.isDirectory() : !stat.isFile()) ||
      (index === parts.length - 1 && stat.nlink !== 1)) {
      throw new Error("拒绝访问链接或非普通文件。");
    }
  }
  return target;
}

function createWorkspace(vscode, folder, writable, shellEnabled = false) {
  const root = fs.realpathSync(folder.uri.fsPath);
  const identity = fs.statSync(root);
  let writeChain = Promise.resolve();
  const runShell = createShell(root, shellEnabled);

  function valid() {
    try {
      const current = vscode.workspace.workspaceFolders;
      if (!vscode.workspace.isTrusted || current?.length !== 1 || current[0].uri.toString() !== folder.uri.toString()) return false;
      const stat = fs.statSync(root);
      return fs.realpathSync(folder.uri.fsPath) === root && stat.dev === identity.dev && stat.ino === identity.ino;
    } catch {
      return false;
    }
  }

  async function files(glob) {
    const matches = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, glob || "**/*"), excluded, 2000);
    return matches.flatMap((uri) => {
      const relative = path.relative(folder.uri.fsPath, uri.fsPath).split(path.sep).join("/");
      try {
        resolvePath(root, relative);
        return [relative];
      } catch {
        return [];
      }
    }).sort();
  }

  async function document(relative) {
    const target = resolvePath(root, relative);
    if (fs.statSync(target).size > 2_000_000) throw new Error("文件过大。");
    return vscode.workspace.openTextDocument(vscode.Uri.file(target));
  }

  async function write(tool, args, assertActive) {
    if (!writable) throw new Error("当前窗口为只读。");
    assertActive();
    const target = resolvePath(root, args.path);
    const uri = vscode.Uri.file(target);
    const existing = fs.existsSync(target);
    const edit = new vscode.WorkspaceEdit();
    if (existing || tool === "edit_file") {
      const doc = await document(args.path);
      if (doc.isDirty) throw new Error("文件有未保存的本地修改。");
      const before = doc.getText();
      const version = doc.version;
      let after = args.content;
      if (tool === "edit_file") {
        const normalize = (text) => before.includes("\r\n") ? text.replace(/\r?\n/g, "\r\n") : text;
        const parts = before.split(normalize(args.old_text));
        if (parts.length !== 2) throw new Error("待替换文本必须恰好出现一次。");
        after = parts.join(normalize(args.new_text));
      }
      assertActive();
      resolvePath(root, args.path);
      if (doc.isDirty || doc.version !== version) throw new Error("文件已变化，请重新读取。");
      edit.replace(uri, new vscode.Range(doc.positionAt(0), doc.positionAt(before.length)), after);
    } else {
      edit.createFile(uri, { overwrite: false, ignoreIfExists: false });
      edit.insert(uri, new vscode.Position(0, 0), args.content);
    }
    assertActive();
    resolvePath(root, args.path);
    if (!(await vscode.workspace.applyEdit(edit))) throw new Error("VS Code 未能应用修改，请重新读取确认。");
    const changed = await vscode.workspace.openTextDocument(uri);
    assertActive();
    resolvePath(root, args.path);
    if (!(await changed.save())) throw new Error("保存失败，请在目标 VS Code 窗口检查。");
    return `已保存 ${args.path}`;
  }

  const operations = {
    async list_files({ glob }) {
      return (await files(glob)).join("\n") || "（没有匹配的文件）";
    },
    async read_file({ path: relative, offset = 1, limit = 400 }) {
      const lines = (await document(relative)).getText().split("\n");
      return lines.slice(offset - 1, offset - 1 + limit).join("\n");
    },
    async search_code({ query, glob }) {
      const hits = [];
      for (const relative of await files(glob)) {
        try {
          const target = resolvePath(root, relative);
          if (fs.statSync(target).size > 500_000) continue;
          const lines = fs.readFileSync(target, "utf8").split(/\r?\n/);
          for (let index = 0; index < lines.length && hits.length < 100; index++) {
            if (lines[index].includes(query)) hits.push(`${relative}:${index + 1}: ${lines[index].trim().slice(0, 200)}`);
          }
        } catch { /* Files may disappear during a search. */ }
        if (hits.length >= 100) break;
      }
      return hits.join("\n") || "没有匹配";
    },
  };

  async function execute(tool, args, assertActive, signal, deadline) {
    assertActive();
    if (tool === "run_shell") return runShell(args, assertActive, signal, deadline);
    if (tool === "edit_file" || tool === "write_file") {
      if (tool === "edit_file" && (typeof args?.old_text !== "string" || !args.old_text || typeof args.new_text !== "string")) {
        throw new Error("替换参数无效。");
      }
      if (tool === "write_file" && typeof args?.content !== "string") throw new Error("写入内容无效。");
      const pending = writeChain.then(() => write(tool, args, assertActive));
      writeChain = pending.catch(() => {});
      return pending;
    }
    if (!Object.hasOwn(operations, tool)) throw new Error("未知的文件操作。");
    if (tool === "search_code" && (typeof args?.query !== "string" || !args.query)) throw new Error("搜索参数无效。");
    const result = await operations[tool](args);
    assertActive();
    return result;
  }

  return { valid, execute };
}

module.exports = { createWorkspace, resolvePath };
