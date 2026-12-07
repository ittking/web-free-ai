import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    // Keep the deployed Worker identity so existing bindings and routes can be reused.
    name: "fkclaude",
    entrypoint: "./worker/index.mjs",
    compatibilityDate: "2026-08-06",
    env: { BRIDGE_TOKEN: bindings.secret() },
    domains: ["fkclaude.oopc.cc"],
    workersDev: false,
    previewUrls: false,
    observability: {
      enabled: true,
      headSamplingRate: 0.1,
      traces: { enabled: true },
    },
    exports: { WindowBridge: exports.durableObject({ storage: "sqlite" }) },
  },
});
