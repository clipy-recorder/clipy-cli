#!/usr/bin/env node
// Computer use for real: the pinned driver, real apps and a real recording on a
// virtual screen. "The person" here is xdotool, which the agent has no way to
// use. Uploads go to a stand-in server on this machine.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { locateDriver } from "../dist/computer/driver.js";

const self = fileURLToPath(import.meta.url);
const cli = resolve(dirname(self), "../dist/index.js");
const has = (name) => spawnSync("sh", ["-c", `command -v ${name}`]).status === 0;

if (process.env.CLIPY_E2E_INSIDE !== "1") {
  const missing = process.platform !== "linux" ? ["Linux"] : ["xvfb-run", "dbus-run-session", "openbox", "mousepad", "gnome-calculator", "zenity", "xdotool", "ffmpeg", "ffprobe"].filter((n) => !has(n));
  const driver = locateDriver();
  if (!driver) missing.push("the driver (clipy computer setup, or CLIPY_CUA_DRIVER)");
  if (missing.length > 0) {
    console.log(`computer-e2e: SKIPPED, nothing was tested on a real screen. Missing: ${missing.join(", ")}`);
    process.exit(0);
  }
  const home = mkdtempSync(join(tmpdir(), "clipy-computer-e2e-"));
  const env = { ...process.env, CLIPY_E2E_INSIDE: "1", HOME: home, XDG_CONFIG_HOME: join(home, "config"), CLIPY_CUA_DRIVER: driver.path, CLIPY_API_KEY: "clipy_test", NO_COLOR: "1" };
  delete env.XDG_DATA_HOME;
  delete env.WAYLAND_DISPLAY;
  const r = spawnSync("xvfb-run", ["-a", "-s", "-screen 0 1280x800x24", "dbus-run-session", "--", process.execPath, self], { env, stdio: ["ignore", "inherit", process.env.CLIPY_E2E_VERBOSE ? "inherit" : "pipe"], encoding: "utf8", timeout: 170_000 });
  if (r.status !== 0 && r.stderr) process.stderr.write(r.stderr.split("\n").filter((l) => !/dbus|portal|^$/.test(l)).slice(-40).join("\n") + "\n");
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  process.exit(r.status ?? 1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const home = process.env.HOME;
const mine = [];
const start = (cmd, args = [], opts = {}) => {
  const child = spawn(cmd, args, { stdio: "ignore", ...opts });
  mine.push(child);
  return child;
};
const person = (...args) => spawnSync("xdotool", args, { encoding: "utf8" });
const until = async (what, check, ms = 12_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > end) throw new Error(`waited too long for ${what}`);
    await sleep(100);
  }
};

