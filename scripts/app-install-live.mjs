#!/usr/bin/env node
/**
 * Runs `clipy setup` for real on this computer: the released Clipy app is
 * downloaded, checked, installed and opened, a second run changes nothing, and
 * `--undo` takes it all out again.
 *
 * Not part of `pnpm test`: it installs software. It runs on throwaway runners
 * from .github/workflows/cli-setup-app.yml, and refuses to run anywhere else.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

if (process.env.CLIPY_LIVE_INSTALL !== "1") {
  console.error("This installs and removes the Clipy app on this computer. Set CLIPY_LIVE_INSTALL=1 on a throwaway machine.");
  process.exit(2);
}

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const { bridgeFilePath } = await import("../dist/macBridge.js");
// An agent that is only a settings folder: its skill is written and removed.
mkdirSync(join(homedir(), ".codex"), { recursive: true });
const codexSkill = join(homedir(), ".codex", "skills", "clipy", "SKILL.md");

// What people get from npm, run the way the README says, away from this checkout.
const PUBLISHED = process.env.CLIPY_LIVE_PUBLISHED === "1";

function setup(...args) {
  const started = Date.now();
  const options = { encoding: "utf8", maxBuffer: 1 << 24 };
  const flags = ["setup", ...args, "--yes", "--json"];
  const result = PUBLISHED
    ? spawnSync("npx", ["-y", "@clipy/cli@latest", ...flags], { ...options, shell: process.platform === "win32", cwd: homedir() })
    : spawnSync(process.execPath, [CLI, ...flags], options);
  console.log(`\n$ clipy setup ${args.join(" ")} --yes  (${Math.round((Date.now() - started) / 1000)} s, exit ${result.status})\n${result.stderr}`);
  const json = JSON.parse(result.stdout);
  console.log(JSON.stringify(json, null, 2));
  return json;
}

const first = setup();
const app = first.steps.find((s) => s.id === "app");
assert.equal(app.status, "installed", app.detail);
if (PUBLISHED) {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.match(first.steps.find((s) => s.id === "cli").detail, new RegExp(`version ${version.replaceAll(".", "\\.")}`), "npm serves this release");
}
assert.equal(first.steps.find((s) => s.id === "speech").status, "installed");
assert.equal(first.steps.find((s) => s.id === "codex").status, "installed");
assert.equal(existsSync(codexSkill), true);

// The app writes its agent bridge file once it is up, so this is the app itself
// saying that it started. On Linux the CLI does not read that file yet.
if (process.platform !== "linux") {
  const bridge = bridgeFilePath("cloud");
  for (let i = 0; i < 60 && !existsSync(bridge); i += 1) await sleep(1000);
  assert.equal(existsSync(bridge), true, `Clipy did not start: no ${bridge}`);
  const info = JSON.parse(readFileSync(bridge, "utf8"));
  assert.equal(info.localTakes, true);
  console.log(`Clipy ${info.appVersion} is running and can keep recordings on this computer.`);
}

const again = setup();
assert.equal(again.steps.find((s) => s.id === "app").status, "present");
assert.ok(again.steps.every((s) => s.status !== "failed"));

const undo = setup("--undo");
assert.equal(undo.ok, true);
// The Windows uninstaller carries on by itself after it returns.
const path = app.detail.replace(/^version \S+, at /, "");
for (let i = 0; i < 30 && existsSync(path); i += 1) await sleep(1000);
assert.equal(existsSync(path), false, `${path} is still there`);
assert.equal(existsSync(codexSkill), false);
console.log("\nInstalled, opened, run twice and undone.");
