#!/usr/bin/env node
// The agent-recorder plugin (oss/plugins/agent-recorder) on top of this CLI:
// two agents in one folder, and a session that ends while it records.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve("../oss/plugins/agent-recorder/skills/agent-recorder/scripts/agent-recorder.mjs");
const m = await import(resolve("dist/linuxScreen.js"));
const has = (cmd) => spawnSync("sh", ["-c", `command -v ${cmd}`]).status === 0;
const caps = m.ffmpegCaps(m.realRunner);
if (!existsSync(script) || process.platform !== "linux" || !has("Xvfb") || !has("ffprobe") || !caps.x11grab || caps.encoder !== "libx264") {
  console.log("agent-recorder: skipped (needs the monorepo, Linux, Xvfb and ffmpeg with x11grab and libx264)");
  process.exit(0);
}

const home = mkdtempSync(join(tmpdir(), "clipy-agent-recorder-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const screens = [];
async function screen() {
  const vd = await m.startVirtualDisplay({ width: 640, height: 400 });
  screens.push(vd);
  return vd;
}
/** One command as the agent session `id` runs it on its own screen. */
function agent(id, display, ...args) {
  return agentWith(`${process.execPath} ${resolve("dist/index.js")}`, id, display, ...args);
}
function agentWith(cli, id, display, ...args) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: home,
      stdio: ["ignore", "pipe", "inherit"],
      env: {
        PATH: process.env.PATH, HOME: home, DISPLAY: display, CLAUDE_CODE_SESSION_ID: id,
        CLIPY_COMMAND: cli,
      },
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("close", () => done(JSON.parse(out)));
  });
}
/** Stops what t3os stops when an agent session ends: all that was started with its screen or its id. */
function sweep(id, display) {
  for (const pid of readdirSync("/proc").filter((p) => /^\d+$/.test(p) && Number(p) !== process.pid)) {
    try {
      const env = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
      if (env.includes(`DISPLAY=${display}`) || env.includes(`CLAUDE_CODE_SESSION_ID=${id}`)) process.kill(Number(pid), "SIGTERM");
    } catch {
      // gone, or not ours
    }
  }
}

try {
  const [one, two] = [await screen(), await screen()];
  const started = await Promise.all([
    agent("one", one.display, "start", "--title", "First job"),
    agent("two", two.display, "start", "--title", "Second job"),
  ]);
  assert.deepEqual(started.map((s) => s.state), ["recording", "recording"], JSON.stringify(started));
  assert.deepEqual(started.map((s) => s.screen), [one.display, two.display]);
  assert.notEqual(started[0].folder, started[1].folder);
  assert.match((await agent("one", one.display, "start", "--title", "Again")).error, /already recording/);
  await sleep(1000);
  assert.equal((await agent("one", one.display, "mark", "Did the first job")).state, "recording");
  await agent("two", two.display, "mark", "Half of the second job");
  await sleep(1000);

  // The CLI fails once, and the note of the folder is missing, as after a start
  // that was interrupted. The recording must stay in reach.
  assert.equal((await agentWith("false", "one", one.display, "stop")).state, "error");
  rmSync(join(home, ".local/state/clipy-agent-recorder/one/folder"));
  assert.equal((await agent("one", one.display, "status")).state, "recording");
  const done = await agent("one", one.display, "stop");
  assert.equal(done.state, "done", JSON.stringify(done));
  assert.equal(done.warnings, undefined, JSON.stringify(done));
  assert.ok(existsSync(done.video) && done.video.endsWith("short.mp4"));
  assert.ok(existsSync(done.fullVideo) && done.fullLengthSec >= 2);
  const arec = readFileSync(done.arec, "utf8");
  assert.match(arec, /Did the first job/);
  assert.doesNotMatch(arec, /second job/i, "the other agent's marks stay out");

  // The second agent's session ends without a stop, and its screen goes.
  sweep("two", two.display);
  await two.stop();
  const folder = started[1].folder;
  const deadline = Date.now() + 20_000;
  const saved = () => existsSync(join(folder, "recording.arec")) && /^- Status: Complete/m.test(readFileSync(join(folder, "recording.arec"), "utf8"));
  while (!saved() && Date.now() < deadline) await sleep(250);
  assert.ok(saved(), "the recording of a session that ended is saved");
  assert.match(readFileSync(join(folder, "recording.arec"), "utf8"), /Half of the second job/);
  assert.ok((await agent("two", two.display, "short", folder)).lengthSec > 0);
  console.log("agent-recorder: ok");
} finally {
  for (const vd of screens) await vd.stop().catch(() => {});
  rmSync(home, { recursive: true, force: true });
}
