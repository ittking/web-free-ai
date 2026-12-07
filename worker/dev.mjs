import { Miniflare } from "miniflare";
import { fileURLToPath } from "node:url";

export function createRuntime(token, port = 0, { geminiDisabled = false } = {}) {
  if (typeof token !== "string" || token.length < 32) throw new Error("Set BRIDGE_TOKEN to a random token of at least 32 characters.");
  return new Miniflare({
    host: "127.0.0.1",
    port,
    compatibilityDate: "2026-08-06",
    modules: true,
    scriptPath: fileURLToPath(new URL("./index.mjs", import.meta.url)),
    durableObjects: { WINDOWS: { className: "WindowBridge", useSQLite: true } },
    bindings: { BRIDGE_TOKEN: token, GEMINI_OAUTH_DISABLED: String(geminiDisabled) },
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const runtime = createRuntime(process.env.BRIDGE_TOKEN, Number(process.env.PORT ?? 8788));
  console.log(`web-free-ai listening at ${await runtime.ready}`);
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => runtime.dispose());
}
