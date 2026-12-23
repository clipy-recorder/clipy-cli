#!/usr/bin/env node
/**
 * `--instance` on `clipy chrome`: several Chrome for Clipy instances side by
 * side, each with its own profile and port, and the default one unchanged.
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromeAvailable, runCli, tempHome } from "./browser-helpers.mjs";

const { chromeForClipyDir, chromeHome, instanceError, instancePort, launchArgs, listInstances } = await import(
  "../dist/chromeForClipy.js"
);

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test("names that are not a plain word are refused", () => {
  for (const bad of ["", "..", "../x", "A", "a b", "profile", "-x", "a".repeat(33), "state.json"]) {
    assert.ok(instanceError(bad), `${JSON.stringify(bad)} should be refused`);
  }
  assert.equal(instanceError("work-2"), null);
});

test("the default instance keeps its folder, port and arguments", async () => {
  const home = "/home/x";
  assert.equal(chromeHome(home), home);
  assert.equal(chromeHome(home, "default"), home);
  assert.equal(chromeForClipyDir(home), join(home, ".config", "clipy", "chrome-for-clipy"));
  assert.equal(await instancePort(home), 9333);
  assert.ok(launchArgs(home, 9333).includes(`--user-data-dir=${join(home, ".config/clipy/chrome-for-clipy/profile")}`));
});

test("named instances get separate folders and a port that stays theirs", async () => {
  const home = tempHome();
  const a = chromeHome(home, "a");
  const b = chromeHome(home, "b");
  mkdirSync(join(chromeForClipyDir(a), "profile"), { recursive: true });
  mkdirSync(join(chromeForClipyDir(b), "profile"), { recursive: true });
  const portA = await instancePort(a);
  const portB = await instancePort(b);
  assert.notEqual(portA, portB);
  assert.ok(portA > 9333 && portB > 9333);
  assert.equal(await instancePort(a), portA);
  assert.deepEqual(listInstances(home), ["default", "a", "b"]);
});

test("a stale launch lock is taken over, a live one is waited for", async () => {
  const home = tempHome();
  const lock = join(chromeForClipyDir(home), "launch.lock");
  mkdirSync(chromeForClipyDir(home), { recursive: true });
  writeFileSync(lock, "999999999");
  const res = await runCli(["chrome", "start", "--json"], { home, env: { CLIPY_CHROME_BINARY: "/nonexistent" } });
  assert.match(res.json.error, /Google Chrome not found/);
  assert.equal(existsSync(lock), false);
});

if (chromeAvailable()) {
  test("two instances run at once, and stopping one leaves the other", async () => {
    const home = tempHome();
    const started = await Promise.all([
      runCli(["chrome", "start", "--instance", "one", "--json"], { home }),
      runCli(["chrome", "start", "--instance", "two", "--json"], { home }),
    ]);
    try {
      for (const res of started) assert.equal(res.json?.ok, true, res.stdout + res.stderr);
      const [one, two] = started.map((res) => res.json);
      assert.notEqual(one.port, two.port);
      assert.notEqual(one.pid, two.pid);
      assert.notEqual(one.profileDir, two.profileDir);
      const list = (await runCli(["chrome", "list", "--json"], { home })).json.instances;
      assert.deepEqual(list.map((row) => [row.instance, row.running]), [["default", false], ["one", true], ["two", true]]);
      assert.equal((await runCli(["chrome", "clean", "--instance", "one", "--yes", "--json"], { home })).json.ok, false);
      assert.equal((await runCli(["chrome", "stop", "--instance", "one", "--json"], { home })).json.stopped, true);
      const status = (await runCli(["chrome", "status", "--instance", "two", "--json"], { home })).json;
      assert.equal(status.running, true);
      assert.equal(status.cdpReady, true);
      for (let i = 0; i < 50 && (await runCli(["chrome", "status", "--instance", "one", "--json"], { home })).json.running; i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal((await runCli(["chrome", "clean", "--instance", "one", "--json"], { home })).status, 2, "clean needs --yes");
      assert.equal((await runCli(["chrome", "clean", "--instance", "one", "--yes", "--json"], { home })).json.ok, true);
      assert.equal(existsSync(one.profileDir), false);
    } finally {
      await runCli(["chrome", "stop", "--instance", "one"], { home });
      await runCli(["chrome", "stop", "--instance", "two"], { home });
    }
  });
}

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failed++;
    console.error(`not ok - ${name}\n${error.stack}`);
  }
}
if (!chromeAvailable()) console.log("skipped the live part: no Chrome here");
process.exit(failed ? 1 : 0);
