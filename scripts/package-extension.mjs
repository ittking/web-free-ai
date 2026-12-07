import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";

const root = new URL("../", import.meta.url);
const stage = await mkdtemp(join(tmpdir(), "web-free-ai-vsix-"));
try {
  for (const file of ["package.json", "icon.svg", "icon.png", "README.md"]) {
    await cp(new URL(`extension/${file}`, root), join(stage, file));
  }
  await cp(new URL("LICENSE", root), join(stage, "LICENSE"));
  await build({
    entryPoints: [new URL("extension/extension.js", root).pathname],
    outfile: join(stage, "extension.js"),
    bundle: true,
    platform: "node",
    target: "node18",
    external: ["vscode"],
  });
  const { name, version } = JSON.parse(await readFile(join(stage, "package.json"), "utf8"));
  const out = resolve(new URL(`dist/${name}-${version}.vsix`, root).pathname);
  await mkdir(new URL("dist/", root), { recursive: true });
  const cli = new URL("node_modules/@vscode/vsce/vsce", root);
  const result = spawnSync(process.execPath, [
    cli.pathname, "package", "--no-dependencies", "--allow-missing-repository", "--out", out,
  ], { cwd: stage, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = result.status ?? 1;
} finally {
  await rm(stage, { recursive: true, force: true });
}
