const { spawn } = require("node:child_process");
const path = require("node:path");
const { stripVTControlCharacters } = require("node:util");

const OUTPUT_LIMIT = 14_000;
const WINDOWS = process.platform === "win32";

function shellEnvironment() {
  const allowed = /^(PATH|PATHEXT|HOME|USER|LOGNAME|USERNAME|USERPROFILE|HOMEDRIVE|HOMEPATH|SYSTEMROOT|WINDIR|COMSPEC|APPDATA|LOCALAPPDATA|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA|TEMP|TMP|TMPDIR|LANG|LC_[A-Z_]+|TERM)$/i;
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => allowed.test(name))),
    GIT_TERMINAL_PROMPT: "0",
    GIT_PAGER: "cat",
  };
}

function capture(stream) {
  const chunks = [];
  let length = 0;
  let truncated = false;
  stream.on("data", (chunk) => {
    const count = Math.min(chunk.length, OUTPUT_LIMIT - length);
    if (count) {
      chunks.push(chunk.subarray(0, count));
      length += count;
    }
    if (count < chunk.length) truncated = true;
  });
  return () => ({
    text: stripVTControlCharacters(Buffer.concat(chunks, length).toString("utf8")).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ""),
    truncated,
  });
}

function signalTree(child, signal) {
  if (!child.pid) return;
  if (WINDOWS) {
    const program = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
    const killer = spawn(program, ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    killer.once("error", () => child.kill());
    killer.once("exit", (code) => { if (code !== 0) child.kill(); });
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

function runProcess(command, cwd, timeoutMs, signal) {
  if (signal?.aborted) throw new Error("窗口已断开，命令未执行。");
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      cwd, shell: true, env: shellEnvironment(), windowsHide: true,
      detached: !WINDOWS, stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout = capture(child.stdout);
    const stderr = capture(child.stderr);
    let status = "exited";
    let stopping = false;
    let finished = false;
    let grace;
    function finish(error, code = null, exitSignal = null) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(grace);
      signal?.removeEventListener("abort", cancel);
      if (error) {
        reject(new Error(`无法启动 Shell：${error.code || "启动错误"}`));
        return;
      }
      const out = stdout();
      const err = stderr();
      resolve(JSON.stringify({
        status, exit_code: code, signal: exitSignal,
        stdout: out.text, stderr: err.text,
        output_truncated: out.truncated || err.truncated,
      }));
    }
    function stop(reason) {
      if (stopping || finished) return;
      stopping = true;
      status = reason;
      signalTree(child, "SIGTERM");
      grace = setTimeout(() => {
        signalTree(child, "SIGKILL");
        child.stdout.destroy();
        child.stderr.destroy();
        finish();
      }, 750);
    }
    function cancel() { stop("cancelled"); }
    const timer = setTimeout(() => stop("timed_out"), timeoutMs);
    signal?.addEventListener("abort", cancel, { once: true });
    child.once("error", (error) => finish(error));
    child.once("close", (code, exitSignal) => {
      if (stopping && !WINDOWS) signalTree(child, "SIGKILL");
      finish(null, code, exitSignal);
    });
  });
}

function createShell(root, enabled) {
  let busy = false;
  return async function runShell(args, assertActive, signal, deadline) {
    if (!enabled) throw new Error("当前窗口没有开启 Shell 执行。");
    const command = args?.command;
    const seconds = args?.timeout_seconds ?? 30;
    if (typeof command !== "string" || !command.trim() || command.length > 4000 ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(command) ||
      !Number.isInteger(seconds) || seconds < 1 || seconds > 120) {
      throw new Error("Shell 参数无效。");
    }
    if (busy) throw new Error("当前窗口已有 Shell 命令正在执行。");
    busy = true;
    try {
      assertActive();
      if (Date.now() + seconds * 1000 + 1000 >= deadline) throw new Error("任务已过期，Shell 未启动。");
      return await runProcess(command, root, seconds * 1000, signal);
    } finally {
      busy = false;
    }
  };
}

module.exports = { createShell };
