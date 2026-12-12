#!/usr/bin/env node
// Builds the prebuilt CommonJS `./gui-experimental` bundle required by OpenCode v2's
// `@opencode/plugin/host` loader (`Host.resolve` requires a `.cjs`/`.js` CJS bundle
// whose externals come exclusively from `@opencode/plugin`'s provided module list).

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const entryPath = path.join(repoRoot, "src", "gui.ts");
const outPath = path.join(repoRoot, "src", "gui-experimental.cjs");
const modulesPath = path.join(repoRoot, "node_modules", "@opencode", "plugin", "dist", "gui", "modules.js");

const { pluginSharedModules, pluginWindowModules } = await import(pathToFileURL(modulesPath).href);
const allowedExternals = [...new Set([...pluginSharedModules, ...pluginWindowModules])];
const allowedSet = new Set(allowedExternals);

const bunCmd = process.platform === "win32" ? "bun.exe" : "bun";
const buildArgs = [
  "build",
  entryPath,
  "--outfile",
  outPath,
  "--format",
  "cjs",
  "--target",
  "browser",
  ...allowedExternals.flatMap((mod) => ["--external", mod]),
];

const res = spawnSync(bunCmd, buildArgs, {
  cwd: repoRoot,
  encoding: "utf8",
  shell: false,
  windowsHide: true,
});

if (res.error) {
  console.error(`error: failed to run ${bunCmd}: ${res.error.message}`);
  process.exit(1);
}
if (res.status !== 0) {
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exit(res.status ?? 1);
}

const bundle = readFileSync(outPath, "utf8");
const requiredSpecifiers = new Set();
for (const match of bundle.matchAll(/\brequire\((["'])([^"']+)\1\)/g)) {
  requiredSpecifiers.add(match[2]);
}

const disallowed = [...requiredSpecifiers].filter((spec) => !allowedSet.has(spec));
if (disallowed.length > 0) {
  console.error(
    `error: src/gui-experimental.cjs requires module(s) not provided by OpenCode GUI host: ${disallowed.join(", ")}`,
  );
  process.exit(1);
}

console.log(
  `Built src/gui-experimental.cjs (${bundle.length} bytes; externals: ${[...requiredSpecifiers].sort().join(", ") || "none"})`,
);
