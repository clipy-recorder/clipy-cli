// The parts of clipy browser where the person takes part: signing in, the
// system's own dialog (on a private X screen, when this machine has the tools
// for one), and what the video shows and leaves out.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { CdpConnection } from "../dist/cdpClient.js";
import { chromeAvailable, privateScreen, realChrome, runCli, tempHome } from "./browser-helpers.mjs";
import { startSite } from "./browser-site.mjs";

const has = (name) => existsSync(`/usr/bin/${name}`);
if (!chromeAvailable()) {
  console.log("browser-person: skipped, no Chrome on this machine");
  process.exit(0);
}
const screenTools = process.platform === "linux" && ["Xvfb", "zenity", "xdotool"].every(has);

let site;
let screen;
let display;
const home = tempHome();
const INSTANCE = "person-test";
const cli = (args, env) => runCli(["browser", "--instance", INSTANCE, "--json", ...args], { home, env });
const ok = async (...args) => {
  const { json, stderr } = await cli(args);
  assert.equal(json?.ok, true, `${args.join(" ")}: ${json?.error ?? stderr}`);
  return json;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  site = await startSite();
  if (screenTools) {
    screen = await privateScreen("1024x768x24");
    display = screen.display;
  }
});
after(async () => {
  await cli(["close"]);
  await runCli(["chrome", "stop", "--instance", INSTANCE], { home });
  screen?.stop();
  await site.close();
});

test("signing in belongs to the person: recording stops, the agent waits", async () => {
  await ok("open", `${site.url}/login`, "--task", "Sign in");
  const { port } = (await runCli(["chrome", "status", "--instance", INSTANCE, "--json"], { home })).json;
  const waiting = cli(["signin", "--timeout", "40"]);
  await sleep(1500);
  const blocked = await cli(["snapshot"]);
  assert.equal(blocked.json.code, "person_signing_in");
  // The person, played by a second connection to the same page.
  const conn = await CdpConnection.connect(port);
  const { targetInfos } = await conn.send("Target.getTargets");
  const { sessionId } = await conn.send("Target.attachToTarget", { targetId: targetInfos.find((t) => t.url.endsWith("/login")).targetId, flatten: true });
  await sleep(2500);
  await conn.send("Runtime.evaluate", { expression: "p.value='x';f.requestSubmit()" }, sessionId);
  const { json } = await waiting;
  conn.close();
  assert.equal(json.ok, true, json.error);
  assert.equal(json.signedIn, true);
  await ok("wait", "300");
  const done = await ok("finish", "--no-upload");
  // More than eight seconds went by; the part with the person is not in the video.
  assert.ok(done.recording.durationSeconds < 5, `video is ${done.recording.durationSeconds} s`);
  assert.match(readFileSync(join(done.runDir, "steps.jsonl"), "utf8"), /not recorded/);
});

test("the system dialog: No is the default, Allow lets one action through", { skip: !screenTools }, async () => {
  const open = await runCli(["browser", "--instance", INSTANCE, "--json", "open", `${site.url}/projects`], { home, env: { DISPLAY: display } });
  assert.equal(open.json.ok, true, open.json.error);
  const x = (...args) => spawnSync("xdotool", args, { env: { ...process.env, DISPLAY: display }, encoding: "utf8" });
  const dialog = async () => {
    for (let i = 0; i < 60; i++) {
      const id = x("search", "--name", "Clipy needs your OK").stdout.trim().split("\n").pop();
      if (id) return id;
      await sleep(100);
    }
    throw new Error("no dialog came up");
  };
  const answer = async (...keys) => {
    const click = cli(["click", "#del"]);
    const id = await dialog();
    await sleep(500);
    if (process.env.CLIPY_TEST_SHOT) spawnSync("import", ["-window", "root", process.env.CLIPY_TEST_SHOT], { env: { ...process.env, DISPLAY: display } });
    x("windowfocus", "--sync", id);
    x("key", "--window", "0", ...keys);
    return (await click).json;
  };
  assert.equal((await answer("Return")).code, "declined", "Return on the default button is a no");
  assert.equal((await answer("Escape")).code, "declined");
  assert.deepEqual(site.did("deleted"), []);
  const allowed = await answer("Tab", "Return");
  assert.equal(allowed.ok, true, allowed.error);
  await sleep(150);
  assert.deepEqual(site.did("deleted"), [true]);
  // Closing a tab asks as well.
  const second = await ok("tabs", "new", `${site.url}/form`);
  const closing = cli(["tabs", "close"]);
  const question = await dialog();
  await sleep(500);
  x("windowfocus", "--sync", question);
  x("key", "--window", "0", "Tab", "Return");
  const closed = (await closing).json;
  assert.equal(closed.ok, true, closed.error);
  assert.ok(second.ok);
  assert.equal((await ok("tabs")).tabs.length, 1);
  await sleep(150);
  // Closing the session while the question is up counts as no.
  const click = cli(["click", "#del"]);
  await dialog();
  assert.equal((await cli(["close"])).json.ok, true);
  assert.equal((await click).json.code, "declined");
  assert.deepEqual(site.did("deleted"), [true]);
});

test("the window never comes forward and the pointer never moves", { skip: !screenTools || !has("openbox") }, async () => {
  const x = await privateScreen();
  const env = { DISPLAY: x.display };
  const own = { env: { ...process.env, ...env }, stdio: "ignore" };
  const xd = (...args) => spawnSync("xdotool", args, { env: own.env, encoding: "utf8" }).stdout.trim();
  // A Chrome with real windows this time.
  const chrome = join(mkdtempSync(join(tmpdir(), "clipy-test-chrome-")), "chrome");
  writeFileSync(chrome, `#!/bin/sh\nexec '${realChrome()}' ${process.getuid() === 0 ? "--no-sandbox" : ""} "$@"\n`);
  chmodSync(chrome, 0o755);
  const wm = spawn("openbox", [], own);
  await sleep(500);
  const person = spawn("zenity", ["--entry", "--title=Person window", "--text=writing"], own);
  await sleep(1200);
  xd("mousemove", "700", "500");
  const run = async (...args) => {
    const { json, stderr } = await runCli(["browser", "--instance", "focus-test", "--json", ...args], { home, env: { ...env, CLIPY_CHROME_BINARY: chrome } });
    assert.equal(json?.ok, true, `${args.join(" ")}: ${json?.error ?? stderr}`);
    await sleep(250);
    assert.equal(xd("getactivewindow", "getwindowname"), "Person window", `after ${args.join(" ")}`);
    assert.match(xd("getmouselocation"), /^x:700 y:500 /);
    return json;
  };
  try {
    await run("open", `${site.url}/form`);
    await run("fill", "#name", "Ada");
    await run("click", "#more");
    await run("press", "Tab");
    await run("tabs", "new", `${site.url}/dialogs`);
    await run("click", "#a");
    await run("click", "#c");
    await run("dialog", "dismiss");
    await run("tabs", "switch", "t1");
    await run("open", `${site.url}/`);
    // A tab the page opens itself, and work inside it.
    assert.ok((await run("click", "a[target=_blank]:not([rel])")).newTab);
    await run("click", "#more");
    const done = await run("finish", "--no-upload");
    assert.ok(done.recording.durationSeconds > 3);
  } finally {
    await runCli(["chrome", "stop", "--instance", "focus-test"], { home, env });
    person.kill();
    wm.kill();
    x.stop();
  }
});