const uploads = { notes: null, bytes: [] };
const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (d) => chunks.push(d)).on("end", () => {
    const body = Buffer.concat(chunks);
    if (req.url.endsWith("/chunk")) {
      const text = body.toString("latin1");
      const boundary = /boundary=(.+)$/.exec(req.headers["content-type"])[1];
      const from = text.indexOf("\r\n\r\n", text.indexOf('name="file"')) + 4;
      uploads.bytes.push(body.subarray(from, text.indexOf(`\r\n--${boundary}`, from)));
    }
    if (req.url.endsWith("/complete")) uploads.notes = JSON.parse(body.toString("utf8"));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(req.url.endsWith("/initiate") ? { uploadToken: "t", publicId: "e2e123" } : { ok: true }));
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const apiUrl = `http://127.0.0.1:${server.address().port}`;

async function agent(args, env = {}) {
  const child = start(process.execPath, [cli, "computer", "mcp", "--api-url", apiUrl, ...args], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, ...env } });
  const waiting = new Map();
  let id = 0;
  createInterface({ input: child.stdout }).on("line", (l) => {
    const m = JSON.parse(l);
    waiting.get(m.id)?.(m.result);
  });
  const rpc = (method, params) => new Promise((done) => {
    waiting.set(++id, done);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } });
  const call = async (name, a = {}) => {
    const r = await rpc("tools/call", { name, arguments: a });
    return { error: r.isError === true, text: r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n"), data: r.structuredContent, images: r.content.filter((c) => c.type === "image") };
  };
  const ok = async (name, a) => {
    const r = await call(name, a);
    assert.equal(r.error, false, `${name} ${JSON.stringify(a)}: ${r.text}`);
    return r;
  };
  const windowOf = (re) => until(`a window like ${re}`, async () => {
    const line = (await call("windows")).text.split("\n").find((l) => re.test(l));
    return line ? Number(line.split(" ")[0]) : 0;
  });
  const close = () => new Promise((done) => {
    child.on("exit", done);
    child.stdin.end();
  });
  return { call, ok, windowOf, close };
}
const mark = (text, re) => {
  const line = text.split("\n").find((l) => /^#\d+ /.test(l) && re.test(l));
  assert.ok(line, `no line like ${re} in:\n${text}`);
  return Number(/^#(\d+)/.exec(line)[1]);
};
const steps = (dir) => readFileSync(join(dir, "steps.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const frameHash = (video, at) => createHash("sha256").update(spawnSync("ffmpeg", ["-v", "error", "-ss", String(at), "-i", video, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "-"], { maxBuffer: 1 << 26 }).stdout).digest("hex");
const timings = [];
let failed = true;

try {
  start("openbox");
  await sleep(600);

  // 1. Type into a real editor, save, and find the text in the file on disk.
  const file = join(home, "letter.txt");
  writeFileSync(file, "");
  const editor = start("mousepad", ["--disable-server", file]);
  const a = await agent([]);
  const win = await a.windowOf(/letter\.txt/);
  const look = await a.ok("look", { window: win });
  assert.equal(look.images.length, 1);
  assert.ok(Buffer.from(look.images[0].data, "base64").length > 1000);
  await a.ok("note", { text: "Writing the letter" });
  const typed = await a.ok("type", { mark: mark(look.text, /^#\d+ text\b/), text: "Hello from Clipy" });
  assert.match(typed.text, /value: "Hello from Clipy"/);
  const pointer = person("getmouselocation").stdout;
  await a.ok("click", { mark: mark(typed.text, /push button "Save"/) });
  await until("the file on disk", () => readFileSync(file, "utf8").includes("Hello from Clipy"));
  assert.equal(person("getmouselocation").stdout, pointer, "the person's mouse did not move");
  console.log(`  ✓ typed into Mousepad in the background and saved: the file holds ${JSON.stringify(readFileSync(file, "utf8"))}`);

  // 2. A calculator, for a longer run of actions.
  const opened = await a.ok("open", { what: "Calculator" });
  const calc = Number(/Window (\d+):/.exec(opened.text)?.[1] ?? (await a.windowOf(/Calculator/)));
  let seen = (await a.ok("look", { window: calc })).text;
  for (const key of ["1", "2", "×", "3", "4", "="]) seen = (await a.ok("click", { window: calc, mark: mark(seen, new RegExp(`button "${key}"`)) })).text;
  assert.match(seen, /408/);
  console.log("  ✓ worked out 12 × 34 = 408 in Calculator by its buttons");

  // 3. Delete: a no keeps it, and only the person's yes does it.
  const victim = start("zenity", ["--question", "--title=Files", "--text=Three files are selected.", "--ok-label=Delete", "--cancel-label=Keep"]);
  let victimExit = null;
  victim.on("exit", (code) => (victimExit = code));
  const files = await a.windowOf(/Files/);
  const ask = () => until("Clipy's question", () => person("search", "--name", "^Clipy needs your OK$").stdout.trim().split("\n")[0]);
  const press = async () => a.call("click", { window: files, mark: mark((await a.ok("look", { window: files })).text, /button "Delete"/) });
  let pending = press();
  let prompt = await ask();
  await sleep(500);
  assert.equal(victimExit, null, "nothing happens while the question is open");
  if (process.env.CLIPY_E2E_SHOT) spawnSync("import", ["-window", "root", process.env.CLIPY_E2E_SHOT]);
  person("windowactivate", "--sync", prompt, "key", "Return");
  let r = await pending;
  assert.equal(r.error, true);
  assert.match(r.text, /The person did not allow it/);
  assert.equal(victimExit, null);
  console.log("  ✓ Delete was not pressed: Return on Clipy's question means No");
  pending = press();
  prompt = await ask();
  await sleep(500);
  person("windowactivate", "--sync", prompt, "key", "Tab", "key", "space");
  r = await pending;
  if (r.error && victimExit === null) {
    // The other button order.
    pending = press();
    prompt = await ask();
    await sleep(500);
    person("windowactivate", "--sync", prompt, "key", "Left", "key", "space");
    r = await pending;
  }
  assert.equal(r.error, false, r.text);
  await until("Delete to be pressed", () => victimExit === 0);
  console.log("  ✓ Delete was pressed once the person said yes");

  const end = await a.ok("finish", { summary: "Wrote a letter", title: "Letter" });
  assert.equal(end.data.watchUrl, `${apiUrl}/video/e2e123`, JSON.stringify(end.data));
  assert.match(end.data.arec, /e2e123\.arec$/);
  await a.close();

  // 4. The run folder, the video and what was uploaded.
  const dir = end.data.runFolder;
  const run = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
  assert.equal(run.status, "done");
  const kept = steps(dir);
  assert.deepEqual(kept.filter((s) => s.risk ?? s.confirmed !== "not_needed").map((s) => s.confirmed).slice(-1), ["yes"]);
  assert.doesNotMatch(JSON.stringify(kept), /Hello from Clipy/);
  const video = join(dir, run.video);
  const seconds = Number(spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", video], { encoding: "utf8" }).stdout);
  const last = Math.max(...kept.map((s) => s.tMs)) / 1000;
  assert.ok(seconds >= last - 0.5, `the video (${seconds} s) covers the last step (${last} s)`);
  assert.notEqual(frameHash(video, 0.1), frameHash(video, seconds - 0.5), "the picture changes");
  assert.equal(Buffer.concat(uploads.bytes).equals(readFileSync(video)), true);
  const notes = JSON.stringify(uploads.notes);
  assert.match(notes, /Writing the letter/);
  assert.doesNotMatch(notes, /Hello from Clipy/);
  timings.push(...kept);
  console.log(`  ✓ the run folder has ${kept.length} steps and a ${seconds.toFixed(1)} s video, and the same video was uploaded with timestamped notes`);

  // 5. The real keyboard, only in drive mode. The driver is watched for connections.
  let env = {};
  const trace = join(home, "trace.txt");
  if (has("strace")) {
    const wrapper = join(home, "traced-driver");
    writeFileSync(wrapper, `#!/bin/sh\nexec strace -f -qq -e trace=connect,sendto,sendmsg,socket -o ${trace} ${process.env.CLIPY_CUA_DRIVER} "$@"\n`);
    chmodSync(wrapper, 0o755);
    env = { CLIPY_CUA_DRIVER: wrapper };
  }
  const b = await agent(["--no-record"], env);
  const again = await b.windowOf(/letter\.txt/);
  await b.ok("look", { window: again });
  const refused = await b.call("key", { window: again, keys: "ctrl+s" });
  assert.match(refused.text, /--mode drive/, "background never takes over the keyboard by itself");
  await b.close();
  const d = await agent(["--no-record", "--mode", "drive"], env);
  let text = (await d.ok("look", { window: again })).text;
  text = (await d.ok("click", { window: again, mark: mark(text, /^#\d+ text\b/) })).text;
  await d.ok("key", { window: again, keys: "ctrl+End" });
  await d.ok("key", { window: again, keys: "Return" });
  text = (await d.ok("look", { window: again })).text;
  await d.ok("type", { window: again, mark: mark(text, /^#\d+ text\b/), text: "Bye" });
  await d.ok("key", { window: again, keys: "ctrl+s" });
  await until("the second line on disk", () => /Hello from Clipy\nBye/.test(readFileSync(file, "utf8")));
  await d.close();
  console.log(`  ✓ drive mode used the real keyboard: the file holds ${JSON.stringify(readFileSync(file, "utf8"))}`);
  if (existsSync(trace)) {
    const lines = readFileSync(trace, "utf8").split("\n");
    assert.ok(lines.some((l) => l.includes("AF_UNIX")), "the trace is real");
    const out = lines.filter((l) => /AF_INET6?/.test(l));
    assert.deepEqual(out, []);
    console.log("  ✓ strace: the driver opened no internet socket");
  } else console.log("  - SKIPPED the connection check: strace is not installed");

  // 6. Esc twice, pressed by the person.
  if (has("xinput")) {
    const e = await agent(["--no-record"]);
    await e.ok("look", { window: again });
    person("key", "Escape", "key", "Escape");
    await sleep(400);
    const stopped = await e.call("click", { window: again, mark: 1 });
    assert.match(stopped.text, /Esc twice/);
    await e.close();
    console.log("  ✓ Esc twice stops the run");
  } else console.log("  - SKIPPED Esc twice: xinput is not installed");

  const median = (pick) => {
    const v = timings.map(pick).filter((x) => typeof x === "number").sort((x, y) => x - y);
    return v.length ? v[Math.floor(v.length / 2)] : null;
  };
  if (process.env.CLIPY_E2E_VERBOSE) for (const s of timings) console.log(`    ${s.action} ${s.target} ${JSON.stringify(s.timing)}`);
  const acted = timings.filter((s) => s.timing && s.ok);
  console.log(`  medians over ${acted.length} actions: read ${median((s) => s.ok && s.timing?.readMs)} ms, act ${median((s) => s.ok && s.timing?.actMs)} ms, settle ${median((s) => s.ok && s.timing?.settleMs)} ms`);
  void editor;
  // 5. The same thing as a QA script: done once by the agent, then without one.
  const q = await agent(["--local"]);
  const calcAgain = await q.windowOf(/Calculator/);
  let pad = (await q.ok("look", { window: calcAgain })).text;
  for (const key of ["5", "×", "7", "="]) pad = (await q.ok("click", { window: calcAgain, mark: mark(pad, new RegExp(`button "${key}"`)) })).text;
  await q.ok("check", { window: calcAgain, text: "35" });
  const once = await q.ok("finish", { summary: "Worked it out", title: "Five times seven" });
  await q.close();
  // Not spawnSync: the upload server is in this process.
  const qa = (...args) => new Promise((done) => {
    const child = spawn(process.execPath, [cli, "qa", ...args, "--dir", join(home, "qa"), "--json"], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("close", (code) => done({ code, out, json: JSON.parse(out) }));
  });
  const savedAs = await qa("save", once.data.runFolder.split("/").pop());
  assert.equal(savedAs.code, 0, savedAs.out);
  assert.deepEqual(savedAs.json.warnings, []);
  const passed = await qa("run", "five-times-seven", "--local", "--unattended");
  assert.equal(passed.code, 0, passed.out);
  assert.ok(existsSync(join(passed.json.results[0].runDir, "recording.mp4")), passed.out);
  const scriptPath = join(home, "qa", "five-times-seven.json");
  writeFileSync(scriptPath, readFileSync(scriptPath, "utf8").replace('"text": "35"', '"text": "36.5"'));
  const wrong = await qa("run", "five-times-seven", "--no-record", "--unattended", "--timeout", "2");
  assert.equal(wrong.code, 1, wrong.out);
  assert.match(wrong.json.results[0].error, /"36\.5" is shown/);
  console.log("  ✓ saved a run as a QA script: it passes on its own, and fails when the result is wrong");

  failed = false;
  console.log("computer-e2e: pass");
} catch (e) {
  console.error(e);
} finally {
  if (failed && process.env.CLIPY_E2E_SHOT) spawnSync("import", ["-window", "root", process.env.CLIPY_E2E_SHOT]);
  for (const c of mine) c.kill();
  server.close();
  process.exit(failed ? 1 : 0);
}
