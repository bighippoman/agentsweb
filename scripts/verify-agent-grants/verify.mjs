// Usage: node verify.mjs /path/to/agentsweb /path/to/intercept
// Requires local node_modules in both checkouts. No install, credentials or deployment.
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

if (process.argv.length !== 4)
  throw new Error("Usage: node verify.mjs AGENTSWEB_PATH INTERCEPT_PATH");
const [worker, client] = process.argv.slice(2).map((path) => resolve(path));
const root = mkdtempSync(join(tmpdir(), "grant-check-"));
const cleanEnv = {
  PATH: process.env.PATH,
  HOME: root,
  TMPDIR: root,
  CI: "true",
  WRANGLER_SEND_METRICS: "false",
  CLOUDFLARE_TELEMETRY_DISABLED: "true",
  NO_COLOR: "1",
};
function command(entry, args, cwd) {
  execFileSync(process.execPath, [entry, ...args], {
    cwd,
    env: cleanEnv,
    stdio: "inherit",
  });
}
function localModules(from, target) {
  const path = join(from, "node_modules");
  mkdirSync(join(target, "node_modules"));
  for (const name of readdirSync(path).filter((name) => !name.startsWith(".")))
    symlinkSync(
      join(path, name),
      join(target, "node_modules", name),
      "junction",
    );
}
function copyFiles(from, target, files) {
  for (const name of files) copyFileSync(join(from, name), join(target, name));
}
try {
  const lab = join(root, "worker"),
    build = join(lab, "intercept");
  for (const dir of [
    lab,
    build,
    join(build, "src"),
    join(lab, "src"),
    join(lab, "migrations"),
  ])
    mkdirSync(dir);
  localModules(client, build);
  copyFiles(client, build, [
    "package.json",
    "tsconfig.json",
    "tsconfig.build.json",
    "src/workspace-client.ts",
    "src/request-context.ts",
  ]);
  command(
    join(client, "node_modules/typescript/bin/tsc"),
    ["-p", "tsconfig.build.json"],
    build,
  );

  localModules(worker, lab);
  copyFiles(worker, lab, ["package.json", "tsconfig.json"]);
  for (const [dir, ext] of [
    ["src", ".ts"],
    ["migrations", ".sql"],
  ]) {
    const names = readdirSync(join(worker, dir))
      .filter((name) => name.endsWith(ext))
      .sort();
    copyFiles(join(worker, dir), join(lab, dir), names);
  }
  copyFileSync(
    new URL("./bridge.test.js", import.meta.url),
    join(lab, "bridge.test.js"),
  );
  // No production IDs, remote bindings, browser service, AI provider, or queue consumer.
  writeFileSync(
    join(lab, "wrangler.toml"),
    `
name = "grant-check"
main = "src/index.ts"
compatibility_date = "2026-05-01"
compatibility_flags = ["nodejs_compat"]
[vars]
PROJECT_GRANT_ISSUANCE = "enabled"
[[kv_namespaces]]
binding = "CACHE"
id = "00000000000000000000000000000001"
[[d1_databases]]
binding = "DB"
database_name = "local-grant-check"
database_id = "00000000-0000-4000-8000-000000000002"
`,
  );
  writeFileSync(
    join(lab, "vitest.config.ts"),
    `
import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
export default defineConfig({
  plugins: [cloudflareTest({
    remoteBindings: false,
    wrangler: { configPath: "./wrangler.toml" },
    miniflare: { bindings: { TEST_MIGRATIONS: await readD1Migrations("./migrations") } },
  })],
  test: { include: ["bridge.test.js"], testTimeout: 30000 },
});
`,
  );
  command(
    join(worker, "node_modules/vitest/vitest.mjs"),
    ["run", "--reporter=verbose"],
    lab,
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
